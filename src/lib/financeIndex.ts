import type { Transaction } from "../app/context/FinanceContext";

/**
 * Índice das transações, montado numa passada só (O(n)) e reaproveitado por
 * todas as consultas enquanto a lista não mudar.
 *
 * Por que existe: as telas perguntam coisas como "quanto saiu em Alimentação
 * em março" dezenas de vezes por render (por mês, por categoria, por
 * cartão...), e cada pergunta varria a lista INTEIRA. Com dezenas de
 * milhares de transações isso trava a tela. Com o índice, cada pergunta é
 * uma consulta direta num Map.
 *
 * O cache é por IDENTIDADE do array (WeakMap): o estado do React troca o
 * array a cada inclusão/edição/exclusão, então o índice se refaz sozinho
 * exatamente quando precisa — e arrays velhos são liberados pelo coletor.
 * Nunca mute o array de transações no lugar (push/sort/splice): o índice
 * ficaria desatualizado. O código do app já trata o estado como imutável.
 */
export interface TransactionIndex {
  /** Receita/despesa por mês ("YYYY-MM"), somadas na ordem do array. */
  totalsByMonth: Map<string, { income: number; expense: number }>;
  /** Despesa por categoria em cada mês. */
  expenseByMonthCategory: Map<string, Map<string, number>>;
  /** Despesa por categoria no histórico inteiro. */
  expenseByCategory: Map<string, number>;
  /** Meses com transação, em ordem crescente. */
  months: string[];
  /** Transações de cada mês, na ordem do array. */
  byMonth: Map<string, Transaction[]>;
  /** Transações por dia ("YYYY-MM-DD"). */
  byDay: Map<string, Transaction[]>;
  /** Partes de cada compra dividida (split_group_id). */
  bySplitGroup: Map<string, Transaction[]>;
  /** Compras de cada cartão (card_id). */
  byCard: Map<string, Transaction[]>;
  /** Quantas transações por categoria. */
  countByCategory: Map<string, number>;
}

const cache = new WeakMap<readonly Transaction[], TransactionIndex>();

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function buildIndex(transactions: readonly Transaction[]): TransactionIndex {
  const totalsByMonth = new Map<string, { income: number; expense: number }>();
  const expenseByMonthCategory = new Map<string, Map<string, number>>();
  const expenseByCategory = new Map<string, number>();
  const byMonth = new Map<string, Transaction[]>();
  const byDay = new Map<string, Transaction[]>();
  const bySplitGroup = new Map<string, Transaction[]>();
  const byCard = new Map<string, Transaction[]>();
  const countByCategory = new Map<string, number>();

  for (const t of transactions) {
    countByCategory.set(t.category, (countByCategory.get(t.category) ?? 0) + 1);
    if (t.split_group_id) push(bySplitGroup, t.split_group_id, t);
    if (t.card_id) push(byCard, t.card_id, t);
    if (!t.date) continue;
    push(byDay, t.date.slice(0, 10), t);

    const month = t.date.slice(0, 7);
    push(byMonth, month, t);
    let totals = totalsByMonth.get(month);
    if (!totals) {
      totals = { income: 0, expense: 0 };
      totalsByMonth.set(month, totals);
    }
    if (t.type === "income") {
      totals.income += t.amount;
    } else if (t.type === "expense") {
      totals.expense += t.amount;
      let byCategory = expenseByMonthCategory.get(month);
      if (!byCategory) {
        byCategory = new Map();
        expenseByMonthCategory.set(month, byCategory);
      }
      byCategory.set(t.category, (byCategory.get(t.category) ?? 0) + t.amount);
      expenseByCategory.set(t.category, (expenseByCategory.get(t.category) ?? 0) + t.amount);
    }
  }

  return {
    totalsByMonth,
    expenseByMonthCategory,
    expenseByCategory,
    months: [...totalsByMonth.keys()].sort(),
    byMonth,
    byDay,
    bySplitGroup,
    byCard,
    countByCategory,
  };
}

/** Índice da lista (montado na primeira consulta, reaproveitado depois). */
export function getTransactionIndex(transactions: readonly Transaction[]): TransactionIndex {
  let index = cache.get(transactions);
  if (!index) {
    index = buildIndex(transactions);
    cache.set(transactions, index);
  }
  return index;
}

/** As consultas rápidas só valem pra um mês completo ("YYYY-MM"); qualquer
 * outro formato (ex: só o ano) cai no caminho antigo, que trata prefixo. */
export function isMonthKey(value: string): boolean {
  return /^\d{4}-\d{2}$/.test(value);
}

const EMPTY: readonly Transaction[] = Object.freeze([]);

export function transactionsOnDay(transactions: readonly Transaction[], day: string): readonly Transaction[] {
  return getTransactionIndex(transactions).byDay.get(day) ?? EMPTY;
}

export function splitGroupParts(transactions: readonly Transaction[], groupId: string): readonly Transaction[] {
  return getTransactionIndex(transactions).bySplitGroup.get(groupId) ?? EMPTY;
}

export function cardTransactions(transactions: readonly Transaction[], cardId: string): readonly Transaction[] {
  return getTransactionIndex(transactions).byCard.get(cardId) ?? EMPTY;
}

export function transactionsInMonth(transactions: readonly Transaction[], month: string): readonly Transaction[] {
  return getTransactionIndex(transactions).byMonth.get(month) ?? EMPTY;
}

const sortedCache = new WeakMap<readonly Transaction[], readonly Transaction[]>();

/** Mais recentes primeiro (data desc; empate mantém a ordem do array). Em
 * cache como o índice — a tela que só quer as N últimas não reordena a
 * lista inteira a cada render. */
export function transactionsByDateDesc(transactions: readonly Transaction[]): readonly Transaction[] {
  let sorted = sortedCache.get(transactions);
  if (!sorted) {
    sorted = [...transactions].sort((a, b) => b.date.localeCompare(a.date));
    sortedCache.set(transactions, sorted);
  }
  return sorted;
}
