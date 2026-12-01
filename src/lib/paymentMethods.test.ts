import { describe, expect, it } from "vitest";
import {
  getPaymentMethodInfo,
  isPaymentMethod,
  PAYMENT_METHODS,
  sumByPaymentMethod,
  UNSPECIFIED_PAYMENT_METHOD,
} from "./paymentMethods";
import type { Transaction } from "../app/context/FinanceContext";

function tx(overrides: Partial<Transaction> & Pick<Transaction, "type" | "amount" | "date">): Transaction {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    description: overrides.description ?? "Transação de teste",
    category: overrides.category ?? "cat-1",
    ...overrides,
  };
}

describe("sumByPaymentMethod", () => {
  it("soma despesas por forma de pagamento num mês, ignorando outros meses e receitas", () => {
    const transactions: Transaction[] = [
      tx({ type: "expense", amount: 100, date: "2026-03-01", payment_method: "pix" }),
      tx({ type: "expense", amount: 50.5, date: "2026-03-15", payment_method: "pix" }),
      tx({ type: "expense", amount: 300, date: "2026-03-20", payment_method: "credit" }),
      tx({ type: "expense", amount: 20, date: "2026-03-21", payment_method: "cash" }),
      tx({ type: "expense", amount: 999, date: "2026-04-01", payment_method: "pix" }), // outro mês
      tx({ type: "income", amount: 5000, date: "2026-03-05", payment_method: "transfer" }), // receita
    ];

    expect(sumByPaymentMethod(transactions, "2026-03")).toEqual({ pix: 150.5, credit: 300, cash: 20 });
  });

  it("agrupa transações sem forma de pagamento (null, ausente ou inválida) em 'não informado'", () => {
    const transactions: Transaction[] = [
      tx({ type: "expense", amount: 10, date: "2026-03-01" }),
      tx({ type: "expense", amount: 20, date: "2026-03-02", payment_method: null }),
      // valor fora da lista (ex: dado corrompido) não vira uma chave nova
      tx({ type: "expense", amount: 30, date: "2026-03-03", payment_method: "cheque" as never }),
      tx({ type: "expense", amount: 40, date: "2026-03-04", payment_method: "debit" }),
    ];

    expect(sumByPaymentMethod(transactions, "2026-03")).toEqual({ [UNSPECIFIED_PAYMENT_METHOD]: 60, debit: 40 });
  });

  it("soma receitas quando type = income", () => {
    const transactions: Transaction[] = [
      tx({ type: "income", amount: 5000, date: "2026-03-05", payment_method: "transfer" }),
      tx({ type: "income", amount: 200, date: "2026-03-10", payment_method: "pix" }),
      tx({ type: "expense", amount: 80, date: "2026-03-10", payment_method: "pix" }),
    ];

    expect(sumByPaymentMethod(transactions, "2026-03", "income")).toEqual({ transfer: 5000, pix: 200 });
  });

  it("sem mês, soma o histórico inteiro", () => {
    const transactions: Transaction[] = [
      tx({ type: "expense", amount: 100, date: "2025-12-01", payment_method: "boleto" }),
      tx({ type: "expense", amount: 100, date: "2026-01-01", payment_method: "boleto" }),
    ];

    expect(sumByPaymentMethod(transactions)).toEqual({ boleto: 200 });
  });

  it("retorna objeto vazio sem transações no período", () => {
    expect(sumByPaymentMethod([], "2026-03")).toEqual({});
  });
});

describe("isPaymentMethod", () => {
  it("aceita só os ids da lista", () => {
    for (const method of PAYMENT_METHODS) {
      expect(isPaymentMethod(method.id)).toBe(true);
    }
    expect(isPaymentMethod("cheque")).toBe(false);
    expect(isPaymentMethod("")).toBe(false);
    expect(isPaymentMethod(null)).toBe(false);
    expect(isPaymentMethod(undefined)).toBe(false);
    expect(isPaymentMethod(1)).toBe(false);
  });

  it("os ids batem com a check constraint do banco", () => {
    // Se esta lista mudar, a constraint transactions_payment_method_check em
    // supabase/schema.sql precisa de uma migração junto.
    expect(PAYMENT_METHODS.map((m) => m.id)).toEqual(["pix", "credit", "debit", "cash", "boleto", "transfer"]);
  });
});

describe("getPaymentMethodInfo", () => {
  it("retorna os dados de exibição da forma", () => {
    expect(getPaymentMethodInfo("pix")).toMatchObject({ id: "pix", label: "Pix" });
  });

  it("cai em 'Não informado' para null, undefined ou valor desconhecido", () => {
    expect(getPaymentMethodInfo(null).id).toBe(UNSPECIFIED_PAYMENT_METHOD);
    expect(getPaymentMethodInfo(undefined).id).toBe(UNSPECIFIED_PAYMENT_METHOD);
    expect(getPaymentMethodInfo("cheque").label).toBe("Não informado");
  });
});
