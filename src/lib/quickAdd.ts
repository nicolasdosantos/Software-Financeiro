import type { Category, Transaction, TransactionType } from "../app/context/FinanceContext";

/** Lançamento rápido (/lancar): o que entra pelos atalhos do app instalado. */
export type QuickAddKind = "despesa" | "receita";

/** `?tipo=` da URL do atalho → tipo da transação. Qualquer outra coisa vira
 * despesa, o caso mais comum. */
export function quickAddType(param: string | null): TransactionType {
  return param === "receita" ? "income" : "expense";
}

/** Janela de uso considerada pra ordenar as categorias: o que se usou nos
 * últimos meses representa melhor o hábito de hoje que o histórico inteiro. */
const USAGE_WINDOW_DAYS = 120;

/**
 * Categorias na ordem em que mais aparecem nos lançamentos recentes daquele
 * tipo (despesa ou receita) — quem gasta quase tudo em Alimentação e
 * Transporte acha as duas logo no começo, sem procurar. Empate, ou categoria
 * nunca usada, fica em ordem alfabética depois.
 */
export function rankCategoriesByUse(
  categories: Category[],
  transactions: Transaction[],
  type: TransactionType,
  today: Date = new Date(),
): Category[] {
  const since = new Date(today);
  since.setDate(since.getDate() - USAGE_WINDOW_DAYS);
  const sinceStr = [
    since.getFullYear(),
    String(since.getMonth() + 1).padStart(2, "0"),
    String(since.getDate()).padStart(2, "0"),
  ].join("-");

  const uses = new Map<string, number>();
  for (const t of transactions) {
    if (t.type !== type || t.date < sinceStr) continue;
    uses.set(t.category, (uses.get(t.category) ?? 0) + 1);
  }

  return [...categories].sort((a, b) =>
    (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0) || a.name.localeCompare(b.name, "pt-BR"));
}

/** "YYYY-MM-DD" de `daysAgo` dias atrás (0 = hoje), no fuso local. */
export function localDateInput(daysAgo = 0, today: Date = new Date()): string {
  const d = new Date(today);
  d.setDate(d.getDate() - daysAgo);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}
