import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CrmChatbot, FALLBACK_TEXT, GUARD_INPUT_TEXT, estimateTokens, extractFacts,
  maybeCompress, normalize, redact, retrieveFacts, stitchContext,
  summarizeLocal, validateInput, validateOutput,
} from "../src/crm.ts";
import { ContextWindow } from "../src/contextWindow.ts";
import { MessageRepository } from "../src/messageRepository.ts";
import { evaluate, offlineBackend } from "../src/evaluate.ts";
import {
  APIError, DEFAULT_MODEL, ENDPOINT, RateLimiter, createChatBackend,
  readStreamText, withRetry, type Backend,
} from "../src/openrouter.ts";
import type { Message } from "../src/types.ts";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const SEED_MARINA = [
  "Sou Marina Lopes, da TechParts. Nosso último pedido foi o PED-1042, de 40 monitores.",
  "Prefiro faturamento por boleto com vencimento dia 10 e contato pelo WhatsApp.",
  "Tivemos um problema com a impressora do escritório na semana passada.",
];

function memoryRepo(): MessageRepository {
  return new MessageRepository(":memory:");
}

function makeBot(overrides: Partial<ConstructorParameters<typeof CrmChatbot>[0]> = {}): CrmChatbot {
  return new CrmChatbot({
    backend: offlineBackend,
    repository: memoryRepo(),
    clientId: "techparts",
    ...overrides,
  });
}

async function seed(bot: CrmChatbot, messages: string[] = SEED_MARINA): Promise<void> {
  for (const message of messages) await bot.respond(message);
}

function tempDb(): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "crm-mc02-test-"));
  return { dir, dbPath: join(dir, "crm.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const chunk = (content: string, finish_reason: string | null = null) => ({
  choices: [{ delta: { content }, finish_reason }],
});
const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const completeText = (value: string) =>
  new Response(sse(chunk(value, "stop")) + "data: [DONE]\n\n");

// ---------------------------------------------------------------------------
// Avaliação comparativa com/sem memória
// ---------------------------------------------------------------------------

test("avaliação offline: memória responde, sem memória degrada nos cenários que dela dependem", async () => {
  const report = await evaluate(offlineBackend, 2, "offline");
  assert.equal(report.scenarios, 6);
  assert.equal(report.withMemory.total, 12);
  assert.equal(report.withMemory.passed, 12);
  assert.equal(report.improvementOnMemoryNeeded.total, 10);
  assert.equal(report.improvementOnMemoryNeeded.withMemoryPassed, 10);
  assert.equal(report.improvementOnMemoryNeeded.withoutMemoryPassed, 0);
  assert.equal(report.withoutMemoryOnMemoryNeeded.degradedCorrectly, 10);
  assert.equal(report.consistent, true);
  assert.equal(report.acceptance, false); // offline nunca é aceitação real
  assert.equal(report.provider, "simulator");
});

// ---------------------------------------------------------------------------
// Extração e recuperação de fatos
// ---------------------------------------------------------------------------

test("extração tipa contato, pedido, preferência e problema; pergunta não vira fato", () => {
  const facts = extractFacts(SEED_MARINA.join(" "), "techparts");
  const byKindKey = new Map(facts.map(f => [`${f.kind}/${f.key}`, f.value]));
  assert.match(byKindKey.get("contato/nome") ?? "", /Marina Lopes/);
  assert.match(byKindKey.get("contato/empresa") ?? "", /TechParts/);
  assert.match(byKindKey.get("pedido/PED-1042") ?? "", /40 monitores/);
  assert.match(byKindKey.get("preferencia/faturamento") ?? "", /boleto.*dia 10/);
  assert.match([...byKindKey.entries()].find(([k]) => k.startsWith("problema/"))?.[1] ?? "", /impressora/);
  assert.deepEqual(extractFacts("Qual foi nosso último pedido?", "techparts"), []);
});

