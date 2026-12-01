import type { Transaction, TransactionType } from "../app/context/FinanceContext";

/**
 * Como uma transação foi paga (ou recebida). Os ids são exatamente os
 * valores aceitos pela coluna `payment_method` no banco (ver a check
 * constraint em supabase/schema.sql) — mudar um id aqui exige migração.
 *
 * "Pix no crédito" não tem id próprio de propósito: o dinheiro só sai da
 * conta quando a fatura é paga, então para fins de controle é crédito.
 */
export type PaymentMethod = "pix" | "credit" | "debit" | "cash" | "boleto" | "transfer";

/** Chave usada nas somas para transações sem forma de pagamento (null no
 * banco) — todas as que existiam antes da coluna ser criada caem aqui. */
export const UNSPECIFIED_PAYMENT_METHOD = "unspecified";
export type PaymentMethodKey = PaymentMethod | typeof UNSPECIFIED_PAYMENT_METHOD;

export interface PaymentMethodInfo {
  id: PaymentMethod;
  label: string;
  /** Versão curta pros chips do formulário e selos da lista. */
  shortLabel: string;
  icon: string;
  color: string;
}

/** Ordem = ordem em que aparecem no seletor do formulário (das mais usadas
 * no dia a dia pras menos). */
export const PAYMENT_METHODS: PaymentMethodInfo[] = [
  { id: "pix", label: "Pix", shortLabel: "Pix", icon: "⚡", color: "#14b8a6" },
  { id: "credit", label: "Cartão de crédito", shortLabel: "Crédito", icon: "💳", color: "#8b5cf6" },
  { id: "debit", label: "Cartão de débito", shortLabel: "Débito", icon: "🏧", color: "#3b82f6" },
  { id: "cash", label: "Dinheiro", shortLabel: "Dinheiro", icon: "💵", color: "#22c55e" },
  { id: "boleto", label: "Boleto", shortLabel: "Boleto", icon: "🧾", color: "#f59e0b" },
  { id: "transfer", label: "Transferência", shortLabel: "Transf.", icon: "🏦", color: "#ec4899" },
];

export const UNSPECIFIED_PAYMENT_METHOD_INFO = {
  id: UNSPECIFIED_PAYMENT_METHOD,
  label: "Não informado",
  shortLabel: "Não informado",
  icon: "—",
  color: "#94a3b8",
} as const;

const PAYMENT_METHOD_IDS = new Set<string>(PAYMENT_METHODS.map((m) => m.id));

/** Valida um valor vindo de fora (localStorage, importação, banco) antes de
 * tratá-lo como PaymentMethod. */
export function isPaymentMethod(value: unknown): value is PaymentMethod {
  return typeof value === "string" && PAYMENT_METHOD_IDS.has(value);
}

/** Informações de exibição de uma forma de pagamento; null/undefined/valor
 * desconhecido viram "Não informado". */
export function getPaymentMethodInfo(
  id: string | null | undefined,
): PaymentMethodInfo | typeof UNSPECIFIED_PAYMENT_METHOD_INFO {
  return PAYMENT_METHODS.find((m) => m.id === id) ?? UNSPECIFIED_PAYMENT_METHOD_INFO;
}

/**
 * Soma os valores por forma de pagamento. Por padrão considera só despesas
 * (a pergunta mais comum: "quanto gastei no Pix?"); `type` troca para
 * receitas. Sem `month`, soma o histórico inteiro. Só aparecem no resultado
 * as formas que tiveram algum valor — formas sem uso ficam de fora, em vez
 * de virem com 0.
 */
export function sumByPaymentMethod(
  transactions: Transaction[],
  month?: string,
  type: TransactionType = "expense",
): Partial<Record<PaymentMethodKey, number>> {
  const totals: Partial<Record<PaymentMethodKey, number>> = {};
  for (const t of transactions) {
    if (t.type !== type) continue;
    if (month && !t.date.startsWith(month)) continue;
    const key: PaymentMethodKey = isPaymentMethod(t.payment_method) ? t.payment_method : UNSPECIFIED_PAYMENT_METHOD;
    totals[key] = (totals[key] || 0) + t.amount;
  }
  return totals;
}

// Última forma usada num lançamento novo, por conta — vira o padrão do
// próximo formulário (quem paga quase tudo no Pix não precisa escolher toda
// vez). Fica só no navegador: é uma conveniência, não um dado financeiro.
function lastPaymentMethodKey(userId: string): string {
  return `last-payment-method-${userId}`;
}

export function loadLastPaymentMethod(userId: string | undefined): PaymentMethod | null {
  if (!userId) return null;
  try {
    const stored = localStorage.getItem(lastPaymentMethodKey(userId));
    return isPaymentMethod(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function saveLastPaymentMethod(userId: string | undefined, method: PaymentMethod | null): void {
  if (!userId || !method) return;
  try {
    localStorage.setItem(lastPaymentMethodKey(userId), method);
  } catch {
    // localStorage indisponível (modo privado, cota cheia etc.) — só perde a
    // sugestão no próximo formulário, nada quebra.
  }
}
