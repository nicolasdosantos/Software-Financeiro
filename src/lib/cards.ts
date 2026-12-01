import type { Transaction } from "../app/context/FinanceContext";
import { cardTransactions } from "./financeIndex";

/**
 * Cartões de crédito e faturas — o mesmo modelo de Mobills/Organizze: cada
 * cartão tem um dia de FECHAMENTO e um de VENCIMENTO, e cada compra no
 * crédito cai numa fatura calculada a partir da data da compra.
 *
 * Convenção de nome da fatura: "YYYY-MM" do mês de VENCIMENTO, como os
 * bancos chamam ("fatura de dezembro" = a que vence em dezembro, mesmo que
 * tenha fechado em novembro).
 *
 * Regra de corte (igual Nubank/Bradesco): uma compra feita ANTES do dia de
 * fechamento entra na fatura que fecha naquele mês; feita NO dia do
 * fechamento ou depois, já entra na seguinte. Por isso o dia do fechamento
 * costuma ser chamado de "melhor dia de compra".
 */

export interface Card {
  id: string;
  name: string;
  color: string;
  /** Limite de compras; null = não informado (aí não mostra "limite usado"). */
  limit: number | null;
  closingDay: number;
  dueDay: number;
}

/** Um pagamento (total ou parcial) de uma fatura. Uma fatura pode ter vários. */
export interface InvoicePayment {
  id: string;
  cardId: string;
  invoiceMonth: string;
  amount: number;
  paidAt: string;
  notes?: string;
}

export type InvoiceStatus = "future" | "open" | "closed" | "paid" | "overdue" | "empty";

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = {
  future: "Futura",
  open: "Aberta",
  closed: "Fechada",
  paid: "Paga",
  overdue: "Vencida",
  empty: "Sem gastos",
};

// Tolerância de centavos em comparações de dinheiro (soma de floats).
const EPSILON = 0.005;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** "YYYY-MM-DD" do dia `day` em (year, monthIndex 0-11), encurtando pro
 * último dia do mês quando ele não existe (ex: fechamento dia 31 em
 * fevereiro vira 28/29). monthIndex pode passar de 11 ou ser negativo. */
function clampedDate(year: number, monthIndex: number, day: number): string {
  const y = year + Math.floor(monthIndex / 12);
  const m = ((monthIndex % 12) + 12) % 12;
  const lastDay = new Date(y, m + 1, 0).getDate();
  return `${y}-${pad(m + 1)}-${pad(Math.min(day, lastDay))}`;
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const index = m - 1 + delta;
  const ny = y + Math.floor(index / 12);
  const nm = ((index % 12) + 12) % 12;
  return `${ny}-${pad(nm + 1)}`;
}

/** Quantos meses entre o fechamento e o vencimento da mesma fatura: 0 quando
 * vence no mesmo mês em que fecha (fecha dia 3, vence dia 10), 1 quando vence
 * no mês seguinte (fecha dia 27, vence dia 10 — o caso mais comum). */
function dueMonthOffset(closingDay: number, dueDay: number): number {
  return dueDay > closingDay ? 0 : 1;
}

/** Fatura ("YYYY-MM" do vencimento) em que entra uma compra feita em `date`. */
export function getInvoiceMonthForDate(date: string, closingDay: number, dueDay: number): string {
  const [y, m] = date.slice(0, 10).split("-").map(Number);
  const closingThisMonth = clampedDate(y, m - 1, closingDay);
  const closingMonth = date.slice(0, 10) < closingThisMonth
    ? `${y}-${pad(m)}`
    : shiftMonth(`${y}-${pad(m)}`, 1);
  return shiftMonth(closingMonth, dueMonthOffset(closingDay, dueDay));
}

export interface InvoicePeriod {
  /** Primeiro dia de compras desta fatura (= dia do fechamento anterior). */
  startDate: string;
  /** Dia do fechamento — compras a partir daqui já vão pra próxima fatura. */
  closingDate: string;
  dueDate: string;
}

/** Datas de uma fatura (identificada pelo mês de vencimento). */
export function getInvoicePeriod(invoiceMonth: string, closingDay: number, dueDay: number): InvoicePeriod {
  const [y, m] = invoiceMonth.split("-").map(Number);
  const closingMonthIndex = m - 1 - dueMonthOffset(closingDay, dueDay);
  return {
    startDate: clampedDate(y, closingMonthIndex - 1, closingDay),
    closingDate: clampedDate(y, closingMonthIndex, closingDay),
    dueDate: clampedDate(y, m - 1, dueDay),
  };
}

/** Fatura que está "aberta" (recebendo compras) em `today`. */
export function getCurrentInvoiceMonth(today: string, closingDay: number, dueDay: number): string {
  return getInvoiceMonthForDate(today, closingDay, dueDay);
}

/** Fatura de uma transação: a gravada nela (pode ter sido ajustada à mão),
 * ou a calculada pela data quando ainda não tem uma. */
export function getTransactionInvoiceMonth(tx: Transaction, card: Card): string {
  return tx.invoice_month || getInvoiceMonthForDate(tx.date, card.closingDay, card.dueDay);
}

