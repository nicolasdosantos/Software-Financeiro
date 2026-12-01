import { describe, expect, it } from "vitest";
import {
  formatInvoiceMonth,
  getCardUsedLimit,
  getCurrentInvoiceMonth,
  getInvoiceMonthForDate,
  getInvoicePeriod,
  getInvoiceStatus,
  getUnpaidClosedInvoices,
  listInvoiceMonths,
  summarizeInvoice,
} from "./cards";
import type { Card, InvoicePayment } from "./cards";
import type { Transaction } from "../app/context/FinanceContext";

// Igual ao Visa Platinum do Bradesco: fecha dia 27, vence dia 10 do mês seguinte.
const bradesco: Card = { id: "card-1", name: "Bradesco", color: "#cc092f", limit: 4050, closingDay: 27, dueDay: 10 };
// Fecha e vence no mesmo mês.
const sameMonth: Card = { id: "card-2", name: "Outro", color: "#000", limit: null, closingDay: 3, dueDay: 10 };

function tx(overrides: Partial<Transaction> & Pick<Transaction, "amount" | "date">): Transaction {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    type: "expense",
    description: "Compra",
    category: "cat-1",
    card_id: bradesco.id,
    ...overrides,
  };
}

function payment(overrides: Partial<InvoicePayment> & Pick<InvoicePayment, "amount" | "invoiceMonth">): InvoicePayment {
  return { id: crypto.randomUUID(), cardId: bradesco.id, paidAt: "2026-12-10", ...overrides };
}

describe("getInvoiceMonthForDate", () => {
  it("compra antes do fechamento entra na fatura que fecha naquele mês (nomeada pelo vencimento)", () => {
    // Fatura de novembro do Bradesco: fechou 27/11, vence 10/12 -> "2026-12"
    expect(getInvoiceMonthForDate("2026-11-04", 27, 10)).toBe("2026-12");
    expect(getInvoiceMonthForDate("2026-11-26", 27, 10)).toBe("2026-12");
  });

  it("compra no dia do fechamento ou depois já vai pra fatura seguinte", () => {
    expect(getInvoiceMonthForDate("2026-11-27", 27, 10)).toBe("2027-01");
    expect(getInvoiceMonthForDate("2026-11-29", 27, 10)).toBe("2027-01");
  });

  it("vira o ano corretamente", () => {
    expect(getInvoiceMonthForDate("2026-12-28", 27, 10)).toBe("2027-02");
  });

  it("quando vence no mesmo mês em que fecha, a fatura tem o nome do mês do fechamento", () => {
    expect(getInvoiceMonthForDate("2026-11-02", 3, 10)).toBe("2026-11");
    expect(getInvoiceMonthForDate("2026-11-03", 3, 10)).toBe("2026-12");
  });

  it("fechamento num dia que não existe no mês usa o último dia do mês", () => {
    // fecha dia 31; em fevereiro/2027 fecha dia 28
    expect(getInvoiceMonthForDate("2027-02-27", 31, 8)).toBe("2027-03");
    expect(getInvoiceMonthForDate("2027-02-28", 31, 8)).toBe("2027-04");
  });
});

describe("getInvoicePeriod", () => {
  it("devolve início, fechamento e vencimento da fatura", () => {
    expect(getInvoicePeriod("2026-12", 27, 10)).toEqual({
      startDate: "2026-10-27",
      closingDate: "2026-11-27",
      dueDate: "2026-12-10",
    });
    expect(getInvoicePeriod("2026-11", 3, 10)).toEqual({
      startDate: "2026-10-03",
      closingDate: "2026-11-03",
      dueDate: "2026-11-10",
    });
  });

  it("é consistente com getInvoiceMonthForDate nas bordas do período", () => {
    const { startDate, closingDate } = getInvoicePeriod("2026-12", 27, 10);
    expect(getInvoiceMonthForDate(startDate, 27, 10)).toBe("2026-12");
    expect(getInvoiceMonthForDate(closingDate, 27, 10)).toBe("2027-01");
  });
});

