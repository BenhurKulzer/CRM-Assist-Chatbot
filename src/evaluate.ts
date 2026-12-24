import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CrmChatbot, normalize, type TurnResult } from "./crm.ts";
import { MessageRepository } from "./messageRepository.ts";
import { createChatBackend, DEFAULT_MODEL, type Backend } from "./openrouter.ts";
import { SCENARIOS, type Scenario } from "./scenarios.ts";
import type { Message } from "./types.ts";

/**
 * Backend simulado explícito: responde SOMENTE a partir do perfil injetado
 * nas mensagens que recebe (nunca lê o banco nem os cenários). É isso que
 * torna a comparação com/sem memória mecânica: o mesmo backend, com e sem
 * contexto recuperado, produz respostas diferentes. Não é evidência de
 * comportamento real do provedor.
 */
export const offlineBackend: Backend = async ({ messages, name }) => {
  if (name === "summarize") {
    return messages.filter(m => m.role === "user").map(m => m.content).join("; ").slice(0, 600);
  }
  const profileMessage = messages.find(m => m.content.includes("Perfil recuperado do cliente"));
  const factLines = (profileMessage?.content ?? "")
    .split("\n")
    .filter(line => line.startsWith("- "))
    .map(line => line.slice(2));
  const query = [...messages].reverse().find(m => m.role === "user")?.content
    ?? messages.at(-1)?.content ?? "";
  const norm = normalize(query);

  const wanted = new Set<string>();
  if (/pedido|encomenda/.test(norm)) wanted.add("pedido");
  if (/problema|suporte|incidente|falha|chamado/.test(norm)) wanted.add("problema");
  if (/prefir|pagar|pagamento|fatur|boleto|canal|contato|vencimento/.test(norm)) wanted.add("preferencia");
  if (/quem|nome|empresa|responsavel/.test(norm)) wanted.add("contato");
  if (/plano|cliente|contrato|tempo/.test(norm)) wanted.add("relacionamento");

  const relevant = factLines.filter(line => wanted.has(line.split("/")[0]));
  if (relevant.length) {
    return `Com base no histórico registrado para o cliente: ${relevant.map(line => line.replace(/\.$/, "")).join("; ")}.`;
  }
  if (/^(olá|ola|bom dia|boa tarde|boa noite)\b/.test(norm)) {
    return "Olá! Como posso ajudar com pedidos, preferências ou problemas registrados?";
  }
  return "Não tenho essa informação registrada. Pode me confirmar o detalhe para eu registrar e ajudar?";
};

export type EvaluateRow = TurnResult & {
  id: string;
  run: number;
  mode: "with_memory" | "without_memory";
  query: string;
  seedTurns: number;
  historyBeforeQuery: number;
  retrievedKinds: string[];
  expectedIncludes: string[];
  expectedExcludes: string[];
  passed: boolean;
  /** O texto satisfaz os critérios "com memória" deste cenário? (comparável entre modos) */
  satisfiesWithExpectation: boolean;
};

function check(text: string, includes: string[], excludes: string[]): boolean {
  return includes.every(s => text.includes(s)) && excludes.every(s => !text.includes(s));
}

function retrievedKindsOk(scenario: Scenario, kinds: string[]): boolean {
  const expected = scenario.expectRetrievedKinds;
  if (!expected) return true;
  if (expected.length === 0) return kinds.length === 0;
  return expected.every(kind => kinds.includes(kind));
}

