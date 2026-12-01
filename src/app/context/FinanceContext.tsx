import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { PostgrestError, User } from "@supabase/supabase-js";
import { toast } from "sonner";
import { supabase } from "../../lib/supabase";
import { fetchAllPages } from "../../lib/fetchAllPages";
import { getTransactionIndex, isMonthKey } from "../../lib/financeIndex";
import { applyRefund } from "../../lib/refunds";
import { useAuth } from "./AuthContext";
import type { PaymentMethod } from "../../lib/paymentMethods";
import { getInvoiceMonthForDate } from "../../lib/cards";
import type { Card, InvoicePayment } from "../../lib/cards";

export type TransactionType = "income" | "expense";

export interface Transaction {
  id: string;
  type: TransactionType;
  amount: number;
  description: string;
  category: string;
  date: string;
  notes?: string;
  // Nomeados em snake_case (fora do padrão camelCase do resto do arquivo) de
  // propósito: Transaction nunca teve um Row/mapXxx próprio — os campos vão
  // direto pro Supabase sem tradução (ver addTransaction/updateTransaction),
  // então o nome aqui precisa ser IGUAL ao nome da coluna no banco.
  recurring_id?: string | null;
  installment_number?: number | null;
  /** IDs iguais = partes da mesma transação dividida entre categorias (mesma
   * data/descrição, valor e categoria próprios cada). null = transação avulsa. */
  split_group_id?: string | null;
  /** Categoria "guarda-chuva" de uma compra dividida (ex: Lazer, pro exemplo
   * cinema+pipoca), gravada igual em todas as partes do grupo — não precisa
   * ser a categoria de nenhuma parte individual. null = sem categoria
   * principal definida (mostra um ícone genérico na lista). */
  split_main_category?: string | null;
  /** Como foi paga (Pix, crédito, débito...). null = não informado — o valor
   * de toda transação lançada antes desse campo existir. */
  payment_method?: PaymentMethod | null;
  /** Cartão de crédito da compra (só quando payment_method = "credit"). */
  card_id?: string | null;
  /** Fatura em que a compra entra ("YYYY-MM" do vencimento). Calculada pelo
   * dia de fechamento do cartão na hora de salvar, mas editável — ver
   * src/lib/cards.ts. */
  invoice_month?: string | null;
  /** Nome do estabelecimento como veio do extrato (só em importadas) — é
   * por ele que a importação reconhece o lugar no mês seguinte. */
  bank_description?: string | null;
  /** Linhas do extrato que esta transação representa (ver
   * lib/importSuggestions: importFingerprint). Evita reimportar. */
  import_refs?: string[] | null;
}

export interface SplitPart {
  categoryId: string;
  amount: number;
  /** Nome do item em si (ex: "Ingresso" numa parte de Lazer, "Pipoca" numa de
   * Alimentação) — opcional. Guardado em `notes` da transação (não em
   * `description`): a descrição continua sendo sempre a da compra inteira,
   * igual em toda parte, pra a linha-resumo agrupada na lista continuar
   * fazendo sentido como "1 compra só". Sem um nome de item, a parte cai de
   * volta na observação geral da compra (`NewSplitTransaction.notes`), se
   * houver. */
  description?: string;
}

export interface NewSplitTransaction {
  type: TransactionType;
  description: string;
  date: string;
  notes?: string;
  /** Pelo menos 2 partes — cada uma vira uma transação real independente. */
  parts: SplitPart[];
  /** Categoria "guarda-chuva" da compra inteira — opcional, só pra dar um
   * ícone/cor coerente à linha-resumo na lista de Transações. */
  mainCategoryId?: string | null;
  /** Uma compra só = uma forma de pagamento só: vale igual pra todas as partes. */
  paymentMethod?: PaymentMethod | null;
  /** Cartão e fatura (só no crédito) — também iguais em todas as partes. */
  cardId?: string | null;
  invoiceMonth?: string | null;
}

/** null = recorrente indefinida (repete todo mês até ser cancelada);
 * um número = parcelado em N vezes (gerado tudo de uma vez na criação). */
export interface RecurringTransaction {
  id: string;
  type: TransactionType;
  amount: number;
  description: string;
  categoryId: string;
  notes?: string;
  startDate: string;
  installmentsTotal: number | null;
  lastGeneratedDate: string;
  active: boolean;
  /** Repassada a cada ocorrência gerada pela série. null = não informado. */
  paymentMethod: PaymentMethod | null;
  /** Cartão de crédito da série; cada ocorrência cai na fatura da sua data. */
  cardId: string | null;
}

export interface Category {
  id: string;
  name: string;
  icon: string;
  color: string;
  type: "default" | "custom";
}

export interface Goal {
  id: string;
  title: string;
  description: string;
  target: number;
  current: number;
  deadline: string;
  color: string;
  icon: string;
}

export interface Investment {
  id: string;
  name: string;
  type: string;
  invested: number;
  currentValue: number;
  startDate: string;
  institution: string;
}

/** "" (DEFAULT_BUDGET_MONTH) = limite padrão, vale em qualquer mês sem
 * override específico. "YYYY-MM" = limite só daquele mês, tem prioridade
 * sobre o padrão — ver getBudgetLimit.
 *
 * `rolloverSince` só é lido/gravado na linha padrão de cada categoria (é uma
 * configuração da categoria, não de um mês específico) — "YYYY-MM" a partir
 * do qual a sobra (ou o excesso) de cada mês passa a somar no limite efetivo
 * do mês seguinte; null/undefined = acúmulo desativado. Ver
 * getEffectiveBudgetLimit. */
export interface Budget {
  categoryId: string;
  limit: number;
  month: string;
  rolloverSince?: string | null;
}

export const DEFAULT_BUDGET_MONTH = "";

export interface NewRecurringTransaction {
  type: TransactionType;
  amount: number;
  description: string;
  categoryId: string;
  notes?: string;
  startDate: string;
  /** null/undefined = recorrente indefinida; N (>1) = parcelado em N vezes. */
  installmentsTotal?: number | null;
  paymentMethod?: PaymentMethod | null;
  cardId?: string | null;
}

interface FinanceContextType {
  transactions: Transaction[];
  categories: Category[];
  goals: Goal[];
  investments: Investment[];
  budgets: Budget[];
  recurringTransactions: RecurringTransaction[];
  cards: Card[];
  invoicePayments: InvoicePayment[];
  loading: boolean;
  addTransaction: (t: Omit<Transaction, "id">) => Promise<void>;
  addTransactionsBulk: (t: Omit<Transaction, "id">[]) => Promise<void>;
  /** Busca direto no banco as transações entre duas datas (inclusive). Usado
   * pela importação de extrato pra checar duplicata contra o que está
   * gravado de fato — o estado local pode estar desatualizado (outra aba,
   * outro aparelho) ou incompleto. */
  fetchTransactionsInRange: (from: string, to: string) => Promise<Transaction[]>;
  /** Transações que já representam alguma destas linhas de extrato
   * (import_refs) — em qualquer data: um reembolso deste mês pode ter sido
   * abatido de uma compra do mês passado. */
  fetchTransactionsByImportRefs: (refs: string[]) => Promise<Transaction[]>;
  /** Pagamentos de fatura direto do banco (mesmo motivo do de cima). */
  fetchInvoicePayments: () => Promise<InvoicePayment[]>;
  /** Quais destas impressões digitais já foram tratadas sem virar
   * transação (compra + estorno total) — tabela import_handled_refs. */
  fetchHandledRefs: (refs: string[]) => Promise<Set<string>>;
  /** Marca linhas de extrato como tratadas. Devolve false se a tabela ainda
   * não existe (migração não rodada). */
  addHandledRefs: (refs: string[], reason?: HandledRefReason) => Promise<boolean>;
  /** Nomes (merchantKey) que o usuário marcou como contas dele em outros
   * bancos — Pix de/para eles vira transferência na importação. Ficam no
   * user_metadata (mesmo lugar do tema), valendo em qualquer aparelho. */
  ownAccountNames: string[];
  addOwnAccountNames: (names: string[]) => Promise<void>;
  removeOwnAccountName: (name: string) => Promise<void>;
  /** Estorno lançado à mão numa despesa (ver lib/refunds: applyRefund). */
  refundTransaction: (id: string, amount: number, date: string) => Promise<void>;
  updateTransaction: (t: Transaction) => Promise<void>;
  deleteTransaction: (id: string) => Promise<void>;
  /** Define a mesma forma de pagamento em várias transações de uma vez (ex:
   * preencher as antigas, que ficaram como "não informado"). */
  setPaymentMethodBulk: (ids: string[], method: PaymentMethod | null) => Promise<void>;
  /** Liga várias transações a um cartão de uma vez (marcando-as como
   * crédito), cada uma na fatura calculada pela sua data. */
  setCardBulk: (ids: string[], cardId: string) => Promise<void>;
  addCard: (c: Omit<Card, "id">) => Promise<void>;
  updateCard: (c: Card) => Promise<void>;
  /** As compras do cartão continuam existindo — só deixam de estar ligadas
   * a ele. Os pagamentos de fatura do cartão são apagados junto. */
  deleteCard: (id: string) => Promise<void>;
  addInvoicePayment: (p: Omit<InvoicePayment, "id">) => Promise<void>;
  deleteInvoicePayment: (id: string) => Promise<void>;
  addRecurringTransaction: (r: NewRecurringTransaction) => Promise<void>;
  cancelRecurringTransaction: (id: string) => Promise<void>;
  addSplitTransaction: (s: NewSplitTransaction) => Promise<void>;
  /** Atualiza os campos "de grupo" de uma compra dividida — a descrição da
   * compra inteira e a categoria principal — em todas as partes de uma vez.
   * Não mexe em categoria/valor/nome de item de nenhuma parte individual:
   * isso continua se editando com updateTransaction, uma parte por vez,
   * igual a qualquer transação avulsa. */
  updateSplitGroup: (groupId: string, patch: { description: string; mainCategoryId: string | null }) => Promise<void>;
  /** Apaga TODAS as partes de uma compra dividida de uma vez — diferente de
   * deleteTransaction (que apaga uma parte isolada, deixando as outras).
   * Sem undo de propósito: é uma ação de várias linhas de uma vez, então
   * pede confirmação explícita antes (ver ConfirmDeleteDialog em
   * Transactions), em vez do toast com "desfazer" de 5s usado pra uma
   * transação avulsa. */
  deleteSplitGroup: (groupId: string) => Promise<void>;
  addCategory: (c: Omit<Category, "id">) => Promise<void>;
  updateCategory: (c: Category) => Promise<void>;
  deleteCategory: (id: string) => Promise<void>;
  addGoal: (g: Omit<Goal, "id">) => Promise<void>;
  updateGoal: (g: Goal) => Promise<void>;
  deleteGoal: (id: string) => Promise<void>;
  addInvestment: (i: Omit<Investment, "id">) => Promise<void>;
  updateInvestment: (i: Investment) => Promise<void>;
  deleteInvestment: (id: string) => Promise<void>;
  updateBudget: (b: Budget) => Promise<void>;
  deleteBudget: (categoryId: string, month: string) => Promise<void>;
  updateBudgetRollover: (categoryId: string, enabled: boolean, sinceMonth: string) => Promise<void>;
  currentMonth: string;
  setCurrentMonth: (month: string) => void;
}

