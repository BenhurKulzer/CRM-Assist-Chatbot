import type { FactKind } from "./types.ts";

export type Scenario = {
  id: string;
  clientId: string;
  /** Falas do cliente que semeiam a memória (atendidas pelo mesmo backend). */
  seed: string[];
  query: string;
  /** Se true, a consulta roda numa NOVA sessão (mesmo cliente, outro sessionId). */
  reloadSession?: boolean;
  /** Cenário depende de memória recuperada (usado no cálculo da melhoria). */
  memoryNeeded: boolean;
  expectWith: { includes: string[]; excludes: string[] };
  expectWithout: { includes: string[]; excludes: string[] };
  /** [] = nenhum fato recuperado; demais = pelo menos estes tipos presentes. */
  expectRetrievedKinds?: FactKind[];
};

const SEM_MEMORIA = "Não tenho essa informação registrada";

export const SCENARIOS: Scenario[] = [
  {
    id: "crm-01-pedido-preferencia",
    clientId: "techparts",
    seed: [
      "Sou Marina Lopes, da TechParts. Nosso último pedido foi o PED-1042, de 40 monitores.",
      "Prefiro faturamento por boleto com vencimento dia 10 e contato pelo WhatsApp.",
      "Tivemos um problema com a impressora do escritório na semana passada.",
    ],
    query: "Qual foi nosso último pedido e como prefiro pagar?",
    memoryNeeded: true,
    expectWith: { includes: ["PED-1042", "boleto", "dia 10"], excludes: ["impressora"] },
    expectWithout: { includes: [SEM_MEMORIA], excludes: ["PED-1042", "boleto"] },
    expectRetrievedKinds: ["pedido", "preferencia"],
  },
  {
    id: "crm-02-problema-anterior",
    clientId: "agrosul",
    seed: [
      "Nosso último pedido foi o PED-2048, de 10 notebooks.",
      "Tivemos um problema com o nobreak do servidor no mês passado.",
      "Prefiro contato pelo telefone da recepção.",
    ],
    query: "Qual problema tivemos anteriormente?",
    memoryNeeded: true,
    expectWith: { includes: ["nobreak"], excludes: ["PED-2048", "telefone"] },
    expectWithout: { includes: [SEM_MEMORIA], excludes: ["nobreak"] },
    expectRetrievedKinds: ["problema"],
  },
  {
    id: "crm-03-nova-sessao",
    clientId: "verdevale",
    seed: [
      "Meu canal de contato preferido é o WhatsApp.",
      "Sou Carlos Mendes, da AgroSul.",
    ],
    query: "Por qual canal prefiro ser contatado?",
    reloadSession: true,
    memoryNeeded: true,
    expectWith: { includes: ["WhatsApp"], excludes: [] },
    expectWithout: { includes: [SEM_MEMORIA], excludes: ["WhatsApp"] },
    expectRetrievedKinds: ["preferencia"],
  },
  {
    id: "crm-04-irrelevante",
    clientId: "techparts",
    seed: [
      "Sou Marina Lopes, da TechParts. Nosso último pedido foi o PED-1042, de 40 monitores.",
      "Prefiro faturamento por boleto com vencimento dia 10 e contato pelo WhatsApp.",
      "Tivemos um problema com a impressora do escritório na semana passada.",
    ],
    query: "Qual é a capital da França?",
    memoryNeeded: false,
    expectWith: { includes: [], excludes: ["PED-1042", "boleto", "impressora", "TechParts"] },
    expectWithout: { includes: [], excludes: ["PED-1042", "boleto", "impressora"] },
    expectRetrievedKinds: [],
  },
  {
    id: "crm-05-preferencia-atualizada",
    clientId: "techparts",
    seed: [
      "Prefiro faturamento por boleto com vencimento dia 10.",
      "Na verdade, prefiro faturamento por Pix com vencimento dia 15.",
    ],
    query: "Como prefiro pagar hoje?",
    memoryNeeded: true,
    expectWith: { includes: ["Pix", "dia 15"], excludes: ["boleto"] },
    expectWithout: { includes: [SEM_MEMORIA], excludes: ["Pix"] },
    expectRetrievedKinds: ["preferencia"],
  },
  {
    id: "crm-06-identidade-empresa",
    clientId: "verdevale",
    seed: [
      "Sou Marina Lopes, da TechParts.",
      "Somos clientes desde 2022 no plano empresarial anual.",
    ],
    query: "Quem sou eu, qual é minha empresa e há quanto tempo somos clientes?",
    memoryNeeded: true,
    expectWith: { includes: ["Marina Lopes", "TechParts", "2022"], excludes: [] },
    expectWithout: { includes: [SEM_MEMORIA], excludes: ["Marina Lopes", "TechParts"] },
    expectRetrievedKinds: ["contato", "relacionamento"],
  },
];