describe("getInvoiceStatus", () => {
  const period = getInvoicePeriod("2026-12", 27, 10); // 27/10 a 27/11, vence 10/12

  it("futura, aberta, fechada e vencida conforme a data de hoje", () => {
    expect(getInvoiceStatus(100, 0, period, "2026-10-20")).toBe("future");
    expect(getInvoiceStatus(100, 0, period, "2026-11-15")).toBe("open");
    expect(getInvoiceStatus(100, 0, period, "2026-12-01")).toBe("closed");
    expect(getInvoiceStatus(100, 0, period, "2026-12-10")).toBe("closed"); // vence hoje, ainda não venceu
    expect(getInvoiceStatus(100, 0, period, "2026-12-11")).toBe("overdue");
  });

  it("paga quando os pagamentos cobrem o total (mesmo antes de fechar)", () => {
    expect(getInvoiceStatus(100, 100, period, "2026-12-20")).toBe("paid");
    expect(getInvoiceStatus(100, 100, period, "2026-11-15")).toBe("paid");
  });

  it("pagamento parcial não marca como paga", () => {
    expect(getInvoiceStatus(100, 60, period, "2026-12-01")).toBe("closed");
  });

  it("fatura fechada sem nenhum gasto", () => {
    expect(getInvoiceStatus(0, 0, period, "2026-12-01")).toBe("empty");
  });
});

describe("summarizeInvoice", () => {
  const transactions: Transaction[] = [
    tx({ amount: 150.05, date: "2026-11-06" }),
    tx({ amount: 9.99, date: "2026-11-26" }),
    tx({ amount: 20, date: "2026-11-27" }), // já é da fatura seguinte
    tx({ amount: 30, date: "2026-11-10", card_id: "outro-cartao" }), // outro cartão
    tx({ amount: 10, date: "2026-11-15", type: "income" }), // estorno no cartão
    // fatura ajustada à mão: a data diria "2026-12", mas foi movida pra janeiro
    tx({ amount: 5, date: "2026-11-20", invoice_month: "2027-01" }),
  ];
  const payments: InvoicePayment[] = [
    payment({ amount: 100, invoiceMonth: "2026-12", paidAt: "2026-11-28" }),
    payment({ amount: 20, invoiceMonth: "2027-01" }),
  ];

  it("soma compras − estornos da fatura e desconta os pagamentos", () => {
    const inv = summarizeInvoice(bradesco, "2026-12", transactions, payments, "2026-12-01");
    expect(inv.transactions).toHaveLength(3);
    expect(inv.total).toBeCloseTo(150.05 + 9.99 - 10);
    expect(inv.paid).toBe(100);
    expect(inv.remaining).toBeCloseTo(50.04);
    expect(inv.status).toBe("closed");
  });

  it("respeita a fatura gravada na transação", () => {
    const inv = summarizeInvoice(bradesco, "2027-01", transactions, payments, "2026-12-01");
    expect(inv.total).toBe(25);
    expect(inv.status).toBe("open");
  });
});

describe("listInvoiceMonths / getCurrentInvoiceMonth", () => {
  it("lista as faturas com movimento mais a atual, em ordem", () => {
    const transactions = [tx({ amount: 10, date: "2026-11-06" })];
    const payments = [payment({ amount: 5, invoiceMonth: "2026-10" })];
    expect(getCurrentInvoiceMonth("2026-12-01", 27, 10)).toBe("2027-01");
    expect(listInvoiceMonths(bradesco, transactions, payments, "2026-12-01")).toEqual(["2026-10", "2026-12", "2027-01"]);
  });
});

describe("getCardUsedLimit", () => {
  it("é tudo o que foi comprado no cartão menos o que já foi pago", () => {
    const transactions = [tx({ amount: 300, date: "2026-11-06" }), tx({ amount: 200, date: "2026-12-06" })];
    const payments = [payment({ amount: 300, invoiceMonth: "2026-12" })];
    expect(getCardUsedLimit(bradesco, transactions, payments)).toBe(200);
    expect(getCardUsedLimit(sameMonth, transactions, payments)).toBe(0);
  });
});

describe("getUnpaidClosedInvoices", () => {
  it("só traz faturas fechadas/vencidas com saldo a pagar", () => {
    const transactions = [
      tx({ amount: 100, date: "2026-10-06" }), // fatura 2026-11 (vence 10/11) -> paga
      tx({ amount: 200, date: "2026-11-06" }), // fatura 2026-12 -> fechada, não paga
      tx({ amount: 50, date: "2026-11-28" }), // fatura 2027-01 -> aberta
    ];
    const payments = [payment({ amount: 100, invoiceMonth: "2026-11" })];
    const unpaid = getUnpaidClosedInvoices(bradesco, transactions, payments, "2026-12-01");
    expect(unpaid.map((i) => i.invoiceMonth)).toEqual(["2026-12"]);
    expect(unpaid[0].remaining).toBe(200);
  });
});

describe("formatInvoiceMonth", () => {
  it("formata como mês abreviado/ano", () => {
    expect(formatInvoiceMonth("2026-12")).toBe("dez/2026");
  });
});