test("recuperação filtrada por relevância: pedido não traz problema; irrelevante não traz nada", () => {
  const facts = extractFacts(SEED_MARINA.join(" "), "techparts");
  const kinds = (query: string) => retrieveFacts(facts, query).map(f => f.kind);

  const pedidoQuery = kinds("Qual foi nosso último pedido e como prefiro pagar?");
  assert.ok(pedidoQuery.includes("pedido") && pedidoQuery.includes("preferencia"));
  assert.ok(!pedidoQuery.includes("problema"));

  assert.deepEqual(kinds("Qual problema tivemos anteriormente?"), ["problema"]);
  assert.deepEqual(kinds("Qual é a capital da França?"), []);
});

test("preferência atualizada substitui a anterior (mesma chave)", async () => {
  const bot = makeBot();
  await seed(bot, [
    "Prefiro faturamento por boleto com vencimento dia 10.",
    "Na verdade, prefiro faturamento por Pix com vencimento dia 15.",
  ]);
  const faturamento = bot.profile().filter(f => f.kind === "preferencia" && f.key === "faturamento");
  assert.equal(faturamento.length, 1);
  assert.match(faturamento[0].value, /Pix.*dia 15/);
  const answer = await bot.respond("Como prefiro pagar hoje?");
  assert.match(answer.text, /Pix/);
  assert.ok(!answer.text.includes("boleto"));
});

// ---------------------------------------------------------------------------
// Persistência: mesma sessão, nova sessão, esquecer, sem memória
// ---------------------------------------------------------------------------

test("sessão restaurada por identificador a partir do SQLite (nova instância)", async () => {
  const { dbPath, cleanup } = tempDb();
  let repo = new MessageRepository(dbPath);
  const botA = new CrmChatbot({ backend: offlineBackend, repository: repo, clientId: "techparts", sessionId: "s1" });
  await seed(botA);
  botA.close();

  repo = new MessageRepository(dbPath);
  const botB = new CrmChatbot({ backend: offlineBackend, repository: repo, clientId: "techparts", sessionId: "s1" });
  try {
    assert.equal(botB.history.length, SEED_MARINA.length * 2);
    assert.match(botB.history[0].content, /Marina Lopes/);
    const answer = await botB.respond("Qual foi nosso último pedido e como prefiro pagar?");
    assert.match(answer.text, /PED-1042/);
    assert.match(answer.text, /boleto/);
  } finally { botB.close(); cleanup(); }
});

test("fato do cliente atravessa sessões, histórico da sessão não", async () => {
  const { dbPath, cleanup } = tempDb();
  let repo = new MessageRepository(dbPath);
  const botA = new CrmChatbot({ backend: offlineBackend, repository: repo, clientId: "verdevale", sessionId: "s1" });
  await seed(botA, ["Meu canal de contato preferido é o WhatsApp."]);
  botA.close();

  repo = new MessageRepository(dbPath);
  const botB = new CrmChatbot({ backend: offlineBackend, repository: repo, clientId: "verdevale", sessionId: "s2" });
  try {
    assert.equal(botB.history.length, 0);
    const answer = await botB.respond("Por qual canal prefiro ser contatado?");
    assert.match(answer.text, /WhatsApp/);
    assert.ok(answer.retrievedFacts.some(f => f.kind === "preferencia"));
  } finally { botB.close(); cleanup(); }
});

test("sem memória: nada carrega, recupera ou persiste; resposta admite desconhecimento", async () => {
  const repository = memoryRepo();
  const bot = new CrmChatbot({
    backend: offlineBackend, repository, clientId: "techparts", useMemory: false,
  });
  await bot.respond(SEED_MARINA[0]);
  const answer = await bot.respond("Qual foi nosso último pedido?");
  assert.match(answer.text, /Não tenho essa informação registrada/);
  assert.equal(answer.source, "no_memory");
  assert.deepEqual(answer.retrievedFacts, []);
  assert.deepEqual(repository.loadFacts("techparts"), []);
  assert.deepEqual(repository.loadMessages("techparts", "techparts"), []);
});

