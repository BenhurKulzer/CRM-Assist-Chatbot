# CRM Assistant with Persistent Client Memory

[![AI](https://img.shields.io/badge/AI-Context%20Engineering-7C3AED?style=for-the-badge&logo=openai&logoColor=white)](https://openrouter.ai/)
[![Chatbot](https://img.shields.io/badge/Chatbot-CRM%20Memory-0EA5E9?style=for-the-badge&logo=probot&logoColor=white)](#features)
[![Memory](https://img.shields.io/badge/SQLite-Persistent%20Memory-10B981?style=for-the-badge&logo=sqlite&logoColor=white)](#memory-structure)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A525-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Native%20ESM-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![OpenRouter](https://img.shields.io/badge/OpenRouter-API%20%2B%20SSE-111827?style=for-the-badge)](https://openrouter.ai/docs/quickstart)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-64748B?style=for-the-badge)](#project-structure)

A zero-dependency **B2B CRM chatbot** built with **TypeScript** and **Node.js ≥ 25** that remembers each client across sessions: past orders, preferences, previous problems, and relationship context — persisted in SQLite, retrieved selectively per question, and compressed automatically when the conversation window grows.

> **Language note:** This repository's documentation is in English, while the chatbot's runtime prompts, CLI messages, and curated demo data operate in **Brazilian Portuguese (pt-BR)** for a demonstrative B2B services company.

---

## Overview

LLMs are stateless — the application owns the memory. This project implements that memory around the model:

1. **Durable facts, not just transcripts:** each client turn is scanned for typed facts (`contato`, `pedido`, `preferencia`, `problema`, `relacionamento`) stored in `client_facts` with stable keys. A newer statement with the same key (e.g. a new billing preference) **replaces** the old one.
2. **Relevant retrieval only:** per question, facts are scored by token overlap plus a per-kind boost, filtered by a minimum score and capped — an order question never injects a support problem, and an unrelated question injects nothing.
3. **Session restore by ID:** raw messages per (client, session) are persisted in SQLite and restored on startup; facts belong to the **client**, so they survive across sessions while transcript history does not.
4. **Window management:** sliding window + token-based compression (`maybeCompress`) + summarization of the oldest half, stitched back with the retrieved profile — old facts remain answerable even after their messages leave the window.
5. **Guardrails:** sensitive input is blocked locally and never persisted; output with hallucination signals is replaced by a safe fallback (only the fallback is stored).
6. **Memory on/off comparison:** `--no-memory` (and the evaluator) runs the same backend with no loaded, retrieved, or persisted memory, making the improvement measurable.

---

## Features

- **Zero external dependencies:** native `fetch`, `node:sqlite`, `node:test`, `node:readline/promises`, native TypeScript execution.
- **Persistent memory in SQLite:** `clients`, `messages`, and typed `client_facts` with upsert by stable key.
- **Deterministic fact extraction:** rule-based for pt-BR CRM vocabulary; questions never become facts.
- **Relevance-scored retrieval:** normalized token overlap + kind boosts, minimum-score threshold, max-facts cap, recency tie-break.
- **Context compression:** sliding window (20 turns), token estimation (~3 chars/token), `maybeCompress` summarizing the oldest half (LLM summarizer in live mode, local extractive fallback otherwise), `stitchContext` assembly.
- **Input/output validation:** sensitive-data blocking + redaction before persistence; hallucination-signal output guard with safe fallback.
- **Resilience:** buffered SSE streaming, up to 3 retries with exponential backoff, `Retry-After` respect, local rate limiting, clean `Ctrl+C`.
- **Automated proof:** 28 tests and a 6-scenario evaluator runnable offline (simulated backend) or live (OpenRouter), with a with/without-memory comparison.

---

## Architecture

```mermaid
flowchart TD
  A[CLI input] --> B[Input guard + redaction]
  B -->|invalid| C[Local guard reply, nothing persisted]
  B --> D[Extract facts, upsert to SQLite]
  D --> E[Retrieve relevant facts for the question]
  E --> F{Window over token limit?}
  F -->|yes| G[Summarize oldest half, keep recent half raw]
  F -->|no| H[Recent window as-is]
  G --> I[Stitch: system + profile + summary + recent]
  H --> I
  I --> J[OpenRouter SSE]
  J --> K[Output guard]
  K -->|valid| L[Persist assistant turn, reply]
  K -->|invalid or error| M[Safe fallback, persisted]
```

Memory pipeline per turn: **load state → extract/persist facts → retrieve relevant profile → compress if needed → generate → validate → persist**.

### Memory structure

| Store | Scope | Contents |
| --- | --- | --- |
| `client_facts` | Client (across sessions) | Typed durable facts: contato, pedido, preferencia, problema, relacionamento |
| `messages` | Client + session | Raw transcript, restored by `--session` ID |
| `ContextWindow` | In-memory session | Sliding window of the last 20 turns sent to the model |

---

## Project Structure

| Path | Responsibility |
| --- | --- |
| [src/chatbot.ts](src/chatbot.ts) | Interactive CLI: flags (`--client`, `--session`, `--db`, `--no-memory`, `--seed-demo`), commands (`/perfil`, `/memoria`, `/resumo`, `/limpar`, `/esquecer`) |
| [src/crm.ts](src/crm.ts) | System prompt, input/output guards, redaction, fact extraction, relevance retrieval, token estimation, compression, stitching, `CrmChatbot` |
| [src/contextWindow.ts](src/contextWindow.ts) | Sliding-window session context |
| [src/messageRepository.ts](src/messageRepository.ts) | SQLite persistence (`clients`, `messages`, `client_facts`) |
| [src/openrouter.ts](src/openrouter.ts) | OpenRouter HTTP client, buffered SSE text streaming, retry, rate limiter |
| [src/scenarios.ts](src/scenarios.ts) | 6 multi-turn acceptance scenarios (seed + query, with/without expectations) |
| [src/evaluate.ts](src/evaluate.ts) | Offline simulator backend + with/without-memory evaluator and JSON report |
| [tests/crm.test.ts](tests/crm.test.ts) | 28 unit/integration tests (no network, no API key) |
| [docs/capstone.md](docs/capstone.md) | Detailed memory, retrieval, compression, and comparison analysis (pt-BR) |
| [docs/outputs-offline.json](docs/outputs-offline.json) | Generated offline comparison report |
| [.env.example](.env.example) | Environment variable template |

---

## Getting Started

### Prerequisites

- **Node.js ≥ 25** (no `npm install` needed — zero dependencies)
- An **OpenRouter API key** (live mode only; tests and offline evaluation need none)

### Setup

```bash
npm run env:setup
```

Edit `.env`:

```env
OPENROUTER_API_KEY=your_openrouter_api_key
OPENROUTER_MODEL=openai/gpt-4o-mini
MIN_REQUEST_INTERVAL_MS=1200
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | *(required for live)* | Your OpenRouter API key (`sk-or-v1-...`). Never commit `.env`. |
| `OPENROUTER_MODEL` | `openai/gpt-4o-mini` | Full OpenRouter model identifier. |
| `OPENROUTER_DISABLE_REASONING` | `false` | When `"true"`, sends `reasoning: { enabled: false }` for free models whose reasoning tokens would exhaust the response budget. |
| `MIN_REQUEST_INTERVAL_MS` | `1200` | Minimum interval between outbound requests (including summarization calls and retries). |

---

## Usage

### Interactive CRM chatbot

```bash
npm start
npm start -- --client=techparts --session=2026-09
npm start -- --client=techparts --seed-demo   # registers the demo client (Marina Lopes / TechParts / PED-1042)
npm start -- --no-memory                      # same CLI, but nothing is loaded, retrieved, or persisted
npm start -- --help
```

On startup the CLI prints the resume command for the session. After each answer it shows which facts were retrieved, e.g. `[memória recuperada: pedido/PED-1042, preferencia/faturamento]`.

### CLI commands

| Command | Effect |
| --- | --- |
| `/perfil` | Lists all durable facts stored for the client |
| `/memoria` | Shows the facts retrieved for the last answer |
| `/resumo` | Summarizes the current session history |
| `/limpar` | Clears only the in-memory window (persisted memory remains) |
| `/esquecer` | Deletes the client's messages **and** facts from SQLite |
| `sair` / `Ctrl+C` | Exits cleanly |

example multi-turn flow:

```text
Você: Sou Marina Lopes, da TechParts. Nosso último pedido foi o PED-1042, de 40 monitores.
Você: Prefiro faturamento por boleto com vencimento dia 10 e contato pelo WhatsApp.
Você: Qual foi nosso último pedido e como prefiro pagar?
Assistente: ... PED-1042 ... boleto ... dia 10 ...
# close and resume days later, even in a new session, the facts are still retrieved.
```

---

## Testing & Evaluation

### Unit & integration tests (local, no API key)

```bash
npm test
```

28 tests cover: offline comparison metrics, typed fact extraction (and questions never becoming facts), relevance filtering (irrelevant queries retrieve nothing), preference upsert, session restore across repository instances, cross-session fact memory, no-memory mode persisting nothing, `/esquecer`, sliding window, token estimation, `maybeCompress`/`stitchContext`, input/output guardrails (invalid input never persisted; hallucinated output replaced by fallback), compression with old facts still answered, SSE fragmentation/Unicode/CRLF, HTTP-200 embedded errors, retry/`Retry-After`, rate limiting, and CLI behavior with a fake key.

### Offline evaluation (simulated backend)

```bash
npm run evaluate -- --offline --runs=2
```

Generates `docs/outputs-offline.json`. The simulator answers **only** from the profile injected into its messages (it never reads the DB or the scenarios), so any with/without difference is caused by the retrieved memory itself. Recorded result:

| Metric | Result |
| --- | --- |
| With memory | **12/12** checks passed (6 scenarios × 2 runs) |
| Memory-dependent scenarios, with memory | 10/10 |
| Memory-dependent scenarios, without memory meeting the same criteria | **0/10** |
| Without memory degrading correctly (admits unknown, retrieves nothing) | 10/10 |
| Consistency across runs | `true` |
| `acceptance` | `false` (offline simulation is never real-provider evidence) |

### Live evaluation (authenticated OpenRouter)

```bash
npm run evaluate -- --runs=2
```

Generates `docs/outputs-live.json`; `acceptance` requires every with-memory check to pass, consistent answers, and without-memory answers failing the memory-dependent criteria. No live output is claimed in this repository.

---

## Acceptance Scenarios

Defined in [src/scenarios.ts](src/scenarios.ts):

| ID | Scenario | What it proves |
| --- | --- | --- |
| `crm-01-pedido-preferencia` | Order + billing preference after seeding a problem too | Memory used; irrelevant problem not injected |
| `crm-02-problema-anterior` | Previous problem (nobreak) | Problem memory; order/phone facts not leaked |
| `crm-03-nova-sessao` | Query in a **new session** | Client facts cross sessions; transcript does not |
| `crm-04-irrelevante` | "Capital of France?" | Zero facts retrieved or cited |
| `crm-05-preferencia-atualizada` | Boleto → Pix, day 10 → 15 | Upsert keeps only the newest preference |
| `crm-06-identidade-empresa` | Who am I / company / since when | Contact + relationship memory |

---

## Limitations

- Fact extraction is rule-based for pt-BR CRM phrasing; unusual formulations stay in the transcript but don't become durable facts.
- Retrieval is lexical (tokens + kind boosts), not semantic/vector — appropriate for this discipline; embeddings are the next one.
- The local extractive summarizer is a deterministic fallback; live mode uses an LLM summarization call.
- Single-file SQLite, one process at a time — a CLI demonstrator, not a concurrent production service.
- Offline results prove the memory mechanism; live answer quality depends on the configured model.

---

## Documentation & References

- [Capstone analysis: memory structure, retrieval, compression, comparison (pt-BR)](docs/capstone.md)
- [Offline evaluation report](docs/outputs-offline.json)
- [Micro-Capstone-01 (sibling project)](../Micro-Capstone-01/README.md)
- [OpenRouter Quickstart](https://openrouter.ai/docs/quickstart)
- [OpenRouter Streaming API](https://openrouter.ai/docs/api_reference/streaming)
