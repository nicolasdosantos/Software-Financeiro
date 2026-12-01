import { describe, expect, it } from "vitest";
import type { Transaction } from "../app/context/FinanceContext";
import {
  getAccumulatedBalance, getCategorySpend, getDistinctMonths, getMonthTotals, sumExpensesByCategory,
} from "../app/context/FinanceContext";
import {
  cardTransactions, getTransactionIndex, splitGroupParts, transactionsByDateDesc, transactionsInMonth, transactionsOnDay,
} from "./financeIndex";

// Implementações ORIGINAIS (antes do índice), copiadas como referência: o
// índice tem que dar exatamente os mesmos números.
const reference = {
  monthTotals(transactions: Transaction[], month: string) {
    const m = transactions.filter((t) => t.date.startsWith(month));
    const income = m.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
    const expense = m.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);
    return { income, expense, balance: income - expense };
  },
  byCategory(transactions: Transaction[], month?: string) {
    const totals: Record<string, number> = {};
    for (const t of transactions) {
      if (t.type !== "expense") continue;
      if (month && !t.date.startsWith(month)) continue;
      totals[t.category] = (totals[t.category] || 0) + t.amount;
    }
    return totals;
  },
  accumulated(transactions: Transaction[], upto: string) {
    const r = transactions.filter((t) => t.date.slice(0, 7) <= upto);
    return r.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0)
      - r.filter((t) => t.type === "expense").reduce((s, t) => s + t.amount, 0);
  },
  months(transactions: Transaction[], extra: string[] = []) {
    return [...new Set([...extra, ...transactions.map((t) => t.date.slice(0, 7))])].sort();
  },
};

/** Gerador determinístico (mesmos dados a cada execução). */
function seeded(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 2 ** 32;
    return seed / 2 ** 32;
  };
}

function randomTransactions(n: number, seed = 42): Transaction[] {
  const rand = seeded(seed);
  return Array.from({ length: n }, (_, i) => {
    const year = 2023 + Math.floor(rand() * 4);
    const month = String(1 + Math.floor(rand() * 12)).padStart(2, "0");
    const day = String(1 + Math.floor(rand() * 28)).padStart(2, "0");
    return {
      id: `t${i}`,
      type: rand() < 0.25 ? "income" : "expense",
      amount: Math.round(rand() * 50000) / 100,
      description: `desc ${i % 37}`,
      category: `cat-${1 + Math.floor(rand() * 12)}`,
      date: `${year}-${month}-${day}`,
      split_group_id: rand() < 0.05 ? `g${i % 20}` : null,
      card_id: rand() < 0.3 ? `card-${i % 3}` : null,
    };
  });
}

const txs = randomTransactions(5000);
const months = reference.months(txs);
const categories = Array.from({ length: 13 }, (_, i) => `cat-${i}`);

describe("índice x implementação original (5000 transações aleatórias)", () => {
  it("totais por mês idênticos", () => {
    for (const month of [...months, "2030-01"]) {
      expect(getMonthTotals(txs, month)).toEqual(reference.monthTotals(txs, month));
    }
  });

  it("gasto por categoria idêntico, por mês e no histórico", () => {
    for (const month of [...months, undefined]) {
      expect(sumExpensesByCategory(txs, month)).toEqual(reference.byCategory(txs, month));
      for (const category of categories) {
        expect(getCategorySpend(txs, category, month)).toBe(reference.byCategory(txs, month)[category] || 0);
      }
    }
  });

  it("saldo acumulado igual (diferença só de arredondamento de ponto flutuante)", () => {
    for (const month of ["2022-12", ...months, "2030-01"]) {
      expect(getAccumulatedBalance(txs, month)).toBeCloseTo(reference.accumulated(txs, month), 6);
    }
  });

  it("meses distintos idênticos, com e sem meses extras", () => {
    expect(getDistinctMonths(txs)).toEqual(reference.months(txs));
    expect(getDistinctMonths(txs, ["2031-05", months[0]])).toEqual(reference.months(txs, ["2031-05", months[0]]));
  });

  it("prefixo que não é mês completo (ex: o ano) continua funcionando", () => {
    expect(getMonthTotals(txs, "2024")).toEqual(reference.monthTotals(txs, "2024"));
    expect(sumExpensesByCategory(txs, "2024")).toEqual(reference.byCategory(txs, "2024"));
  });

  it("agrupamentos por dia, compra dividida e cartão", () => {
    const day = txs[10].date;
    expect(transactionsOnDay(txs, day)).toEqual(txs.filter((t) => t.date === day));
    expect(splitGroupParts(txs, "g3")).toEqual(txs.filter((t) => t.split_group_id === "g3"));
    expect(cardTransactions(txs, "card-1")).toEqual(txs.filter((t) => t.card_id === "card-1"));
    expect(transactionsOnDay(txs, "1999-01-01")).toEqual([]);
  });

  it("transações do mês e lista por data (mais recente primeiro)", () => {
    expect(transactionsInMonth(txs, months[3])).toEqual(txs.filter((t) => t.date.startsWith(months[3])));
    const sorted = transactionsByDateDesc(txs);
    expect(sorted).toHaveLength(txs.length);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i - 1].date >= sorted[i].date).toBe(true);
    expect(transactionsByDateDesc(txs)).toBe(sorted); // em cache
    expect(txs[0].id).toBe("t0"); // não reordenou a lista original
  });
});

describe("cache do índice", () => {
  it("reaproveita para o mesmo array e refaz para um array novo", () => {
    const a = randomTransactions(10);
    expect(getTransactionIndex(a)).toBe(getTransactionIndex(a));
    const b = [...a, { ...a[0], id: "nova", amount: 999 }];
    expect(getTransactionIndex(b)).not.toBe(getTransactionIndex(a));
    expect(getMonthTotals(b, a[0].date.slice(0, 7))).toEqual(reference.monthTotals(b, a[0].date.slice(0, 7)));
  });

  it("devolve cópia: alterar o resultado não estraga o índice", () => {
    const a = randomTransactions(50);
    const month = a[0].date.slice(0, 7);
    const first = sumExpensesByCategory(a, month);
    for (const key of Object.keys(first)) first[key] = -1;
    expect(sumExpensesByCategory(a, month)).toEqual(reference.byCategory(a, month));
  });
});