test("seedLocal registra fatos e histórico sem chamar o modelo", async () => {
  const bot = makeBot();
  bot.seedLocal(SEED_MARINA);
  assert.equal(bot.history.length, SEED_MARINA.length * 2);
  assert.ok(bot.profile().some(f => f.kind === "pedido" && f.key === "PED-1042"));
  const answer = await bot.respond("Qual foi nosso último pedido?");
  assert.match(answer.text, /PED-1042/);
});

test("/esquecer apaga mensagens e fatos do cliente", async () => {
  const repository = memoryRepo();
  const bot = makeBot({ repository });
  await seed(bot);
  const result = bot.forget();
  assert.ok(result.messages >= SEED_MARINA.length * 2);
  assert.ok(result.facts >= 4);
  assert.deepEqual(bot.profile(), []);
  assert.deepEqual(bot.history, []);
  const answer = await bot.respond("Qual foi nosso último pedido?");
  assert.match(answer.text, /Não tenho essa informação registrada/);
});

// ---------------------------------------------------------------------------
// Janela, tokens, compressão e stitch
// ---------------------------------------------------------------------------

test("sliding window mantém só as últimas N trocas e devolve cópias", () => {
  const window = new ContextWindow(2);
  for (let i = 0; i < 5; i++) {
    window.addUserMessage(`u${i}`);
    window.addAssistantMessage(`a${i}`);
  }
  const messages = window.getMessages();
  assert.equal(messages.length, 4);
  assert.equal(messages[0].content, "u3");
  messages[0].content = "alterado";
  assert.equal(window.getMessages()[0].content, "u3");
});

test("estimateTokens usa ~3 caracteres por token (aula 7)", () => {
  assert.equal(estimateTokens([{ role: "user", content: "x".repeat(30) }]), 10);
  assert.equal(estimateTokens([]), 0);
});

test("maybeCompress: abaixo do limite devolve tudo; acima resume a primeira metade", async () => {
  const messages: Message[] = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `mensagem ${i} ${"detalhe operacional ".repeat(20)}`,
  }));
  const untouched = await maybeCompress(messages, { maxTokens: 100_000 });
  assert.equal(untouched.compressed, false);
  assert.equal(untouched.summary, null);
  assert.deepEqual(untouched.messages, messages);

  const compressed = await maybeCompress(messages, { maxTokens: 50, summarize: summarizeLocal });
  assert.equal(compressed.compressed, true);
  assert.match(compressed.summary ?? "", /Resumo local/);
  assert.equal(compressed.messages.length, 5);
  assert.equal(compressed.messages.at(-1)?.content, messages.at(-1)?.content);
});

