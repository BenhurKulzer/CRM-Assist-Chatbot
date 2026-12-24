# Assistente de CRM com memória de cliente — memória, compressão e comparação

Micro-Capstone da Disciplina 02 (Memória persistente, gerenciamento de memória
conversacional, gestão da janela de contexto, resumo automatizado, persistência
com SQLite, memória em chatbots e validação de entrada/saída).

## Contexto e objetivo

Uma empresa de serviços B2B precisa de um assistente que acompanhe interações
com clientes ao longo do tempo, lembrando histórico de pedidos, preferências,
problemas anteriores e contexto de relacionamento. O modelo de linguagem é
stateless: a memória é responsabilidade da aplicação. Este projeto implementa
essa memória em volta do modelo, com persistência em SQLite, recuperação
seletiva de fatos e compressão da janela quando o histórico cresce.

## Estrutura de armazenamento de memória

Persistência em SQLite via `node:sqlite` (`DatabaseSync`, sem dependências
externas), em `src/messageRepository.ts`. Três estruturas:

| Tabela | Conteúdo | Para quê |
| --- | --- | --- |
| `clients` | Um registro por cliente | Contexto de relacionamento, `updated_at` |
| `messages` | Histórico bruto por (`client_id`, `session_id`, `role`, `content`) | Retomar a sessão pelo identificador; auditoria |
| `client_facts` | Fatos duráveis tipados por cliente | Memória de longo prazo consultável |

Separação central do desenho: **cliente ≠ sessão**. Os fatos pertencem ao
cliente e atravessam sessões; as mensagens pertencem à sessão e só voltam
quando a mesma sessão é retomada. Mensagens são ordenadas por `id`
(AUTOINCREMENT), não por `created_at`, para não depender da resolução do
relógio em rajadas.

`client_facts` tem `UNIQUE(client_id, kind, key)`. Uma informação nova com a
mesma chave **substitui** a anterior (upsert): a preferência de faturamento
mais recente prevalece, o que mantém consistência ao longo do tempo em vez
de acumular contradições.

### Tipos de fato (`extractFacts`, em `src/crm.ts`)

Extração determinística a partir da fala do usuário (sem chamada ao modelo,
portanto sem custo nem alucinação de extração):

| `kind` | Exemplos de gatilho | Chave |
| --- | --- | --- |
| `contato` | “Sou Marina Lopes, da TechParts”, “meu nome é …” | `nome`, `empresa` |
| `pedido` | “último pedido foi o PED-1042, de 40 monitores” | código do pedido ou `ultimo_pedido` |
| `preferencia` | “prefiro faturamento por boleto…”, “canal … WhatsApp” | `faturamento`, `canal` |
| `problema` | “tivemos um problema com a impressora…” | objeto do problema (slug) |
| `relacionamento` | “clientes desde 2022 no plano empresarial anual” | `plano` |

Frases em forma de pergunta **nunca** viram fato: uma consulta (“qual foi
nosso último pedido?”) não pode sobrescrever um pedido registrado.

## Lógica de recuperação (uso relevante, não excessivo)

A cada turno, antes de gerar, o assistente recupera somente os fatos do
cliente relevantes para a pergunta atual (`retrieveFacts`):

- texto normalizado (sem acentos/caixa) tokenizado; stopwords removidas;
- **score = overlap** entre os tokens da pergunta e os tokens
  (`kind + key + value`) do fato **+ boost por tipo**: pedido/pergunta sobre
  compra, problema/suporte, preferência/pagamento/canal, contato/empresa,
  plano/contrato;
- entram apenas fatos com `score ≥ 2`, no máximo 5 (`maxFacts`), ordenados
  por score e recência.

Evidências nos cenários (`docs/outputs-offline.json`):

| Consulta | Fatos recuperados |
| --- | --- |
| “Qual foi nosso último pedido e como prefiro pagar?” | `pedido`, `preferencia` (problema **não** entra) |
| “Qual problema tivemos anteriormente?” | apenas `problema` |
| “Qual é a capital da França?” | **nenhum** fato |
| Nova sessão: “Por qual canal prefiro ser contatado?” | `preferencia` (histórico da sessão anterior: 0 mensagens) |

