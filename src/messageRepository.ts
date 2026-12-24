import { DatabaseSync } from "node:sqlite";
import type { ClientFact, Message } from "./types.ts";

/**
 * Persistência da memória do CRM em SQLite (Disciplina 02, aula 5).
 *
 * Três estruturas:
 * - `clients`: um registro por cliente (contexto de relacionamento);
 * - `messages`: histórico bruto por (cliente, sessão) — permite retomar a
 *   sessão pelo identificador e auditar o que foi conversado;
 * - `client_facts`: memória durável e tipada (pedidos, preferências,
 *   problemas, contato, relacionamento), com chave estável por cliente:
 *   uma nova informação de mesma chave SUBSTITUI a anterior (ex.:
 *   preferência de faturamento), mantendo consistência ao longo do tempo.
 *
 * Ordenação das mensagens por `id` (AUTOINCREMENT), não por `created_at`,
 * para não depender de resolução de timestamp em rajadas.
 */
export class MessageRepository {
  private db: DatabaseSync;

  constructor(dbPath: string = "crm_memory.db") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS clients (
        client_id TEXT PRIMARY KEY,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_messages_client_session
        ON messages (client_id, session_id, id);
      CREATE TABLE IF NOT EXISTS client_facts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (client_id, kind, key)
      );
      CREATE INDEX IF NOT EXISTS idx_facts_client ON client_facts (client_id);
    `);
  }

  saveMessage(clientId: string, sessionId: string, data: Message): void {
    this.touchClient(clientId);
    this.db.prepare(`
      INSERT INTO messages (client_id, session_id, role, content)
      VALUES (?, ?, ?, ?)
    `).run(clientId, sessionId, data.role, data.content);
  }

  loadMessages(clientId: string, sessionId: string): Message[] {
    const rows = this.db.prepare(`
      SELECT role, content FROM messages
      WHERE client_id = ? AND session_id = ?
      ORDER BY id ASC
    `).all(clientId, sessionId) as { role: Message["role"]; content: string }[];

    return rows.map(row => ({ role: row.role, content: row.content }));
  }

  saveFact(fact: Omit<ClientFact, "id" | "updatedAt">): void {
    this.touchClient(fact.clientId);
    this.db.prepare(`
      INSERT INTO client_facts (client_id, kind, key, value)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (client_id, kind, key)
      DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(fact.clientId, fact.kind, fact.key, fact.value);
  }

  loadFacts(clientId: string): ClientFact[] {
    const rows = this.db.prepare(`
      SELECT id, client_id, kind, key, value, updated_at
      FROM client_facts
      WHERE client_id = ?
      ORDER BY kind ASC, key ASC
    `).all(clientId) as {
      id: number; client_id: string; kind: ClientFact["kind"];
      key: string; value: string; updated_at?: string;
    }[];

    return rows.map(row => ({
      id: row.id,
      clientId: row.client_id,
      kind: row.kind,
      key: row.key,
      value: row.value,
      updatedAt: row.updated_at,
    }));
  }

  /** Apaga mensagens e fatos do cliente (consentimento: `/esquecer`). */
  deleteClient(clientId: string): { messages: number; facts: number } {
    const messages = this.db.prepare(`
      DELETE FROM messages WHERE client_id = ?
    `).run(clientId).changes;
    const facts = this.db.prepare(`
      DELETE FROM client_facts WHERE client_id = ?
    `).run(clientId).changes;
    this.db.prepare(`DELETE FROM clients WHERE client_id = ?`).run(clientId);
    return { messages: Number(messages), facts: Number(facts) };
  }

  close(): void {
    this.db.close();
  }

  private touchClient(clientId: string): void {
    this.db.prepare(`
      INSERT INTO clients (client_id) VALUES (?)
      ON CONFLICT (client_id) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
    `).run(clientId);
  }
}