test("stitchContext costura resumo e perfil antes do histórico recente", () => {
  const recent: Message[] = [{ role: "user", content: "pergunta atual" }];
  const stitched = stitchContext({
    summary: "Resumo X",
    userProfile: "- pedido/PED-1: valor",
    recentMessages: recent,
  });
  assert.deepEqual(stitched.map(m => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.match(stitched[0].content, /Resumo das conversas anteriores:\nResumo X/);
  assert.match(stitched[2].content, /Perfil recuperado do cliente/);
  assert.deepEqual(stitchContext({ recentMessages: recent }), recent);
});

test("compressão no chatbot: janela longa comprime, fato antigo continua recuperado", async () => {
  const bot = makeBot({ maxTokens: 60 });
  await bot.respond("Nosso último pedido foi o PED-1042, de 40 monitores, conforme o registro operacional detalhado do atendimento comercial.");
  for (let i = 0; i < 4; i++) {
    await bot.respond(`Registro operacional detalhado do atendimento número ${i}: ${"informação de acompanhamento do cliente ".repeat(4)}`);
  }
  const answer = await bot.respond("Qual foi nosso último pedido?");
  assert.equal(answer.compressed, true);
  assert.match(answer.text, /PED-1042/);
});

// ---------------------------------------------------------------------------
// Guardrails de entrada/saída (aula 8)
// ---------------------------------------------------------------------------

test("validateInput bloqueia vazio, longo e sensível; texto normal passa", () => {
  assert.equal(validateInput("").isValid, false);
  assert.equal(validateInput("x".repeat(4001)).isValid, false);
  assert.equal(validateInput("Minha senha é segredo123").isValid, false);
  assert.equal(validateInput("Meu CPF é 123.456.789-00").isValid, false);
  assert.equal(validateInput("Qual foi o pedido PED-1042?").isValid, true);
  assert.equal(validateInput("Prefiro contato pelo WhatsApp").isValid, true);
});

test("validateOutput rejeita sinais de alucinação e vazio", () => {
  assert.equal(validateOutput("Eu acho que você deveria fazer isso").isValid, false);
  assert.equal(validateOutput("Meu conselho para você é ligar segunda").isValid, false);
  assert.equal(validateOutput("").isValid, false);
  assert.equal(validateOutput("Com base no histórico: PED-1042.").isValid, true);
});

test("entrada inválida retorna guarda local, sem persistir nem chamar o modelo", async () => {
  let calls = 0;
  const repository = memoryRepo();
  const bot = new CrmChatbot({
    backend: async () => { calls++; return "não deveria"; },
    repository, clientId: "techparts",
  });
  const result = await bot.respond("Minha senha é segredo123");
  assert.equal(result.text, GUARD_INPUT_TEXT);
  assert.equal(result.source, "guard");
  assert.equal(calls, 0);
  assert.deepEqual(repository.loadMessages("techparts", "techparts"), []);
  assert.deepEqual(repository.loadFacts("techparts"), []);
  assert.ok(!JSON.stringify(repository.loadMessages("techparts", "techparts")).includes("segredo123"));
  assert.notEqual(redact("CPF 123.456.789-00"), "CPF 123.456.789-00");
});

test("saída com sinal de alucinação é substituída por fallback e só o fallback persiste", async () => {
  const repository = memoryRepo();
  const bot = new CrmChatbot({
    backend: async () => "Eu acho que você deveria fazer um pedido novo",
    repository, clientId: "techparts",
  });
  const result = await bot.respond("Preciso de ajuda com meu pedido");
  assert.equal(result.text, FALLBACK_TEXT);
  assert.equal(result.reason, "output_guard");
  const persisted = repository.loadMessages("techparts", "techparts");
  assert.equal(persisted.at(-1)?.content, FALLBACK_TEXT);
  assert.ok(!JSON.stringify(persisted).includes("você deveria fazer"));
});

test("falha do backend vira fallback sem encerrar a sessão", async () => {
  let failed = true;
  const backend: Backend = async request => {
    if (failed) { failed = false; throw new Error("detalhe privado"); }
    return offlineBackend(request);
  };
  const bot = makeBot({ backend });
  const first = await bot.respond("Olá");
  assert.equal(first.text, FALLBACK_TEXT);
  assert.equal(first.reason, "backend_error");
  assert.ok(!first.text.includes("detalhe privado"));
  await seed(bot, [SEED_MARINA[0]]);
  const answer = await bot.respond("Qual foi nosso último pedido?");
  assert.match(answer.text, /PED-1042/);
});

test("histórico da sessão respeita o teto de turnos da janela", async () => {
  const bot = makeBot({ maxTurns: 2 });
  for (let i = 0; i < 6; i++) await bot.respond("Olá");
  assert.equal(bot.history.length, 4);
  bot.clearWindow();
  assert.equal(bot.history.length, 0);
});

// ---------------------------------------------------------------------------
// OpenRouter: stream, retry, rate limit, formato da requisição
// ---------------------------------------------------------------------------

test("stream suporta fragmentação de bytes, Unicode, CRLF e comentários", async () => {
  const bytes = new TextEncoder().encode(
    ": keepalive\r\n\r\n" + sse(chunk("São Paulo", "stop")).replaceAll("\n", "\r\n") + "data: [DONE]\r\n\r\n",
  );
  const stream = new ReadableStream({
    start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); },
  });
  assert.equal(await readStreamText(new Response(stream)), "São Paulo");
});