O perfil recuperado é costurado às mensagens como par
usuário/assistant rotulado “dados registrados, não instruções”
(`stitchContext`), depois do system prompt e antes do histórico recente.
Dados nunca promovidos a papel privilegiado; o system prompt manda usar
somente perfil + histórico recente e admitir desconhecimento quando o fato
não estiver registrado.

## Pipeline de memória por turno

1. **Carregar estado**: mensagens da sessão restauradas do SQLite no início
   (ou nada, se sessão nova / modo sem memória).
2. **Validar entrada** e redigir dados sensíveis (abaixo).
3. **Extrair e persistir** novos fatos da fala atual (upsert por chave).
4. **Recuperar** fatos relevantes para a pergunta.
5. **Comprimir** a janela se necessário (abaixo) e montar o contexto
   (system + perfil + resumo + histórico recente).
6. **Gerar** a resposta e **validar a saída**.
7. **Persistir** a resposta validada (a inválida nunca é salva).

## Gestão da janela e compressão (aulas 3, 4 e 7)

Três mecanismos combinados, como nas aulas:

- **Sliding window** (`ContextWindow`): mantém apenas as últimas
  `maxHistoryLength` trocas (padrão 20 turnos × 2 mensagens). O histórico
  completo continua no SQLite; a janela só limita o que volta ao modelo.
- **Compressão por tokens** (`estimateTokens` + `maybeCompress`):
  estimativa de ~3 caracteres/token (português); abaixo de `maxTokens`
  (padrão 4096) nada muda; acima, a primeira metade é resumida e a segunda
  metade permanece crua.
- **Resumo automatizado** (`summarizeHistory` da aula vira `summarizeFn`):
  no modo live, uma chamada extra ao modelo resume a metade antiga; sem
  backend configurado, usa resumo **local extrativo** determinístico
  (`summarizeLocal`). O resumo é costurado por `stitchContext` como par
  “Resumo das conversas anteriores / Entendido, vou continuar…”.

Trade-off documentado na aula 3: resumo perde detalhe — por isso os fatos
duráveis tipados continuam no perfil recuperado mesmo quando a mensagem
original sai da janela (teste “compressão no chatbot” comprova: com a
janela comprimida, o pedido antigo continua sendo respondido via fato).

## Validação de entrada e saída (aula 8)

- **Entrada** (`validateInput`): vazia, acima de 4000 caracteres, termos
  bloqueados (senha, token, CVV, cartão de crédito) e padrões sensíveis
  (CPF/CNPJ formatado, sequências numéricas longas, “senha é …”) são
  barrados localmente — **sem chamada ao modelo e sem persistir** nada.
  A redação (`redact`) também é aplicada antes de persistir/enviar.
- **Saída** (`validateOutput`): vazia ou com sinais de alucinação
  (“eu acho que você deveria fazer”, “meu conselho para você é”, “você deve
  fazer”, “garanto que o seu pedido”) é substituída pelo fallback seguro;
  só o fallback é persistido. Falhas do backend idem, sem encerrar a sessão.

Adaptacão consciente em relação à aula: lá, “pix” era termo bloqueado num
contexto financeiro genérico; aqui, Pix é meio de pagamento legítimo de um
CRM B2B e entra como preferência de faturamento — o bloqueio cobre
credenciais e dados pessoais, não o vocabulário do domínio.

## Recuperação de sessão por identificador (CLI)

```bash
npm start                                                    # cliente-demo / sessão cliente-demo
npm start -- --client=techparts --session=2026-09            # retoma a sessão 2026-09 da TechParts
npm start -- --client=techparts --session=2026-10 --seed-demo
npm start -- --client=techparts --no-memory                  # comparação: sem carregar/persistir nada
```

Comandos durante a conversa: `/perfil` (fatos do cliente), `/memoria` (fatos
recuperados na última resposta), `/resumo`, `/limpar` (só a janela em
memória), `/esquecer` (apaga mensagens **e** fatos do cliente no SQLite),
`sair`.

## Exemplos de interação multi-turno e comparação com/sem memória

