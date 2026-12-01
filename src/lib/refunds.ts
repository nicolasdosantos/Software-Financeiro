import type { Transaction } from "../app/context/FinanceContext";

export type RefundResult =
  | { action: "update"; transaction: Transaction }
  | { action: "delete"; handledRefs: string[] }
  | { error: string };

function formatBRL(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

/**
 * Estorno lançado à mão numa despesa (sem vir de extrato): parcial abate o
 * valor e anota; total anula a compra — ela é excluída, e as linhas de
 * extrato que ela representava (import_refs) ficam marcadas como tratadas,
 * pra reimportar o extrato não trazer a compra de volta.
 */
export function applyRefund(transaction: Transaction, amount: number, date: string): RefundResult {
  if (transaction.type !== "expense") return { error: "Só dá pra estornar uma despesa." };
  if (transaction.split_group_id) return { error: "Compra dividida: estorne a parte certa, abrindo ela na lista." };
  if (!Number.isFinite(amount) || amount <= 0) return { error: "Informe o valor estornado." };
  const cents = Math.round(amount * 100);
  const total = Math.round(transaction.amount * 100);
  if (cents > total) return { error: `O estorno passa do valor da compra (${formatBRL(transaction.amount)}).` };
  if (cents === total) return { action: "delete", handledRefs: transaction.import_refs ?? [] };

  const [y, m, d] = date.split("-");
  const note = `Estorno de ${formatBRL(cents / 100)} em ${d}/${m}/${y}`;
  return {
    action: "update",
    transaction: {
      ...transaction,
      amount: (total - cents) / 100,
      notes: [transaction.notes, note].filter(Boolean).join("\n"),
    },
  };
}