async function runScenarioWithMemory(
  backend: Backend,
  scenario: Scenario,
  summarizeFn?: (messages: Message[]) => Promise<string> | string,
): Promise<TurnResult & { historyBeforeQuery: number }> {
  const dir = await mkdtemp(join(tmpdir(), "crm-mc02-"));
  const dbPath = join(dir, "crm.db");
  let repository = new MessageRepository(dbPath);
  let bot = new CrmChatbot({
    backend, repository, clientId: scenario.clientId, summarizeFn,
  });
  try {
    for (const message of scenario.seed) await bot.respond(message);
    if (scenario.reloadSession) {
      // Nova sessão = novo sessionId e novo repositório sobre o mesmo arquivo:
      // só os fatos do cliente atravessam; o histórico da sessão não volta.
      bot.close();
      repository = new MessageRepository(dbPath);
      bot = new CrmChatbot({
        backend, repository, clientId: scenario.clientId,
        sessionId: `${scenario.id}-nova-sessao`, summarizeFn,
      });
    }
    const historyBeforeQuery = bot.history.length;
    const result = await bot.respond(scenario.query);
    return { ...result, historyBeforeQuery };
  } finally {
    bot.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function runScenarioWithoutMemory(
  backend: Backend,
  scenario: Scenario,
): Promise<TurnResult & { historyBeforeQuery: number }> {
  // Bot sem memória: nenhuma semente é alimentada, nada é persistido.
  const bot = new CrmChatbot({ backend, clientId: scenario.clientId, useMemory: false });
  const result = await bot.respond(scenario.query);
  return { ...result, historyBeforeQuery: 0 };
}

export async function evaluate(
  backend: Backend,
  runs = 2,
  mode: "offline" | "live" = "offline",
  summarizeFn?: (messages: Message[]) => Promise<string> | string,
) {
  if (!Number.isInteger(runs) || runs < 2 || runs > 10) throw new Error("Execuções: entre 2 e 10.");
  const rows: EvaluateRow[] = [];

  for (const scenario of SCENARIOS) {
    for (let run = 1; run <= runs; run++) {
      const withMemory = await runScenarioWithMemory(backend, scenario, summarizeFn);
      const withKinds = withMemory.retrievedFacts.map(f => f.kind);
      rows.push({
        ...withMemory,
        id: scenario.id, run, mode: "with_memory", query: scenario.query,
        seedTurns: scenario.seed.length,
        retrievedKinds: withKinds,
        expectedIncludes: scenario.expectWith.includes,
        expectedExcludes: scenario.expectWith.excludes,
        passed: check(withMemory.text, scenario.expectWith.includes, scenario.expectWith.excludes)
          && retrievedKindsOk(scenario, withKinds),
        satisfiesWithExpectation: check(withMemory.text, scenario.expectWith.includes, scenario.expectWith.excludes),
      });

      const without = await runScenarioWithoutMemory(backend, scenario);
      const withoutKinds = without.retrievedFacts.map(f => f.kind);
      rows.push({
        ...without,
        id: scenario.id, run, mode: "without_memory", query: scenario.query,
        seedTurns: scenario.seed.length,
        retrievedKinds: withoutKinds,
        expectedIncludes: scenario.expectWithout.includes,
        expectedExcludes: scenario.expectWithout.excludes,
        // Sem memória, "passar" = degradar corretamente: nenhum fato
        // recuperado e a resposta admite não ter a informação.
        passed: check(without.text, scenario.expectWithout.includes, scenario.expectWithout.excludes)
          && withoutKinds.length === 0,
        satisfiesWithExpectation: check(without.text, scenario.expectWith.includes, scenario.expectWith.excludes),
      });
    }
  }

  const withRows = rows.filter(r => r.mode === "with_memory");
  const neededIds = new Set(SCENARIOS.filter(s => s.memoryNeeded).map(s => s.id));
  const withNeeded = withRows.filter(r => neededIds.has(r.id));
  const withoutNeeded = rows.filter(r => r.mode === "without_memory" && neededIds.has(r.id));
  const consistent = SCENARIOS.every(scenario =>
    new Set(withRows.filter(r => r.id === scenario.id).map(r => r.text)).size === 1);

  return {
    provider: mode === "live" ? "openrouter" : "simulator",
    mode,
    generatedAt: new Date().toISOString(),
    model: mode === "live" ? process.env.OPENROUTER_MODEL ?? DEFAULT_MODEL : "simulator",
    runs,
    scenarios: SCENARIOS.length,
    withMemory: {
      passed: withRows.filter(r => r.passed).length,
      total: withRows.length,
    },
    withoutMemoryOnMemoryNeeded: {
      // `passed` aqui = a resposta degradou como esperado (admissão de
      // desconhecimento, sem fato recuperado). A comparação justa entre
      // modos está em `improvementOnMemoryNeeded`.
      degradedCorrectly: withoutNeeded.filter(r => r.passed).length,
      total: withoutNeeded.length,
    },
    improvementOnMemoryNeeded: {
      withMemoryPassed: withNeeded.filter(r => r.passed).length,
      withoutMemoryPassed: withoutNeeded.filter(r => r.satisfiesWithExpectation).length,
      total: withNeeded.length,
    },
    consistent,
    // Offline nunca é aceitação real; no live exige aprovação, consistência
    // e degradação sem memória nos cenários que dependem dela.
    acceptance: mode === "live"
      && withRows.every(r => r.passed)
      && consistent
      && withoutNeeded.every(r => !r.satisfiesWithExpectation),
    note: mode === "offline"
      ? "Simulação local com backend que responde apenas ao contexto injetado. Validação real do modelo permanece pendente."
      : "Evidência limitada aos cenários e execuções registrados.",
    rows,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const offline = args.includes("--offline");
  const runs = Number(args.find(arg => arg.startsWith("--runs="))?.slice(7) ?? 2);
  if (!offline && !process.env.OPENROUTER_API_KEY?.trim()) {
    console.error("Configure OPENROUTER_API_KEY em .env.");
    process.exitCode = 1;
    return;
  }
  const backend = offline ? offlineBackend : createChatBackend({
    apiKey: process.env.OPENROUTER_API_KEY!,
    model: process.env.OPENROUTER_MODEL,
    intervalMs: Number(process.env.MIN_REQUEST_INTERVAL_MS ?? 1200),
    disableReasoning: process.env.OPENROUTER_DISABLE_REASONING === "true",
  });
  const summarizeFn = offline ? undefined : async (messages: Message[]) =>
    backend({
      name: "summarize",
      messages: [
        { role: "system", content: "Você é um assistente especializado em resumir conversas de CRM em um único parágrafo, preservando pedidos, preferências e problemas." },
        ...messages,
      ],
    });
  const report = await evaluate(backend, runs, offline ? "offline" : "live", summarizeFn);
  const path = new URL(`../docs/outputs-${report.mode}.json`, import.meta.url);
  await writeFile(path, JSON.stringify(report, null, 2) + "\n");
  console.log(
    `Com memória: ${report.withMemory.passed}/${report.withMemory.total} aprovados. ` +
    `Sem memória, nos cenários que dependem dela, só ${report.improvementOnMemoryNeeded.withoutMemoryPassed}/${report.improvementOnMemoryNeeded.total} atingiriam o critério com memória ` +
    `(degradação correta: ${report.withoutMemoryOnMemoryNeeded.degradedCorrectly}/${report.withoutMemoryOnMemoryNeeded.total}). ` +
    `Consistência: ${report.consistent}.\n${report.note}\nRelatório: ${path.pathname}`,
  );
  if (report.withMemory.passed !== report.withMemory.total || !report.consistent) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Falha na avaliação. Verifique configuração e argumentos.");
    process.exitCode = 1;
  });
}