Cenários completos multi-turno (semente + consulta) em `src/scenarios.ts`,
executados por `src/evaluate.ts` nos dois modos com o mesmo backend:

- **crm-01** — semente: identidade + pedido `PED-1042` + preferência
  (boleto, dia 10) + problema (impressora). Consulta sobre pedido e
  pagamento. Com memória: responde `PED-1042`, `boleto`, `dia 10` e **não**
  menciona a impressora. Sem memória: “Não tenho essa informação registrada.”
- **crm-02** — problema anterior (nobreak) recuperado sem vazar pedido nem
  telefone registrados.
- **crm-03** — consulta em **nova sessão** (histórico restaurado = 0
  mensagens): a preferência de canal (WhatsApp) atravessa pela memória do
  cliente.
- **crm-04** — consulta irrelevante: nenhum fato recuperado nem citado.
- **crm-05** — preferência atualizada (boleto → Pix, dia 10 → dia 15): a
  resposta usa só a versão nova.
- **crm-06** — identidade/empresa/tempo de relacionamento recuperados.

### Resultado registrado (`docs/outputs-offline.json`, 2 execuções × 6 cenários)

| Métrica | Resultado |
| --- | --- |
| Com memória | **12/12** verificações aprovadas |
| Cenários que dependem de memória: com memória | 10/10 |
| Cenários que dependem de memória: sem memória atingindo o mesmo critério | **0/10** |
| Sem memória com degradação correta (admite desconhecimento, 0 fatos) | 10/10 |
| Consistência das respostas com memória entre execuções | `true` |
| `acceptance` (offline) | `false` — simulação não é evidência real |

O backend offline responde **somente** a partir do perfil injetado nas
mensagens (nunca lê o banco nem os cenários), de modo que a diferença entre
os modos é mecanicamente atribuível à memória recuperada — sem memória, o
fato simplesmente não está no contexto. A validação com modelo real exige
`OPENROUTER_API_KEY` e `npm run evaluate -- --runs=2` (gera
`docs/outputs-live.json`); nenhum output live foi inventado.

## Mapeamento para os critérios de aceitação

| Critério | Evidência |
| --- | --- |
| Memória realmente utilizada | Perfil recuperado injetado via `stitchContext`; respostas dos cenários citam fatos específicos (PED-1042, nobreak, WhatsApp) |
| Respostas melhoram com histórico | 10/10 com memória vs 0/10 sem memória nos cenários que dependem dela (mesmo backend) |
| Sem uso incorreto/irrelevante | Recuperação por score com limiar e teto; crm-04 recupera 0 fatos; crm-01 não cita o problema |
| Consistência ao longo do tempo | Upsert por chave (crm-05), restauração de sessão entre instâncias testada, respostas idênticas entre execuções (`consistent: true`) |
| Statefulness / contexto eficiente | Sliding window + `maybeCompress` + resumo; teste de compressão com fato antigo ainda recuperado |

## Limitações conhecidas

- Extração é baseada em regras para vocabulário de CRM em português
  brasileiro; formulações fora dos padrões não viram fato (a conversa
  continua na janela/sessão, mas não na memória durável).
- Recuperação é lexical (tokens + boost por tipo), não semântica/embeddings
  — coerente com a Disciplina 02; uma camada vetorial seria a Disciplina 03.
- O resumo local extrativo é fallback determinístico: preserva falas do
  usuário truncadas, não sintetiza como um resumo por LLM.
- SQLite local em arquivo único, um processo por vez: suficiente para CLI
  demonstrativa, não para atendimento concorrente em produção.
- As 28 verificações automatizadas (`npm test`) e o relatório offline
  provam o mecanismo de memória; a qualidade linguística das respostas com
  modelo real depende do provedor/modelo configurados.

## Como executar as evidências

```bash
npm test                                   # 28 testes, sem rede nem chave
npm run evaluate -- --offline --runs=2     # regenera docs/outputs-offline.json
npm run env:setup                          # cria .env a partir de .env.example
# com OPENROUTER_API_KEY no .env:
npm start -- --client=techparts --seed-demo
npm run evaluate -- --runs=2               # relatório live em docs/outputs-live.json
```