/** Compras de um cartão agrupadas por fatura. Em cache por (lista de
 * compras do cartão, dias de fechamento/vencimento): a lista vem do índice
 * de transações, então só muda quando as transações mudam — e trocar os
 * dias do cartão gera outra chave. */
const invoiceGroupsCache = new WeakMap<readonly Transaction[], Map<string, Map<string, Transaction[]>>>();

function invoiceGroups(card: Card, transactions: Transaction[]): Map<string, Transaction[]> {
  const cardTxs = cardTransactions(transactions, card.id);
  const configKey = `${card.closingDay}|${card.dueDay}`;
  let byConfig = invoiceGroupsCache.get(cardTxs);
  if (!byConfig) {
    byConfig = new Map();
    invoiceGroupsCache.set(cardTxs, byConfig);
  }
  let groups = byConfig.get(configKey);
  if (!groups) {
    groups = new Map();
    for (const t of cardTxs) {
      const month = getTransactionInvoiceMonth(t, card);
      const list = groups.get(month);
      if (list) list.push(t);
      else groups.set(month, [t]);
    }
    byConfig.set(configKey, groups);
  }
  return groups;
}

export interface InvoiceSummary {
  invoiceMonth: string;
  period: InvoicePeriod;
  transactions: Transaction[];
  /** Compras − estornos/créditos lançados no cartão nesta fatura. */
  total: number;
  paid: number;
  /** Quanto falta pagar (nunca negativo). */
  remaining: number;
  payments: InvoicePayment[];
  status: InvoiceStatus;
}

export function getInvoiceStatus(total: number, paid: number, period: InvoicePeriod, today: string): InvoiceStatus {
  if (total > EPSILON && paid >= total - EPSILON) return "paid";
  if (today < period.startDate) return "future";
  if (today < period.closingDate) return "open";
  if (total <= EPSILON) return "empty";
  if (today <= period.dueDate) return "closed";
  return "overdue";
}

export function summarizeInvoice(
  card: Card,
  invoiceMonth: string,
  transactions: Transaction[],
  payments: InvoicePayment[],
  today: string,
): InvoiceSummary {
  const invoiceTransactions = [...(invoiceGroups(card, transactions).get(invoiceMonth) ?? [])]
    .sort((a, b) => b.date.localeCompare(a.date));
  const total = invoiceTransactions.reduce((sum, t) => sum + (t.type === "expense" ? t.amount : -t.amount), 0);
  const invoicePayments = payments
    .filter((p) => p.cardId === card.id && p.invoiceMonth === invoiceMonth)
    .sort((a, b) => b.paidAt.localeCompare(a.paidAt));
  const paid = invoicePayments.reduce((sum, p) => sum + p.amount, 0);
  const period = getInvoicePeriod(invoiceMonth, card.closingDay, card.dueDay);
  return {
    invoiceMonth,
    period,
    transactions: invoiceTransactions,
    total,
    paid,
    remaining: Math.max(0, total - paid),
    payments: invoicePayments,
    status: getInvoiceStatus(total, paid, period, today),
  };
}

/** Faturas com algum movimento (compra ou pagamento) neste cartão, mais a
 * fatura atual, em ordem cronológica. */
export function listInvoiceMonths(
  card: Card,
  transactions: Transaction[],
  payments: InvoicePayment[],
  today: string,
): string[] {
  const months = new Set<string>([getCurrentInvoiceMonth(today, card.closingDay, card.dueDay)]);
  for (const month of invoiceGroups(card, transactions).keys()) months.add(month);
  for (const p of payments) {
    if (p.cardId === card.id) months.add(p.invoiceMonth);
  }
  return [...months].sort();
}

/**
 * Quanto do limite está comprometido: tudo o que foi comprado no cartão
 * (inclusive parcelas futuras já lançadas) menos o que já foi pago. É o
 * mesmo "Utilizado" que os bancos mostram — o limite só volta quando a
 * fatura é paga, não quando ela fecha.
 */
export function getCardUsedLimit(card: Card, transactions: Transaction[], payments: InvoicePayment[]): number {
  const spent = cardTransactions(transactions, card.id)
    .reduce((sum, t) => sum + (t.type === "expense" ? t.amount : -t.amount), 0);
  const paid = payments.filter((p) => p.cardId === card.id).reduce((sum, p) => sum + p.amount, 0);
  return Math.max(0, spent - paid);
}

/** Faturas com valor em aberto (fechadas ou vencidas, não pagas), da mais
 * antiga pra mais nova — o que precisa ser pago. */
export function getUnpaidClosedInvoices(
  card: Card,
  transactions: Transaction[],
  payments: InvoicePayment[],
  today: string,
): InvoiceSummary[] {
  return listInvoiceMonths(card, transactions, payments, today)
    .map((month) => summarizeInvoice(card, month, transactions, payments, today))
    .filter((inv) => (inv.status === "closed" || inv.status === "overdue") && inv.remaining > EPSILON);
}

/** "dez/2026" — rótulo curto de uma fatura. */
export function formatInvoiceMonth(invoiceMonth: string): string {
  const [y, m] = invoiceMonth.split("-").map(Number);
  const name = new Date(y, m - 1, 1, 12).toLocaleString("pt-BR", { month: "short" }).replace(".", "");
  return `${name}/${y}`;
}