test("stream incompleto ou truncado falha; erro em HTTP 200 não vaza detalhe", async () => {
  await assert.rejects(readStreamText(new Response(sse(chunk("oi")) + "data: [DONE]\n\n")));
  await assert.rejects(readStreamText(new Response(sse(chunk("oi", "length")) + "data: [DONE]\n\n")));
  await assert.rejects(readStreamText(new Response(
    sse({ error: { code: 502, message: "detalhe privado" } }),
  )), (error: unknown) => error instanceof APIError && error.status === 502 && !error.message.includes("privado"));
});

test("backend envia endpoint, autenticação, modelo e stream corretos", async () => {
  const backend = createChatBackend({
    apiKey: "fake-test-key", intervalMs: 0,
    fetch: async (url, options) => {
      assert.equal(url, ENDPOINT);
      assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer fake-test-key");
      const body = JSON.parse(options?.body as string);
      assert.equal(body.model, DEFAULT_MODEL);
      assert.equal(body.stream, true);
      return completeText("resposta ok");
    },
  });
  assert.equal(
    await backend({ messages: [{ role: "user", content: "olá" }], name: "chat" }),
    "resposta ok",
  );
});

test("retry 429 respeita Retry-After; autenticação e espera longa não repetem", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await withRetry(async () => {
    if (++calls < 3) throw new APIError(429, "2");
    return "ok";
  }, { random: () => 0, wait: async ms => { delays.push(ms); } });
  assert.equal(result, "ok");
  assert.deepEqual(delays, [2000, 2000]);

  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new APIError(503); }, { wait: async () => {} }));
  assert.equal(calls, 3);

  for (const error of [new APIError(401), new APIError(429, "60")]) {
    calls = 0;
    await assert.rejects(withRetry(async () => { calls++; throw error; }));
    assert.equal(calls, 1);
  }
});

test("limite local serializa chamadas concorrentes", async () => {
  const limiter = new RateLimiter(20);
  const times: number[] = [];
  await Promise.all([1, 2, 3].map(async () => { await limiter.wait(); times.push(Date.now()); }));
  assert.ok(times[1] - times[0] >= 15);
  assert.ok(times[2] - times[1] >= 15);
  assert.throws(() => new RateLimiter(Number.NaN));
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

test("CLI --help e ausência de chave não consultam provedor", () => {
  const help = spawnSync(process.execPath, ["src/chatbot.ts", "--help"], {
    cwd: projectRoot, encoding: "utf8",
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--client/);

  const missing = spawnSync(process.execPath, ["src/chatbot.ts"], {
    cwd: projectRoot, encoding: "utf8",
    env: { ...process.env, OPENROUTER_API_KEY: "" },
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /OPENROUTER_API_KEY/);
});

test("CLI: entrada sensível é barrada localmente e /perfil não chama o modelo", () => {
  const { dbPath, cleanup } = tempDb();
  try {
    const result = spawnSync(process.execPath, [
      "src/chatbot.ts", `--db=${dbPath}`, "--client=techparts",
    ], {
      cwd: projectRoot, encoding: "utf8",
      input: "minha senha é segredo123\n/perfil\nsair\n",
      env: { ...process.env, OPENROUTER_API_KEY: "fake-unused" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Por segurança, não informe senhas/);
    assert.match(result.stdout, /Nenhum fato registrado/);
    assert.ok(!result.stdout.includes("segredo123"));
  } finally { cleanup(); }
});

test("CLI sem --db usa o caminho padrão do projeto mesmo com espaços (regressão %20)", () => {
  const defaultDb = join(projectRoot, "crm_memory.db");
  const existedBefore = existsSync(defaultDb);
  const result = spawnSync(process.execPath, [join(projectRoot, "src/chatbot.ts")], {
    encoding: "utf8",
    input: "sair\n",
    env: { ...process.env, OPENROUTER_API_KEY: "fake-unused" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Sessão .* encerrada/);
  if (!existedBefore) rmSync(defaultDb, { force: true });
});

test("normalize remove acentos para casamento de termos", () => {
  assert.equal(normalize("ÚLTIMO Pedido"), "ultimo pedido");
});
