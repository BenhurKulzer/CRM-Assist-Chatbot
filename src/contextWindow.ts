import type { Message } from "./types.ts";

/**
 * Janela de contexto da sessão (Disciplina 02, aula 3): mantém somente as
 * últimas N interações (sliding window sobre `maxHistoryLength * 2`
 * mensagens, pois cada turno tem mensagem de usuário + do assistente).
 * A memória completa continua no SQLite; a janela apenas limita o que volta
 * ao modelo a cada chamada.
 */
export class ContextWindow {
  private history: Message[] = [];
  private maxHistoryLength: number;

  constructor(maxHistoryLength: number = 20) {
    this.maxHistoryLength = maxHistoryLength;
  }

  addUserMessage(content: string): Message {
    const message: Message = { role: "user", content };
    this.history.push(message);
    this.slidingWindow();
    return { ...message };
  }

  addAssistantMessage(content: string): Message {
    const message: Message = { role: "assistant", content };
    this.history.push(message);
    this.slidingWindow();
    return { ...message };
  }

  restore(role: Message["role"], content: string): void {
    this.history.push({ role, content });
    this.slidingWindow();
  }

  getMessages(): Message[] {
    return this.history.map(message => ({ ...message }));
  }

  clear(): void {
    this.history = [];
  }

  private slidingWindow(): void {
    const limit = this.maxHistoryLength * 2;
    if (this.history.length > limit) {
      this.history = this.history.slice(-limit);
    }
  }
}
