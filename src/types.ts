export type Role = "system" | "developer" | "user" | "assistant";

export type Message = {
  role: Role;
  content: string;
};

export type FactKind = "contato" | "preferencia" | "pedido" | "problema" | "relacionamento";

/**
 * Fato durável sobre o cliente (memória de longo prazo do CRM).
 * `kind` tipa a origem; `key` é a chave estável substituída em atualizações
 * (ex.: preferencia/faturamento), para o fato mais recente prevalecer.
 */
export type ClientFact = {
  id?: number;
  clientId: string;
  kind: FactKind;
  key: string;
  value: string;
  updatedAt?: string;
};

export type ValidationResult = {
  isValid: boolean;
  errors: string[];
};
