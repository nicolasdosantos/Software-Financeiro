import { describe, expect, it } from "vitest";
import { localDateInput, quickAddType, rankCategoriesByUse } from "./quickAdd";
import type { Category, Transaction } from "../app/context/FinanceContext";

const cat = (id: string, name: string): Category => ({ id, name, icon: "•", color: "#000", type: "default" });
const categories = [cat("a", "Alimentação"), cat("t", "Transporte"), cat("l", "Lazer"), cat("s", "Salário")];

function tx(category: string, date: string, type: "income" | "expense" = "expense"): Transaction {
  return { id: crypto.randomUUID(), type, amount: 10, description: "x", category, date };
}

const today = new Date(2026, 11, 1, 12); // 01/12/2026

describe("quickAddType", () => {
  it("lê o tipo do atalho, com despesa como padrão", () => {
    expect(quickAddType("receita")).toBe("income");
    expect(quickAddType("despesa")).toBe("expense");
    expect(quickAddType(null)).toBe("expense");
    expect(quickAddType("qualquer")).toBe("expense");
  });
});

describe("rankCategoriesByUse", () => {
  it("põe primeiro as categorias mais usadas naquele tipo", () => {
    const transactions = [
      tx("t", "2026-11-20"), tx("t", "2026-11-21"), tx("t", "2026-11-22"),
      tx("a", "2026-11-23"), tx("a", "2026-11-24"),
      tx("s", "2026-11-05", "income"), tx("s", "2026-11-30", "income"), tx("s", "2026-10-05", "income"),
    ];
    expect(rankCategoriesByUse(categories, transactions, "expense", today).map((c) => c.id)).toEqual(["t", "a", "l", "s"]);
    expect(rankCategoriesByUse(categories, transactions, "income", today).map((c) => c.id)).toEqual(["s", "a", "l", "t"]);
  });

  it("ignora o que é mais antigo que a janela de uso", () => {
    const transactions = [tx("l", "2026-01-10"), tx("l", "2026-01-11"), tx("t", "2026-11-28")];
    expect(rankCategoriesByUse(categories, transactions, "expense", today).at(0)?.id).toBe("t");
  });

  it("sem uso nenhum, devolve em ordem alfabética e não altera a lista original", () => {
    const original = [...categories];
    expect(rankCategoriesByUse(categories, [], "expense", today).map((c) => c.name))
      .toEqual(["Alimentação", "Lazer", "Salário", "Transporte"]);
    expect(categories).toEqual(original);
  });
});

describe("localDateInput", () => {
  it("devolve hoje e ontem em YYYY-MM-DD, virando o mês", () => {
    expect(localDateInput(0, today)).toBe("2026-12-01");
    expect(localDateInput(1, today)).toBe("2026-11-30");
  });
});