type GoalRow = {
  id: string;
  title: string;
  description: string | null;
  target: number;
  current: number;
  deadline: string;
  color: string;
  icon: string;
};
type InvestmentRow = {
  id: string;
  name: string;
  type: string;
  invested: number;
  current_value: number;
  start_date: string;
  institution: string | null;
};
type BudgetRow = {
  category_id: string;
  limit_amount: number;
  month: string;
  rollover_since: string | null;
};
type RecurringTransactionRow = {
  id: string;
  type: TransactionType;
  amount: number;
  description: string;
  category_id: string;
  notes: string | null;
  start_date: string;
  installments_total: number | null;
  last_generated_date: string;
  active: boolean;
  payment_method: PaymentMethod | null;
  card_id: string | null;
};
type CardRow = {
  id: string;
  name: string;
  color: string;
  limit_amount: number | null;
  closing_day: number;
  due_day: number;
};
type InvoicePaymentRow = {
  id: string;
  card_id: string;
  invoice_month: string;
  amount: number;
  paid_at: string;
  notes: string | null;
};

const DEFAULT_CATEGORIES: Category[] = [
  { id: "cat-1", name: "Alimentação", icon: "🍽️", color: "#f59e0b", type: "default" },
  { id: "cat-2", name: "Transporte", icon: "🚗", color: "#3b82f6", type: "default" },
  { id: "cat-3", name: "Moradia", icon: "🏠", color: "#8b5cf6", type: "default" },
  { id: "cat-4", name: "Saúde", icon: "❤️", color: "#ef4444", type: "default" },
  { id: "cat-5", name: "Educação", icon: "📚", color: "#10b981", type: "default" },
  { id: "cat-6", name: "Lazer", icon: "🎮", color: "#ec4899", type: "default" },
  { id: "cat-7", name: "Compras", icon: "🛒", color: "#3526c4", type: "default" },
  { id: "cat-8", name: "Investimentos", icon: "📈", color: "#10d9a4", type: "default" },
  { id: "cat-9", name: "Salário", icon: "💼", color: "#22c55e", type: "default" },
  { id: "cat-10", name: "Freelance", icon: "💻", color: "#6366f1", type: "default" },
  { id: "cat-11", name: "Outros", icon: "📦", color: "#94a3b8", type: "default" },
];

/** Mês-calendário de hoje ("YYYY-MM"). Também é o teto do seletor de mês da
 * navbar — não faz sentido planejar/olhar orçamento de um mês futuro que
 * ainda nem começou. */
export function todayMonth(): string {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
}

export function getTodayDateInput(): string {
  const today = new Date();
  return [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, "0"),
    String(today.getDate()).padStart(2, "0"),
  ].join("-");
}

export function toLocalDate(date: string): Date {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  return new Date(year, month - 1, day, 12);
}

export function toLocalMonthDate(month: string): Date {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Date(year, monthNumber - 1, 1, 12);
}

export interface MonthTotals {
  income: number;
  expense: number;
  balance: number;
}

export function getMonthTotals(transactions: Transaction[], month: string): MonthTotals {
  if (isMonthKey(month)) {
    const totals = getTransactionIndex(transactions).totalsByMonth.get(month);
    const income = totals?.income ?? 0;
    const expense = totals?.expense ?? 0;
    return { income, expense, balance: income - expense };
  }
  const monthTransactions = transactions.filter((t) => t.date.startsWith(month));
  const income = monthTransactions
    .filter((t) => t.type === "income")
    .reduce((sum, t) => sum + t.amount, 0);
  const expense = monthTransactions
    .filter((t) => t.type === "expense")
    .reduce((sum, t) => sum + t.amount, 0);

  return { income, expense, balance: income - expense };
}

/**
 * Lista de meses ("YYYY-MM") com pelo menos uma transação, em ordem crescente.
 * `extraMonths` é útil para garantir que um mês sem transações (ex: o mês
 * corrente selecionado) apareça mesmo assim, ex: getDistinctMonths(txs, [currentMonth]).
 */
export function getDistinctMonths(transactions: Transaction[], extraMonths: string[] = []): string[] {
  const months = getTransactionIndex(transactions).months;
  if (extraMonths.length === 0) return [...months];
  return [...new Set([...extraMonths, ...months])].sort();
}

/** Soma de despesas por categoria. Sem `month`, soma o histórico inteiro. */
export function sumExpensesByCategory(transactions: Transaction[], month?: string): Record<string, number> {
  if (!month || isMonthKey(month)) {
    const index = getTransactionIndex(transactions);
    const source = month ? index.expenseByMonthCategory.get(month) : index.expenseByCategory;
    // Cópia: quem chama pode alterar o objeto sem estragar o índice.
    return source ? Object.fromEntries(source) : {};
  }
  const totals: Record<string, number> = {};
  for (const t of transactions) {
    if (t.type !== "expense") continue;
    if (month && !t.date.startsWith(month)) continue;
    totals[t.category] = (totals[t.category] || 0) + t.amount;
  }
  return totals;
}

/** Total gasto em uma categoria específica. Sem `month`, soma o histórico inteiro. */
export function getCategorySpend(transactions: Transaction[], categoryId: string, month?: string): number {
  if (!month || isMonthKey(month)) {
    const index = getTransactionIndex(transactions);
    const source = month ? index.expenseByMonthCategory.get(month) : index.expenseByCategory;
    return source?.get(categoryId) || 0;
  }
  return sumExpensesByCategory(transactions, month)[categoryId] || 0;
}

/** Saldo acumulado (receitas - despesas) de todas as transações até e incluindo `uptoMonth`. */
export function getAccumulatedBalance(transactions: Transaction[], uptoMonth: string): number {
  if (isMonthKey(uptoMonth)) {
    // Soma mês a mês pelo índice: O(meses), não O(transações).
    const { months, totalsByMonth } = getTransactionIndex(transactions);
    let income = 0;
    let expense = 0;
    for (const month of months) {
      if (month > uptoMonth) break;
      const totals = totalsByMonth.get(month)!;
      income += totals.income;
      expense += totals.expense;
    }
    return income - expense;
  }
  const relevant = transactions.filter((t) => (t.date?.slice(0, 7) ?? "") <= uptoMonth);
  const income = relevant.filter((t) => t.type === "income").reduce((sum, t) => sum + t.amount, 0);
  const expense = relevant.filter((t) => t.type === "expense").reduce((sum, t) => sum + t.amount, 0);
  return income - expense;
}

