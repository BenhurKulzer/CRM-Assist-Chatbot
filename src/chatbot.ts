import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CrmChatbot, profileText, summarizeLocal } from "./crm.ts";
import { MessageRepository } from "./messageRepository.ts";
import { createChatBackend } from "./openrouter.ts";
import type { ClientFact, Message } from "./types.ts";

export const DEMO_SEED = [
  "Sou Marina Lopes, da TechParts. Nosso último pedido foi o PED-1042, de 40 monitores.",
  "Prefiro faturamento por boleto com vencimento dia 10 e contato pelo WhatsApp.",
  "Tivemos um problema com a impressora do escritório na semana passada.",
];

function argValue(args: string[], flag: string): string | undefined {
  return args.find(arg => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log([
      "Uso: npm start -- [--client=<id>] [--session=<id>] [--db=<arquivo>] [--no-memory] [--seed-demo]",
      "Sem flags: cliente/sessão 'cliente-demo', banco crm_memory.db ao lado do projeto.",
      "Comandos na conversa: /perfil, /memoria, /resumo, /limpar, /esquecer, sair.",
      "Configure OPENROUTER_API_KEY em .env.",
    ].join("\n"));
    return;
  }
  if (!process.env.OPENROUTER_API_KEY?.trim()) {
    console.error("Configure OPENROUTER_API_KEY em .env.");
    process.exitCode = 1;
    return;
  }

  const clientId = argValue(args, "--client") ?? "cliente-demo";
  const sessionId = argValue(args, "--session") ?? clientId;
  const noMemory = args.includes("--no-memory");
  // fileURLToPath (não .pathname): caminhos com espaços vêm %20-encoded na URL.
  const dbPath = argValue(args, "--db")
    ?? join(fileURLToPath(new URL("..", import.meta.url)), "crm_memory.db");

  const controller = new AbortController();
  const backend = createChatBackend({
    apiKey: process.env.OPENROUTER_API_KEY,
    model: process.env.OPENROUTER_MODEL,
    intervalMs: Number(process.env.MIN_REQUEST_INTERVAL_MS ?? 1200),
    disableReasoning: process.env.OPENROUTER_DISABLE_REASONING === "true",
    signal: controller.signal,
  });
  const summarizeFn = async (messages: Message[]) => backend({
    name: "summarize",
    messages: [
      { role: "system", content: "Você é um assistente especializado em resumir conversas de CRM em um único parágrafo, preservando pedidos, preferências e problemas." },
      ...messages,
    ],
  });

  const repository = noMemory ? undefined : new MessageRepository(dbPath);
  const bot = new CrmChatbot({
    backend,
    repository,
    clientId,
    sessionId,
    useMemory: !noMemory,
    summarizeFn: noMemory ? undefined : summarizeFn,
  });

  if (args.includes("--seed-demo") && !noMemory && bot.profile().length === 0) {
    bot.seedLocal(DEMO_SEED);
    console.log("Cliente de demonstração registrado (TechParts / Marina Lopes).");
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const interrupt = () => { controller.abort(); rl.close(); };
  process.once("SIGINT", interrupt);
  let lastRetrieved: ClientFact[] = [];

  console.log(
    `Assistente de CRM — cliente "${clientId}", sessão "${sessionId}"` +
    `${noMemory ? " (SEM memória persistente)" : ""}. ` +
    `Para retomar esta sessão: npm start -- --client=${clientId} --session=${sessionId}\n` +
    `Comandos: /perfil, /memoria, /resumo, /limpar, /esquecer, sair.`,
  );

  try {
    process.stdout.write("Você: ");
    for await (const line of rl) {
      const input = line.trim();
      if (controller.signal.aborted || input.toLowerCase() === "sair") break;

      if (input === "/perfil") {
        const facts = bot.profile();
        console.log(facts.length ? profileText(facts) : "Nenhum fato registrado para este cliente.");
      } else if (input === "/memoria") {
        console.log(lastRetrieved.length
          ? `Fatos recuperados na última resposta:\n${profileText(lastRetrieved)}`
          : "Nenhum fato recuperado na última resposta.");
      } else if (input === "/resumo") {
        if (bot.history.length === 0) console.log("Sem histórico nesta sessão.");
        else console.log(await summarizeFn(bot.history));
      } else if (input === "/limpar") {
        bot.clearWindow();
        console.log("Janela da sessão limpa (memória persistida mantida). Use /esquecer para apagar tudo.");
      } else if (input === "/esquecer") {
        const result = bot.forget();
        lastRetrieved = [];
        console.log(`Memória apagada: ${result.messages} mensagens e ${result.facts} fatos removidos.`);
      } else if (input) {
        const result = await bot.respond(input);
        if (controller.signal.aborted) break;
        lastRetrieved = result.retrievedFacts;
        process.stdout.write(`Assistente: ${result.text}\n`);
        if (result.retrievedFacts.length) {
          process.stdout.write(
            `[memória recuperada: ${result.retrievedFacts.map(f => `${f.kind}/${f.key}`).join(", ")}` +
            `${result.compressed ? "; contexto comprimido" : ""}]\n`,
          );
        } else if (result.compressed) {
          process.stdout.write("[contexto comprimido por resumo]\n");
        }
        if (result.errors?.length) {
          process.stdout.write(`[entrada inválida: ${result.errors.join("; ")}]\n`);
        }
      }
      process.stdout.write("Você: ");
    }
  } finally {
    process.removeListener("SIGINT", interrupt);
    rl.close();
    bot.close();
  }
  console.log(`Sessão "${sessionId}" encerrada. Para resumir/retomar, use --session=${sessionId}.`);
}

main().catch(() => {
  console.error("Falha na execução. Verifique configuração e argumentos.");
  process.exitCode = 1;
});