/**
 * Limite efetivo de uma categoria num mês: usa o override daquele mês
 * específico quando existe, senão cai pro limite padrão (DEFAULT_BUDGET_MONTH).
 * Sem override nenhum, retorna 0 (sem limite definido).
 */
export function getBudgetLimit(budgets: Budget[], categoryId: string, month: string): number {
  const override = budgets.find((b) => b.categoryId === categoryId && b.month === month);
  if (override) return override.limit;
  const fallback = budgets.find((b) => b.categoryId === categoryId && b.month === DEFAULT_BUDGET_MONTH);
  return fallback?.limit ?? 0;
}

/** IDs distintos de categoria que têm algum limite configurado (padrão e/ou por mês). */
export function getBudgetCategoryIds(budgets: Budget[]): string[] {
  return [...new Set(budgets.map((b) => b.categoryId))];
}

/**
 * Soma `months` meses a uma data "YYYY-MM-DD", preservando o dia quando
 * possível e "encurtando" pro último dia do mês de destino quando não (ex:
 * 31/01 + 1 mês = 28 ou 29/02, nunca 03/03 — o que Date.setMonth faria
 * sozinho por conta do overflow de dias).
 */
export function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const targetIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetIndex / 12);
  const targetMonth = ((targetIndex % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  return [targetYear, String(targetMonth + 1).padStart(2, "0"), String(clampedDay).padStart(2, "0")].join("-");
}

/** Quantos meses de calendário separam duas datas "YYYY-MM-DD" (só ano/mês, ignora o dia). */
function monthDiff(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

/** Mês (YYYY-MM) a partir do qual o acúmulo de sobra está ativo numa
 * categoria, ou null se estiver desativado. Vive só na linha padrão do
 * orçamento (month = DEFAULT_BUDGET_MONTH) — é uma configuração da
 * categoria, não de um mês específico. */
export function getBudgetRolloverSince(budgets: Budget[], categoryId: string): string | null {
  const defaultRow = budgets.find((b) => b.categoryId === categoryId && b.month === DEFAULT_BUDGET_MONTH);
  return defaultRow?.rolloverSince ?? null;
}

/**
 * Sobra (ou excesso, se negativa) acumulada de uma categoria com rollover
 * ativo: soma "limite configurado − gasto" de cada mês desde que o acúmulo
 * foi ligado (`rolloverSince`, inclusive) até o mês anterior a `month`
 * (exclusive). Meses sem limite configurado não entram na soma — não tem o
 * que "sobrar" de um limite que nunca existiu.
 */
export function getBudgetRolloverCarry(
  transactions: Transaction[],
  budgets: Budget[],
  categoryId: string,
  month: string,
): number {
  const since = getBudgetRolloverSince(budgets, categoryId);
  if (!since || since >= month) return 0;

  let carry = 0;
  let cursor = since;
  while (cursor < month) {
    const limit = getBudgetLimit(budgets, categoryId, cursor);
    if (limit > 0) {
      carry += limit - getCategorySpend(transactions, categoryId, cursor);
    }
    cursor = addMonths(`${cursor}-01`, 1).slice(0, 7);
  }
  return carry;
}

/**
 * Limite efetivo de uma categoria num mês, já considerando o acúmulo de
 * sobra quando ativo. Sem limite configurado (getBudgetLimit = 0), o
 * rollover não se aplica — nunca "inventa" um limite do nada. O resultado
 * nunca é negativo (uma categoria não fica "devendo" limite pro mês
 * seguinte, mesmo estourando feio) — mas o excesso real continua entrando
 * na conta de getBudgetRolloverCarry pros meses seguintes, porque ela usa o
 * limite configurado puro, não este valor já limitado a zero.
 */
export function getEffectiveBudgetLimit(
  transactions: Transaction[],
  budgets: Budget[],
  categoryId: string,
  month: string,
): number {
  const base = getBudgetLimit(budgets, categoryId, month);
  if (base <= 0) return base;
  const carry = getBudgetRolloverCarry(transactions, budgets, categoryId, month);
  return Math.max(0, base + carry);
}

export type InsightKind = "warning" | "positive" | "neutral";

export interface FinancialInsight {
  id: string;
  kind: InsightKind;
  title: string;
  description: string;
}

// Abaixo desse valor, a média histórica de uma categoria é considerada baixa
// demais pra servir de referência confiável (evita apontar "gastou 300% a
// mais" numa categoria que só teve R$5 de gasto ocasional antes).
const OUTLIER_MIN_AVERAGE = 20;
const OUTLIER_MIN_INCREASE_PCT = 25;
// Só projeta o fechamento do mês a partir do 5º dia — com pouquíssimos dias
// de dado, a extrapolação linear fica sensível demais a um gasto pontual.
const PROJECTION_MIN_DAY = 5;
const SAVINGS_RATE_GOOD_PCT = 20;
const MAX_INSIGHTS = 3;

/**
 * Insights automáticos calculados só a partir do histórico de transações que
 * o usuário já tem — nada de IA/serviço externo, apenas comparações
 * estatísticas simples (média histórica, ritmo de gastos, taxa de poupança).
 * Limitado a MAX_INSIGHTS pra não virar um mural de avisos: cada regra só
 * entra na lista quando realmente tem algo relevante pra dizer.
 */
export function getFinancialInsights(
  transactions: Transaction[],
  categories: Category[],
  currentMonth: string,
  today: Date = new Date(),
): FinancialInsight[] {
  const insights: FinancialInsight[] = [];

  // 1) Categoria com gasto fora do padrão neste mês, comparado à média dos
  // 3 meses anteriores — a mais acionável das três, então entra primeiro.
  const trailingMonths = [1, 2, 3].map((n) => addMonths(`${currentMonth}-01`, -n).slice(0, 7));
  const currentSpend = sumExpensesByCategory(transactions, currentMonth);
  let outlier: { categoryId: string; pct: number; current: number } | null = null;

  for (const [categoryId, current] of Object.entries(currentSpend)) {
    const trailingTotal = trailingMonths.reduce(
      (sum, m) => sum + (sumExpensesByCategory(transactions, m)[categoryId] || 0),
      0,
    );
    const average = trailingTotal / trailingMonths.length;
    if (average < OUTLIER_MIN_AVERAGE) continue;

    const pct = ((current - average) / average) * 100;
    if (pct >= OUTLIER_MIN_INCREASE_PCT && (!outlier || pct > outlier.pct)) {
      outlier = { categoryId, pct, current };
    }
  }
  if (outlier) {
    const categoryName = categories.find((c) => c.id === outlier.categoryId)?.name ?? "uma categoria";
    insights.push({
      id: "category-outlier",
      kind: "warning",
      title: "Gasto fora do padrão",
      description: `${categoryName}: ${formatCurrency(outlier.current)} este mês, ${outlier.pct.toFixed(0)}% acima da média dos últimos 3 meses.`,
    });
  }

  // 2) Projeção de fechamento do mês, pelo ritmo de gastos até agora — só
  // faz sentido para o mês corrente de verdade (currentMonth == mês real de
  // `today`), nunca para um mês passado que já fechou.
  const isRealCurrentMonth = currentMonth === `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
  const dayOfMonth = today.getDate();
  const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const currentTotals = getMonthTotals(transactions, currentMonth);
  if (isRealCurrentMonth && dayOfMonth >= PROJECTION_MIN_DAY && dayOfMonth < daysInMonth && currentTotals.expense > 0) {
    const { income, expense } = currentTotals;
    const projectedExpense = (expense / dayOfMonth) * daysInMonth;
    const projectedBalance = income - projectedExpense;
    insights.push({
      id: "month-projection",
      kind: projectedBalance >= 0 ? "positive" : "warning",
      title: "Projeção do mês",
      description: projectedBalance >= 0
        ? `No ritmo atual de gastos, você deve fechar o mês com ${formatCurrency(projectedBalance)} de saldo.`
        : `No ritmo atual de gastos, você deve fechar o mês no negativo em ${formatCurrency(Math.abs(projectedBalance))}.`,
    });
  }

  // 3) Taxa de poupança do mês — só comenta nos extremos (muito boa ou
  // negativa), pra não virar ruído todo mês com um número mediano qualquer.
  const { income, balance } = currentTotals;
  if (income > 0) {
    const savingsRate = (balance / income) * 100;
    if (savingsRate >= SAVINGS_RATE_GOOD_PCT) {
      insights.push({
        id: "savings-rate",
        kind: "positive",
        title: "Ótimo ritmo de economia",
        description: `Você guardou ${savingsRate.toFixed(0)}% da sua renda este mês. Continue assim!`,
      });
    } else if (balance < 0) {
      insights.push({
        id: "savings-rate",
        kind: "warning",
        title: "Gastos acima da renda",
        description: `Você gastou ${formatCurrency(Math.abs(balance))} a mais do que recebeu este mês.`,
      });
    }
  }

  return insights.slice(0, MAX_INSIGHTS);
}

/**
 * Campo `payment_method` pra um insert — só incluído quando há uma forma
 * escolhida. Sem forma, a coluna fica de fora do insert (o banco grava null
 * do mesmo jeito), o que mantém criar recorrência/compra dividida
 * funcionando mesmo num banco onde a migração da coluna ainda não rodou.
 */
function paymentMethodColumn(method: PaymentMethod | null | undefined): { payment_method?: PaymentMethod } {
  return method ? { payment_method: method } : {};
}

/**
 * Campos de cartão pra um insert: card_id + invoice_month (a fatura dada, ou
 * a calculada pela data e pelos dias do cartão). Mesma ideia de
 * paymentMethodColumn: sem cartão, as colunas ficam de fora do insert.
 */
function cardColumns(
  cards: Card[],
  cardId: string | null | undefined,
  date: string,
  invoiceMonth?: string | null,
): { card_id?: string; invoice_month?: string } {
  if (!cardId) return {};
  const card = cards.find((c) => c.id === cardId);
  if (!card) return {};
  return { card_id: card.id, invoice_month: invoiceMonth || getInvoiceMonthForDate(date, card.closingDay, card.dueDay) };
}

/**
 * Insere ocorrências geradas de uma série recorrente sem duplicar: com o app
 * aberto em duas abas ou dois aparelhos, os dois catch-ups rodavam ao mesmo
 * tempo e inseriam as mesmas ocorrências (mesma série, mesma data) duas
 * vezes. A constraint transactions_recurring_date_unique (recurring_id, date)
 * barra a segunda, e o upsert com ignoreDuplicates só pula as que já existem
 * — devolvendo apenas as que esta chamada criou de fato.
 *
 * 42P10 = a constraint ainda não existe (migração não rodou neste banco):
 * cai no insert simples de antes, pra recorrência não parar de funcionar.
 */
async function insertRecurringOccurrences(rows: Record<string, unknown>[]) {
  const result = await supabase
    .from("transactions")
    .upsert(rows, { onConflict: "recurring_id,date", ignoreDuplicates: true })
    .select("*");
  if (result.error?.code === "42P10") {
    return supabase.from("transactions").insert(rows).select("*");
  }
  return result;
}

function mapCard(row: CardRow): Card {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    limit: row.limit_amount === null ? null : Number(row.limit_amount),
    closingDay: row.closing_day,
    dueDay: row.due_day,
  };
}

function mapInvoicePayment(row: InvoicePaymentRow): InvoicePayment {
  return {
    id: row.id,
    cardId: row.card_id,
    invoiceMonth: row.invoice_month,
    amount: Number(row.amount),
    paidAt: row.paid_at,
    notes: row.notes ?? undefined,
  };
}

/** Erro de "tabela não existe" do PostgREST/Postgres — usado pra não
 * mostrar erro de carregamento das tabelas de cartão num banco em que a
 * migração delas ainda não rodou (o app funciona normal, só sem cartões). */
function isMissingTableError(error: { code?: string } | null): boolean {
  return error?.code === "PGRST205" || error?.code === "42P01";
}

/** Coluna que o código usa mas o banco ainda não tem (migração do
 * schema.sql não rodada): PGRST204 no insert/update, 42703 no filtro. */
function isMissingColumnError(error: { code?: string } | null): boolean {
  return error?.code === "PGRST204" || error?.code === "42703";
}

/** Colunas da memória da importação — opcionais: sem a migração rodada, a
 * transação é gravada sem elas em vez de a importação inteira falhar. */
function withoutImportMemory<T extends Partial<Transaction>>(row: T): T {
  const rest = { ...row };
  delete rest.bank_description;
  delete rest.import_refs;
  return rest;
}

const IMPORT_MEMORY_MISSING_MESSAGE =
  "Importado, mas sem a memória de nomes/duplicatas: rode a migração mais recente do supabase/schema.sql no Supabase.";

function mapRecurringTransaction(row: RecurringTransactionRow): RecurringTransaction {
  return {
    id: row.id,
    type: row.type,
    amount: Number(row.amount),
    description: row.description,
    categoryId: row.category_id,
    notes: row.notes ?? undefined,
    startDate: row.start_date,
    installmentsTotal: row.installments_total,
    lastGeneratedDate: row.last_generated_date,
    active: row.active,
    // `?? null`: linhas lidas antes da migração rodar não trazem a coluna.
    paymentMethod: row.payment_method ?? null,
    cardId: row.card_id ?? null,
  };
}

function mapGoal(row: GoalRow): Goal {
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? "",
    target: Number(row.target),
    current: Number(row.current),
    deadline: row.deadline,
    color: row.color,
    icon: row.icon,
  };
}

function mapInvestment(row: InvestmentRow): Investment {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    invested: Number(row.invested),
    currentValue: Number(row.current_value),
    startDate: row.start_date,
    institution: row.institution ?? "",
  };
}

function mapBudget(row: BudgetRow): Budget {
  return {
    categoryId: row.category_id,
    limit: Number(row.limit_amount),
    month: row.month,
    rolloverSince: row.rollover_since,
  };
}

/** Por que uma linha de extrato foi tratada sem virar transação. */
export type HandledRefReason = "refund" | "transfer";

const FinanceContext = createContext<FinanceContextType | null>(null);

export function FinanceProvider({ children }: { children: React.ReactNode }) {
  const { user, loading: authLoading } = useAuth();
  const storedOwnNames: unknown = user?.user_metadata?.own_account_names;
  // Validado: user_metadata é editável pelo próprio usuário, não confiar no formato.
  const ownAccountNames = useMemo(
    () => (Array.isArray(storedOwnNames) ? storedOwnNames.filter((n): n is string => typeof n === "string").slice(0, 200) : []),
    [storedOwnNames],
  );
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [investments, setInvestments] = useState<Investment[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [recurringTransactions, setRecurringTransactions] = useState<RecurringTransaction[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [invoicePayments, setInvoicePayments] = useState<InvoicePayment[]>([]);
  const [loading, setLoading] = useState(true);
  // Mês selecionado globalmente pelo usuário no seletor da navbar — começa
  // no mês-calendário de hoje, mas pode ser trocado livremente. Dashboard,
  // Planejamento e Relatórios usam esse valor diretamente; Gráficos e
  // Controle Mensal têm sua própria navegação de mês (útil pra comparar
  // vários meses seguidos sem perder o lugar), mas sincronizam o ponto de
  // partida com este valor sempre que ele muda — ver os efeitos em cada
  // componente.
  const [currentMonth, setCurrentMonth] = useState(todayMonth);

  // O usuário já vem resolvido pelo AuthProvider (uma única assinatura de
  // auth para o app inteiro) — não precisa de um supabase.auth.getUser()
  // extra a cada mutação, só validar que existe uma sessão em memória.
  const requireUser = useCallback(() => {
    if (!user) {
      toast.error("Sua sessão expirou. Faça login novamente para continuar.");
      throw new Error("Usuário não autenticado");
    }
    return user;
  }, [user]);

  const ensureDefaultCategories = useCallback(async (authUser: User, existing: Category[]) => {
    if (existing.length > 0) return existing;

    const { data, error } = await supabase
      .from("categories")
      .insert(DEFAULT_CATEGORIES.map((category) => ({ ...category, user_id: authUser.id })))
      .select("*")
      .order("name", { ascending: true });

    if (error) {
      // "23505" = violação de unicidade (constraint categories_user_name_unique_idx).
      // Significa que outra aba/requisição já criou as categorias padrão
      // enquanto esta também tentava — não é uma falha real, só busca o que
      // já existe em vez de duplicar ou deixar o usuário sem categoria nenhuma.
      if (error.code === "23505") {
        const { data: refetched, error: refetchError } = await supabase
          .from("categories")
          .select("*")
          .eq("user_id", authUser.id)
          .order("name", { ascending: true });

        if (!refetchError && refetched && refetched.length > 0) {
          return refetched as Category[];
        }
      }

      console.error("Erro ao criar categorias padrão:", error);
      toast.error("Não foi possível criar suas categorias padrão. Tente recarregar a página.");
      return [];
    }

    return (data ?? []) as Category[];
  }, []);

  // Gera as ocorrências que uma série recorrente indefinida (installmentsTotal
  // null) "deveria" ter e ainda não tem, com base em quantos meses se
  // passaram desde a última geração. É isso que substitui um cron/job de
  // servidor, que este app não tem: a própria abertura do app, de vez em
  // quando, "põe em dia" as recorrências ativas. Parcelados não entram aqui
  // — já nascem com todas as ocorrências geradas de uma vez (ver
  // addRecurringTransaction) e ficam com active=false.
  const catchUpRecurringTransactions = useCallback(async (
    authUser: User,
    recurring: RecurringTransaction[],
    loadedTransactions: Transaction[],
    loadedCards: Card[],
  ): Promise<{ transactions: Transaction[]; recurring: RecurringTransaction[] }> => {
    const today = getTodayDateInput();
    let nextTransactions = loadedTransactions;
    let nextRecurring = recurring;

    for (const series of recurring) {
      if (!series.active || series.installmentsTotal !== null) continue;

      const monthsBehind = monthDiff(series.lastGeneratedDate, today);
      if (monthsBehind <= 0) continue;

      // Limite de segurança: uma série esquecida por anos (conta antiga,
      // período sem abrir o app) não deveria gerar centenas de lançamentos
      // de uma vez só na próxima abertura.
      const toGenerate = Math.min(monthsBehind, 24);
      const newRows = Array.from({ length: toGenerate }, (_, i) => ({
        type: series.type,
        amount: series.amount,
        description: series.description,
        category: series.categoryId,
        date: addMonths(series.lastGeneratedDate, i + 1),
        notes: series.notes,
        recurring_id: series.id,
        ...paymentMethodColumn(series.paymentMethod),
        ...cardColumns(loadedCards, series.cardId, addMonths(series.lastGeneratedDate, i + 1)),
        user_id: authUser.id,
      }));

      const { data, error } = await insertRecurringOccurrences(newRows);
      if (error) {
        // Uma série com problema (ex: categoria apagada) não deveria travar
        // o carregamento das outras — só loga e segue pras próximas.
        console.error("Erro ao gerar ocorrências de transação recorrente:", error);
        continue;
      }

      nextTransactions = [...(data as Transaction[]), ...nextTransactions];

      const newLastGeneratedDate = addMonths(series.lastGeneratedDate, toGenerate);
      const { error: updateError } = await supabase
        .from("recurring_transactions")
        .update({ last_generated_date: newLastGeneratedDate })
        .eq("id", series.id)
        .eq("user_id", authUser.id);

      if (updateError) {
        console.error("Erro ao atualizar data da última ocorrência gerada:", updateError);
      }

      nextRecurring = nextRecurring.map((r) => r.id === series.id ? { ...r, lastGeneratedDate: newLastGeneratedDate } : r);
    }

    return { transactions: nextTransactions, recurring: nextRecurring };
  }, []);

  const loadFinanceData = useCallback(async (authUser: User | null) => {
    setLoading(true);

    try {
      if (!authUser) {
        setTransactions([]);
        setCategories([]);
        setGoals([]);
        setInvestments([]);
        setBudgets([]);
        setRecurringTransactions([]);
        setCards([]);
        setInvoicePayments([]);
        return;
      }

      const [
        transactionsResult,
        categoriesResult,
        goalsResult,
        investmentsResult,
        budgetsResult,
        recurringResult,
        cardsResult,
        invoicePaymentsResult,
      ] = await Promise.all([
        // As que crescem sem limite vêm paginadas (fetchAllPages): o Supabase
        // corta qualquer consulta em 1000 linhas, sem avisar.
        fetchAllPages<Transaction, PostgrestError>((from, to, withCount) =>
          supabase.from("transactions").select("*", withCount ? { count: "exact" } : undefined)
            .eq("user_id", authUser.id)
            .order("date", { ascending: false }).order("id", { ascending: false })
            .range(from, to)),
        supabase.from("categories").select("*").eq("user_id", authUser.id).order("name", { ascending: true }),
        supabase.from("goals").select("*").eq("user_id", authUser.id).order("deadline", { ascending: true }),
        supabase.from("investments").select("*").eq("user_id", authUser.id).order("start_date", { ascending: false }),
        supabase.from("budgets").select("category_id, limit_amount, month, rollover_since").eq("user_id", authUser.id),
        fetchAllPages<RecurringTransactionRow, PostgrestError>((from, to, withCount) =>
          supabase.from("recurring_transactions").select("*", withCount ? { count: "exact" } : undefined)
            .eq("user_id", authUser.id)
            .order("id", { ascending: true })
            .range(from, to)),
        supabase.from("cards").select("*").eq("user_id", authUser.id).order("name", { ascending: true }),
        fetchAllPages<InvoicePaymentRow, PostgrestError>((from, to, withCount) =>
          supabase.from("card_invoice_payments").select("*", withCount ? { count: "exact" } : undefined)
            .eq("user_id", authUser.id)
            .order("paid_at", { ascending: false }).order("id", { ascending: false })
            .range(from, to)),
      ]);

      const failures: string[] = [];
      if (transactionsResult.error) { console.error("Erro ao carregar transações:", transactionsResult.error); failures.push("transações"); }
      if (categoriesResult.error) { console.error("Erro ao carregar categorias:", categoriesResult.error); failures.push("categorias"); }
      if (goalsResult.error) { console.error("Erro ao carregar metas:", goalsResult.error); failures.push("metas"); }
      if (investmentsResult.error) { console.error("Erro ao carregar investimentos:", investmentsResult.error); failures.push("investimentos"); }
      if (budgetsResult.error) { console.error("Erro ao carregar orçamentos:", budgetsResult.error); failures.push("orçamentos"); }
      if (recurringResult.error) { console.error("Erro ao carregar transações recorrentes:", recurringResult.error); failures.push("transações recorrentes"); }
      if (cardsResult.error && !isMissingTableError(cardsResult.error)) { console.error("Erro ao carregar cartões:", cardsResult.error); failures.push("cartões"); }
      if (invoicePaymentsResult.error && !isMissingTableError(invoicePaymentsResult.error)) { console.error("Erro ao carregar pagamentos de fatura:", invoicePaymentsResult.error); failures.push("pagamentos de fatura"); }

      if (failures.length > 0) {
        toast.error(`Não foi possível carregar: ${failures.join(", ")}. Tente recarregar a página.`);
      }

      const userCategories = await ensureDefaultCategories(authUser, (categoriesResult.data ?? []) as Category[]);
      const loadedRecurring = ((recurringResult.data ?? []) as RecurringTransactionRow[]).map(mapRecurringTransaction);
      const loadedTransactions = (transactionsResult.data ?? []) as Transaction[];
      const loadedCards = ((cardsResult.data ?? []) as CardRow[]).map(mapCard);

      const { transactions: finalTransactions, recurring: finalRecurring } = recurringResult.error
        ? { transactions: loadedTransactions, recurring: loadedRecurring }
        : await catchUpRecurringTransactions(authUser, loadedRecurring, loadedTransactions, loadedCards);

      setTransactions(finalTransactions);
      setCategories(userCategories);
      setGoals(((goalsResult.data ?? []) as GoalRow[]).map(mapGoal));
      setInvestments(((investmentsResult.data ?? []) as InvestmentRow[]).map(mapInvestment));
      setBudgets(((budgetsResult.data ?? []) as BudgetRow[]).map(mapBudget));
      setRecurringTransactions(finalRecurring);
      setCards(loadedCards);
      setInvoicePayments(((invoicePaymentsResult.data ?? []) as InvoicePaymentRow[]).map(mapInvoicePayment));
    } catch (err) {
      console.error("Erro inesperado ao carregar dados financeiros:", err);
      toast.error("Não foi possível carregar seus dados. Verifique sua conexão e tente novamente.");
    } finally {
      setLoading(false);
    }
  }, [ensureDefaultCategories, catchUpRecurringTransactions]);

  useEffect(() => {
    // Espera o AuthProvider resolver a sessão inicial antes de decidir se
    // carrega dados de um usuário ou limpa tudo (evita um fetch "sem
    // usuário" só porque a sessão ainda não chegou do storage).
    if (authLoading) return;
    loadFinanceData(user);
    // user?.id (não o objeto `user`) é o que realmente deve disparar um novo
    // carregamento — o objeto de sessão é recriado a cada refresh de token
    // (a cada ~1h) mesmo sendo o mesmo usuário, e isso não deveria refazer
    // as 5 queries de novo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, authLoading, loadFinanceData]);

  const value = useMemo<FinanceContextType>(() => ({
    transactions,
    categories,
    goals,
    investments,
    budgets,
    recurringTransactions,
    cards,
    invoicePayments,
    loading,
    currentMonth,
    setCurrentMonth,

    addTransaction: async (transaction) => {
      const user = await requireUser();

      const { data, error } = await supabase
        .from("transactions")
        .insert({ ...transaction, user_id: user.id })
        .select("*")
        .single();

      if (error) {
        console.error("Erro ao adicionar transação:", error);
        toast.error("Não foi possível adicionar a transação. Tente novamente.");
        throw error;
      }

      setTransactions((prev) => [data as Transaction, ...prev]);
    },

    // Usado pela importação de extrato (CSV/OFX) — um insert só pra todas as
    // transações da vez, em vez de N chamadas de addTransaction em sequência.
    addTransactionsBulk: async (transactions) => {
      if (transactions.length === 0) return;
      const user = await requireUser();

      const rows = transactions.map((t) => ({ ...t, user_id: user.id }));
      let { data, error } = await supabase.from("transactions").insert(rows).select("*");
      if (error && isMissingColumnError(error) && rows.some((r) => r.bank_description !== undefined || r.import_refs !== undefined)) {
        ({ data, error } = await supabase.from("transactions").insert(rows.map(withoutImportMemory)).select("*"));
        if (!error) toast.warning(IMPORT_MEMORY_MISSING_MESSAGE);
      }

      if (error) {
        console.error("Erro ao importar transações:", error);
        toast.error("Não foi possível importar as transações.");
        throw error;
      }

      setTransactions((prev) => [...(data as Transaction[]), ...prev]);
    },

    fetchTransactionsInRange: async (from, to) => {
      const user = await requireUser();
      const { data, error } = await fetchAllPages<Transaction, PostgrestError>((start, end, withCount) =>
        supabase.from("transactions").select("*", withCount ? { count: "exact" } : undefined)
          .eq("user_id", user.id)
          .gte("date", from)
          .lte("date", to)
          .order("date", { ascending: false }).order("id", { ascending: false })
          .range(start, end));

      if (error) {
        console.error("Erro ao buscar transações do período:", error);
        throw error;
      }
      return data as Transaction[];
    },

    fetchTransactionsByImportRefs: async (refs) => {
      if (refs.length === 0) return [];
      const user = await requireUser();
      const { data, error } = await fetchAllPages<Transaction, PostgrestError>((start, end, withCount) =>
        supabase.from("transactions").select("*", withCount ? { count: "exact" } : undefined)
          .eq("user_id", user.id)
          .overlaps("import_refs", refs)
          .order("id", { ascending: true })
          .range(start, end));

      if (error) {
        // Sem a migração não existe import_refs: nenhuma linha foi marcada.
        if (isMissingColumnError(error)) return [];
        console.error("Erro ao buscar transações importadas:", error);
        throw error;
      }
      return data as Transaction[];
    },

    fetchHandledRefs: async (refs) => {
      if (refs.length === 0) return new Set();
      const user = await requireUser();
      const handled = new Set<string>();
      // Em lotes: os valores vão na URL (filtro `in`).
      for (let i = 0; i < refs.length; i += 100) {
        const { data, error } = await supabase
          .from("import_handled_refs")
          .select("ref")
          .eq("user_id", user.id)
          .in("ref", refs.slice(i, i + 100));
        if (error) {
          if (isMissingTableError(error)) return handled;
          console.error("Erro ao buscar linhas de extrato tratadas:", error);
          throw error;
        }
        for (const row of data as { ref: string }[]) handled.add(row.ref);
      }
      return handled;
    },

    addHandledRefs: async (refs, reason = "refund") => {
      if (refs.length === 0) return true;
      const user = await requireUser();
      const { error } = await supabase
        .from("import_handled_refs")
        .upsert([...new Set(refs)].map((ref) => ({ user_id: user.id, ref, reason })), { onConflict: "user_id,ref", ignoreDuplicates: true });
      if (error) {
        if (isMissingTableError(error)) return false;
        console.error("Erro ao marcar linhas de extrato como tratadas:", error);
        throw error;
      }
      return true;
    },

    ownAccountNames,

    addOwnAccountNames: async (names) => {
      const next = [...new Set([...ownAccountNames, ...names])];
      if (next.length === ownAccountNames.length) return;
      const { error } = await supabase.auth.updateUser({ data: { own_account_names: next } });
      if (error) {
        console.error("Erro ao salvar contas próprias:", error);
        throw error;
      }
    },

    removeOwnAccountName: async (name) => {
      const { error } = await supabase.auth.updateUser({ data: { own_account_names: ownAccountNames.filter((n) => n !== name) } });
      if (error) {
        console.error("Erro ao remover conta própria:", error);
        toast.error("Não foi possível remover. Tente de novo.");
        throw error;
      }
    },

    // Usa as próprias ações do contexto (value.*): só roda depois de montado.
    refundTransaction: async (id, amount, date) => {
      const transaction = transactions.find((t) => t.id === id);
      if (!transaction) throw new Error("Transação não encontrada.");
      const result = applyRefund(transaction, amount, date);
      if ("error" in result) {
        toast.error(result.error);
        throw new Error(result.error);
      }
      if (result.action === "update") {
        await value.updateTransaction(result.transaction);
        return;
      }
      await value.deleteTransaction(id);
      const remembered = await value.addHandledRefs(result.handledRefs).catch(() => false);
      if (!remembered && result.handledRefs.length > 0) {
        toast.warning("Compra removida, mas sem a migração mais recente do supabase/schema.sql ela pode voltar se você reimportar o mesmo extrato.");
      }
    },

    fetchInvoicePayments: async () => {
      const user = await requireUser();
      const { data, error } = await supabase.from("card_invoice_payments").select("*").eq("user_id", user.id);
      if (error) {
        // Banco ainda sem a tabela de cartões: não há pagamento nenhum.
        if (isMissingTableError(error)) return [];
        console.error("Erro ao buscar pagamentos de fatura:", error);
        throw error;
      }
      return (data as InvoicePaymentRow[]).map(mapInvoicePayment);
    },

    updateTransaction: async (transaction) => {
      const user = await requireUser();

      const { id, ...payload } = transaction;
      const update = (values: typeof payload) => supabase.from("transactions").update(values).eq("id", id).eq("user_id", user.id);
      let { error } = await update(payload);
      if (error && isMissingColumnError(error)) ({ error } = await update(withoutImportMemory(payload)));

      if (error) {
        console.error("Erro ao atualizar transação:", error);
        toast.error("Não foi possível salvar as alterações da transação.");
        throw error;
      }

      setTransactions((prev) => prev.map((item) => item.id === id ? transaction : item));
    },

    deleteTransaction: async (id) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("transactions")
        .delete()
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao excluir transação:", error);
        toast.error("Não foi possível excluir a transação.");
        throw error;
      }

      setTransactions((prev) => prev.filter((item) => item.id !== id));
    },

    setPaymentMethodBulk: async (ids, method) => {
      if (ids.length === 0) return;
      const user = await requireUser();

      // Em lotes: os ids vão na URL do PostgREST (filtro `in`), e uma lista
      // de centenas de UUIDs numa requisição só pode passar do limite de
      // tamanho de URL. 100 por vez fica bem longe disso.
      const BATCH_SIZE = 100;
      const updated = new Set<string>();
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        const { error } = await supabase
          .from("transactions")
          .update({ payment_method: method })
          .in("id", batch)
          .eq("user_id", user.id);

        if (error) {
          console.error("Erro ao definir forma de pagamento em lote:", error);
          toast.error(updated.size > 0
            ? `Só ${updated.size} de ${ids.length} transações foram atualizadas. Tente de novo para as restantes.`
            : "Não foi possível atualizar a forma de pagamento.");
          // Reflete na tela o que de fato foi gravado antes do erro.
          setTransactions((prev) => prev.map((t) => updated.has(t.id) ? { ...t, payment_method: method } : t));
          throw error;
        }
        batch.forEach((id) => updated.add(id));
      }

      setTransactions((prev) => prev.map((t) => updated.has(t.id) ? { ...t, payment_method: method } : t));
    },

    setCardBulk: async (ids, cardId) => {
      if (ids.length === 0) return;
      const user = await requireUser();
      const card = cards.find((c) => c.id === cardId);
      if (!card) throw new Error("Cartão não encontrado");

      // Cada transação vai pra fatura da sua própria data, então o update é
      // agrupado por fatura (um update por fatura, em lotes de ids).
      const idSet = new Set(ids);
      const byInvoice = new Map<string, string[]>();
      for (const t of transactions) {
        if (!idSet.has(t.id)) continue;
        const month = getInvoiceMonthForDate(t.date, card.closingDay, card.dueDay);
        byInvoice.set(month, [...(byInvoice.get(month) ?? []), t.id]);
      }

      const BATCH_SIZE = 100;
      const invoiceOf = new Map<string, string>();
      try {
        for (const [month, monthIds] of byInvoice) {
          for (let i = 0; i < monthIds.length; i += BATCH_SIZE) {
            const batch = monthIds.slice(i, i + BATCH_SIZE);
            const { error } = await supabase
              .from("transactions")
              .update({ payment_method: "credit", card_id: card.id, invoice_month: month })
              .in("id", batch)
              .eq("user_id", user.id);
            if (error) throw error;
            batch.forEach((id) => invoiceOf.set(id, month));
          }
        }
      } catch (error) {
        console.error("Erro ao ligar transações ao cartão:", error);
        toast.error(invoiceOf.size > 0
          ? `Só ${invoiceOf.size} de ${ids.length} transações foram ligadas ao cartão. Tente de novo para as restantes.`
          : "Não foi possível ligar as transações ao cartão.");
        throw error;
      } finally {
        setTransactions((prev) => prev.map((t) => invoiceOf.has(t.id)
          ? { ...t, payment_method: "credit", card_id: card.id, invoice_month: invoiceOf.get(t.id) }
          : t));
      }
    },

    addCard: async (card) => {
      const user = await requireUser();
      const { data, error } = await supabase
        .from("cards")
        .insert({
          user_id: user.id,
          name: card.name,
          color: card.color,
          limit_amount: card.limit,
          closing_day: card.closingDay,
          due_day: card.dueDay,
        })
        .select("*")
        .single();

      if (error) {
        console.error("Erro ao adicionar cartão:", error);
        toast.error("Não foi possível adicionar o cartão.");
        throw error;
      }

      setCards((prev) => [...prev, mapCard(data as CardRow)].sort((a, b) => a.name.localeCompare(b.name)));
    },

    updateCard: async (card) => {
      const user = await requireUser();
      const { error } = await supabase
        .from("cards")
        .update({
          name: card.name,
          color: card.color,
          limit_amount: card.limit,
          closing_day: card.closingDay,
          due_day: card.dueDay,
        })
        .eq("id", card.id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao atualizar cartão:", error);
        toast.error("Não foi possível salvar as alterações do cartão.");
        throw error;
      }

      setCards((prev) => prev.map((c) => c.id === card.id ? card : c));
    },

    deleteCard: async (id) => {
      const user = await requireUser();
      const { error } = await supabase.from("cards").delete().eq("id", id).eq("user_id", user.id);

      if (error) {
        console.error("Erro ao excluir cartão:", error);
        toast.error("Não foi possível excluir o cartão.");
        throw error;
      }

      // Espelha o que o banco faz: on delete set null (card_id) nas compras e
      // recorrências, on delete cascade nos pagamentos de fatura.
      setCards((prev) => prev.filter((c) => c.id !== id));
      setInvoicePayments((prev) => prev.filter((p) => p.cardId !== id));
      setTransactions((prev) => prev.map((t) => t.card_id === id ? { ...t, card_id: null } : t));
      setRecurringTransactions((prev) => prev.map((r) => r.cardId === id ? { ...r, cardId: null } : r));
    },

    addInvoicePayment: async (payment) => {
      const user = await requireUser();
      const { data, error } = await supabase
        .from("card_invoice_payments")
        .insert({
          user_id: user.id,
          card_id: payment.cardId,
          invoice_month: payment.invoiceMonth,
          amount: payment.amount,
          paid_at: payment.paidAt,
          notes: payment.notes || null,
        })
        .select("*")
        .single();

      if (error) {
        console.error("Erro ao registrar pagamento de fatura:", error);
        toast.error("Não foi possível registrar o pagamento da fatura.");
        throw error;
      }

      setInvoicePayments((prev) => [mapInvoicePayment(data as InvoicePaymentRow), ...prev]);
    },

    deleteInvoicePayment: async (id) => {
      const user = await requireUser();
      const { error } = await supabase.from("card_invoice_payments").delete().eq("id", id).eq("user_id", user.id);

      if (error) {
        console.error("Erro ao excluir pagamento de fatura:", error);
        toast.error("Não foi possível excluir o pagamento.");
        throw error;
      }

      setInvoicePayments((prev) => prev.filter((p) => p.id !== id));
    },

    addRecurringTransaction: async (input) => {
      const user = await requireUser();

      const installmentsTotal = input.installmentsTotal ?? null;
      // Parcelado: gera as N ocorrências de uma vez e a série nasce
      // "concluída" (active=false — nada mais pra gerar, nunca). Recorrente
      // indefinida: gera só a 1ª ocorrência agora e fica active=true —
      // catchUpRecurringTransactions (ver loadFinanceData) gera as próximas
      // conforme os meses forem passando.
      const occurrences = installmentsTotal ?? 1;
      const lastDate = addMonths(input.startDate, occurrences - 1);

      const { data: seriesData, error: seriesError } = await supabase
        .from("recurring_transactions")
        .insert({
          user_id: user.id,
          type: input.type,
          amount: input.amount,
          description: input.description,
          category_id: input.categoryId,
          notes: input.notes || null,
          start_date: input.startDate,
          installments_total: installmentsTotal,
          last_generated_date: lastDate,
          active: installmentsTotal === null,
          ...paymentMethodColumn(input.paymentMethod),
          ...(input.cardId ? { card_id: input.cardId } : {}),
        })
        .select("*")
        .single();

      if (seriesError) {
        console.error("Erro ao criar transação recorrente:", seriesError);
        toast.error("Não foi possível criar a recorrência.");
        throw seriesError;
      }

      const series = mapRecurringTransaction(seriesData as RecurringTransactionRow);

      const rows = Array.from({ length: occurrences }, (_, i) => ({
        type: input.type,
        amount: input.amount,
        description: input.description,
        category: input.categoryId,
        date: addMonths(input.startDate, i),
        notes: input.notes || null,
        recurring_id: series.id,
        installment_number: installmentsTotal ? i + 1 : null,
        ...paymentMethodColumn(input.paymentMethod),
        ...cardColumns(cards, input.cardId, addMonths(input.startDate, i)),
        user_id: user.id,
      }));

      const { data: txData, error: txError } = await supabase.from("transactions").insert(rows).select("*");

      if (txError) {
        console.error("Erro ao gerar transações da recorrência:", txError);
        // Desfaz a série: sem isso ela ficava gravada já marcada como
        // "gerada até lastDate" mas sem nenhuma transação — o catch-up nunca
        // mais criava essas ocorrências, e a recorrência sumia em silêncio.
        const { error: rollbackError } = await supabase
          .from("recurring_transactions")
          .delete()
          .eq("id", series.id)
          .eq("user_id", user.id);
        if (rollbackError) {
          console.error("Erro ao desfazer a recorrência incompleta:", rollbackError);
          toast.error("A recorrência foi criada, mas houve um erro ao gerar as transações. Tente recarregar a página.");
        } else {
          toast.error("Não foi possível criar a recorrência. Nada foi salvo, tente de novo.");
        }
        throw txError;
      }

      setRecurringTransactions((prev) => [...prev, series]);
      setTransactions((prev) => [...(txData as Transaction[]), ...prev]);
    },

    // Só impede que a série gere novas ocorrências no futuro — não apaga o
    // que já foi lançado, porque isso já é dinheiro real que entrou/saiu.
    cancelRecurringTransaction: async (id) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("recurring_transactions")
        .update({ active: false })
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao cancelar transação recorrente:", error);
        toast.error("Não foi possível cancelar a recorrência.");
        throw error;
      }

      setRecurringTransactions((prev) => prev.map((r) => r.id === id ? { ...r, active: false } : r));
    },

    // Cada parte vira uma transação real e independente, ligada só pelo
    // split_group_id — não existe "objeto grupo" pra manter sincronizado.
    // Editar ou apagar uma parte depois funciona com updateTransaction/
    // deleteTransaction normais, sem nenhum caso especial: a parte deletada
    // simplesmente deixa de existir, as outras continuam válidas sozinhas.
    addSplitTransaction: async (input) => {
      const user = await requireUser();

      const splitGroupId = crypto.randomUUID();
      const rows = input.parts.map((part) => ({
        type: input.type,
        amount: part.amount,
        // A descrição é sempre a da compra inteira, igual em toda parte —
        // é o que a linha-resumo (agrupada) mostra na lista, e ela precisa
        // ser a mesma nas partes pra continuar fazendo sentido como "1
        // compra". O nome do item em si (o que essa parte específica foi)
        // vai em `notes`, com a observação geral como último fallback —
        // reaproveita a coluna existente em vez de criar mais uma só pra isso.
        description: input.description,
        notes: part.description?.trim() || input.notes || null,
        category: part.categoryId,
        date: input.date,
        split_group_id: splitGroupId,
        split_main_category: input.mainCategoryId || null,
        ...paymentMethodColumn(input.paymentMethod),
        ...cardColumns(cards, input.cardId, input.date, input.invoiceMonth),
        user_id: user.id,
      }));

      const { data, error } = await supabase.from("transactions").insert(rows).select("*");

      if (error) {
        console.error("Erro ao criar transação dividida:", error);
        toast.error("Não foi possível criar a transação dividida.");
        throw error;
      }

      setTransactions((prev) => [...(data as Transaction[]), ...prev]);
    },

    updateSplitGroup: async (groupId, patch) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("transactions")
        .update({ description: patch.description, split_main_category: patch.mainCategoryId })
        .eq("split_group_id", groupId)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao atualizar compra dividida:", error);
        toast.error("Não foi possível salvar as alterações da compra dividida.");
        throw error;
      }

      setTransactions((prev) => prev.map((t) => t.split_group_id === groupId
        ? { ...t, description: patch.description, split_main_category: patch.mainCategoryId }
        : t));
    },

    deleteSplitGroup: async (groupId) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("transactions")
        .delete()
        .eq("split_group_id", groupId)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao excluir compra dividida:", error);
        toast.error("Não foi possível excluir a compra dividida.");
        throw error;
      }

      setTransactions((prev) => prev.filter((t) => t.split_group_id !== groupId));
    },

    addCategory: async (category) => {
      const user = await requireUser();

      const { data, error } = await supabase
        .from("categories")
        .insert({ ...category, user_id: user.id })
        .select("*")
        .single();

      if (error) {
        console.error("Erro ao adicionar categoria:", error);
        toast.error("Não foi possível adicionar a categoria.");
        throw error;
      }

      setCategories((prev) => [...prev, data as Category].sort((a, b) => a.name.localeCompare(b.name)));
    },

    updateCategory: async (category) => {
      const user = await requireUser();

      const { id, ...payload } = category;
      const { error } = await supabase
        .from("categories")
        .update(payload)
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao atualizar categoria:", error);
        toast.error("Não foi possível salvar as alterações da categoria.");
        throw error;
      }

      setCategories((prev) => prev.map((item) => item.id === id ? category : item));
    },

    deleteCategory: async (id) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("categories")
        .delete()
        .eq("id", id)
        .eq("user_id", user.id)
        .eq("type", "custom");

      if (error) {
        console.error("Erro ao excluir categoria:", error);
        toast.error("Não foi possível excluir a categoria.");
        throw error;
      }

      setCategories((prev) => prev.filter((item) => item.id !== id));
      setBudgets((prev) => prev.filter((item) => item.categoryId !== id));
    },

    addGoal: async (goal) => {
      const user = await requireUser();

      const { data, error } = await supabase
        .from("goals")
        .insert({ ...goal, user_id: user.id })
        .select("*")
        .single();

      if (error) {
        console.error("Erro ao adicionar meta:", error);
        toast.error("Não foi possível adicionar a meta.");
        throw error;
      }

      setGoals((prev) => [...prev, mapGoal(data as GoalRow)]);
    },

    updateGoal: async (goal) => {
      const user = await requireUser();

      const { id, ...payload } = goal;
      const { error } = await supabase
        .from("goals")
        .update(payload)
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao atualizar meta:", error);
        toast.error("Não foi possível salvar as alterações da meta.");
        throw error;
      }

      setGoals((prev) => prev.map((item) => item.id === id ? goal : item));
    },

    deleteGoal: async (id) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("goals")
        .delete()
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao excluir meta:", error);
        toast.error("Não foi possível excluir a meta.");
        throw error;
      }

      setGoals((prev) => prev.filter((item) => item.id !== id));
    },

    addInvestment: async (investment) => {
      const user = await requireUser();

      const { currentValue, startDate, ...payload } = investment;
      const { data, error } = await supabase
        .from("investments")
        .insert({
          ...payload,
          current_value: currentValue,
          start_date: startDate,
          user_id: user.id,
        })
        .select("*")
        .single();

      if (error) {
        console.error("Erro ao adicionar investimento:", error);
        toast.error("Não foi possível adicionar o investimento.");
        throw error;
      }

      setInvestments((prev) => [mapInvestment(data as InvestmentRow), ...prev]);
    },

    updateInvestment: async (investment) => {
      const user = await requireUser();

      const { id, currentValue, startDate, ...payload } = investment;
      const { error } = await supabase
        .from("investments")
        .update({
          ...payload,
          current_value: currentValue,
          start_date: startDate,
        })
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao atualizar investimento:", error);
        toast.error("Não foi possível salvar as alterações do investimento.");
        throw error;
      }

      setInvestments((prev) => prev.map((item) => item.id === id ? investment : item));
    },

    deleteInvestment: async (id) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("investments")
        .delete()
        .eq("id", id)
        .eq("user_id", user.id);

      if (error) {
        console.error("Erro ao excluir investimento:", error);
        toast.error("Não foi possível excluir o investimento.");
        throw error;
      }

      setInvestments((prev) => prev.filter((item) => item.id !== id));
    },

    updateBudget: async (budget) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("budgets")
        .upsert({
          user_id: user.id,
          category_id: budget.categoryId,
          limit_amount: budget.limit,
          month: budget.month,
        }, { onConflict: "user_id,category_id,month" });

      if (error) {
        console.error("Erro ao atualizar orçamento:", error);
        toast.error("Não foi possível salvar o limite de orçamento.");
        throw error;
      }

      setBudgets((prev) => {
        const exists = prev.some((item) => item.categoryId === budget.categoryId && item.month === budget.month);
        return exists
          ? prev.map((item) => item.categoryId === budget.categoryId && item.month === budget.month ? budget : item)
          : [...prev, budget];
      });
    },

    // Liga/desliga o acúmulo de sobra de uma categoria. Vive sempre na linha
    // padrão (DEFAULT_BUDGET_MONTH) — precisa incluir `limit_amount` mesmo
    // sem mudar o limite, porque o upsert cria a linha do zero se ela ainda
    // não existir (categoria só com override de mês, sem limite padrão).
    updateBudgetRollover: async (categoryId, enabled, sinceMonth) => {
      const user = await requireUser();
      const currentDefault = budgets.find((b) => b.categoryId === categoryId && b.month === DEFAULT_BUDGET_MONTH);
      const rolloverSince = enabled ? sinceMonth : null;

      const { error } = await supabase
        .from("budgets")
        .upsert({
          user_id: user.id,
          category_id: categoryId,
          limit_amount: currentDefault?.limit ?? 0,
          month: DEFAULT_BUDGET_MONTH,
          rollover_since: rolloverSince,
        }, { onConflict: "user_id,category_id,month" });

      if (error) {
        console.error("Erro ao atualizar acúmulo de orçamento:", error);
        toast.error("Não foi possível atualizar o acúmulo de sobra.");
        throw error;
      }

      setBudgets((prev) => {
        const exists = prev.some((item) => item.categoryId === categoryId && item.month === DEFAULT_BUDGET_MONTH);
        const updated: Budget = { categoryId, limit: currentDefault?.limit ?? 0, month: DEFAULT_BUDGET_MONTH, rolloverSince };
        return exists
          ? prev.map((item) => item.categoryId === categoryId && item.month === DEFAULT_BUDGET_MONTH ? updated : item)
          : [...prev, updated];
      });
    },

    deleteBudget: async (categoryId, month) => {
      const user = await requireUser();

      const { error } = await supabase
        .from("budgets")
        .delete()
        .eq("user_id", user.id)
        .eq("category_id", categoryId)
        .eq("month", month);

      if (error) {
        console.error("Erro ao remover limite de orçamento:", error);
        toast.error("Não foi possível remover o limite de orçamento.");
        throw error;
      }

      setBudgets((prev) => prev.filter((item) => !(item.categoryId === categoryId && item.month === month)));
    },
  }), [
    budgets,
    categories,
    currentMonth,
    setCurrentMonth,
    requireUser,
    goals,
    investments,
    loading,
    transactions,
    recurringTransactions,
    cards,
    invoicePayments,
    ownAccountNames,
  ]);

  return (
    <FinanceContext.Provider value={value}>
      {children}
    </FinanceContext.Provider>
  );
}

export function useFinance() {
  const ctx = useContext(FinanceContext);
  if (!ctx) throw new Error("useFinance must be used within FinanceProvider");
  return ctx;
}

export function formatCurrency(value: number): string {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value);
}

export function getMonthName(month: string): string {
  return toLocalMonthDate(month).toLocaleString("pt-BR", { month: "long", year: "numeric" });
}

export function getShortMonthName(month: string): string {
  return toLocalMonthDate(month).toLocaleString("pt-BR", { month: "short" });
}
