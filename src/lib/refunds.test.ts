import { describe, expect, it } from "vitest";
import type { Category, Transaction } from "../app/context/FinanceContext";
import { isRefund } from "./importParsers";
import type { ParsedTransaction } from "./importParsers";
import { buildImportRows, findDuplicates, importFingerprints, planImport } from "./importSuggestions";
import type { ImportRow } from "./importSuggestions";
import { applyRefund } from "./refunds";

// Dados inventados.
const CATEGORIES: Category[] = [
  { id: "c1", name: "Compras", icon: "", color: "", type: "default" },
  { id: "c2", name: "Outros", icon: "", color: "", type: "default" },
];
const tx = (p: Partial<Transaction>): Transaction => ({ id: "t", type: "expense", amount: 100, description: "Loja X", category: "c1", date: "2026-11-01", ...p });
const ctx = (transactions: Transaction[] = []) => ({
  categories: CATEGORIES, memory: new Map(), existing: [] as Transaction[], transactions,
  cards: [], invoicePayments: [], today: "2026-12-31",
});
const plan = (rows: ImportRow[], transactions: Transaction[] = []) =>
  planImport(rows, { categories: CATEGORIES, transactions, creditCard: null, invoiceMonthFor: () => "2026-12" });
const purchase = (amount: number, date = "2026-11-02"): ParsedTransaction =>
  ({ date, amount, type: "expense", description: "Loja X", rawText: "Compra com Cartão 02/11 10:00 LOJA X" });
const refund = (amount: number, date = "2026-11-10", name = "Loja X"): ParsedTransaction =>
  ({ date, amount, type: "income", description: name, rawText: `Estorno de Compra 10/11 ${name.toUpperCase()}` });

describe("isRefund", () => {
  it.each(["Estorno de Compra", "ESTORNO PIX", "Devolução", "Cancelamento de compra", "Compra cancelada"])("reconhece %s", (text) => {
    expect(isRefund(text)).toBe(true);
  });
  it.each(["Pix - Recebido", "Compra com Cartão", "Salário"])("não confunde %s", (text) => {
    expect(isRefund(text)).toBe(false);
  });
});

describe("estorno na importação", () => {
  it("acha sozinho a compra do mesmo estabelecimento no extrato", () => {
    const rows = buildImportRows([purchase(100), refund(30)], ctx());
    expect(rows[1]).toMatchObject({ kind: "refund", looksLikeRefund: true, reimbursementTarget: { kind: "row", rowId: "0" } });
  });

  it("acha a compra já gravada (mês passado), preferindo o valor exato", () => {
    const saved = [tx({ id: "a", amount: 300, date: "2026-10-20", bank_description: "Loja X" }), tx({ id: "b", amount: 100, date: "2026-10-01", bank_description: "Loja X" })];
    const [row] = buildImportRows([refund(100)], ctx(saved));
    expect(row.reimbursementTarget).toEqual({ kind: "transaction", transactionId: "b" });
  });

  it("sem compra do mesmo lugar, fica como receita e marcado como estorno", () => {
    const [row] = buildImportRows([refund(30, "2026-11-10", "Outra Loja")], ctx([tx({ amount: 100 })]));
    expect(row).toMatchObject({ kind: "transaction", looksLikeRefund: true, reimbursementTarget: null });
  });

  it("estorno parcial abate a compra do extrato e anota", () => {
    const rows = buildImportRows([purchase(100), refund(30)], ctx());
    const p = plan(rows);
    if ("error" in p) throw new Error(p.error);
    expect(p.inserts).toHaveLength(1);
    expect(p.inserts[0].transaction).toMatchObject({ amount: 70, notes: expect.stringMatching(/^Estorno de R\$\s30,00$/), import_refs: [rows[0].fingerprint, rows[1].fingerprint] });
    expect(p.handledRefs).toEqual([]);
  });

  it("estorno total da compra do extrato: nada é gravado e as duas linhas ficam tratadas", () => {
    const rows = buildImportRows([purchase(100), refund(100)], ctx());
    const p = plan(rows);
    if ("error" in p) throw new Error(p.error);
    expect(p.inserts).toEqual([]);
    expect(p.handledRefs.sort()).toEqual([rows[0].fingerprint, rows[1].fingerprint].sort());
    expect(p.reimbursementRowIds.sort()).toEqual(["0", "1"]);
  });

  it("estorno total de compra gravada: exclui e guarda as linhas dela", () => {
    const saved = tx({ id: "b", amount: 100, bank_description: "Loja X", import_refs: ["ref-compra"] });
    const rows = buildImportRows([refund(100)], ctx([saved]));
    const p = plan(rows, [saved]);
    if ("error" in p) throw new Error(p.error);
    expect(p.deletes.map((d) => d.transaction.id)).toEqual(["b"]);
    expect(p.handledRefs).toEqual(["ref-compra", rows[0].fingerprint]);
    expect(p.updates).toEqual([]);
  });

  it("recusa estorno maior que a compra", () => {
    const rows = buildImportRows([purchase(100), refund(30)], ctx()).map((r) => (r.id === "1" ? { ...r, amount: 150 } : r));
    expect(plan(rows)).toEqual({ error: expect.stringContaining("passa do valor") });
  });

  it("reimportar depois de um estorno total: as linhas tratadas vêm como duplicata", () => {
    const parsed = [purchase(100), refund(100)];
    const handled = new Set(importFingerprints(parsed));
    expect(findDuplicates(parsed, [], undefined, handled)).toEqual([true, true]);
    const rows = buildImportRows(parsed, { ...ctx(), handledRefs: handled });
    expect(rows.every((r) => !r.include)).toBe(true);
  });
});

describe("estorno manual (applyRefund)", () => {
  it("parcial abate e anota, mantendo as observações", () => {
    const result = applyRefund(tx({ notes: "presente" }), 30.5, "2026-11-10");
    expect(result).toMatchObject({ action: "update", transaction: { amount: 69.5, notes: expect.stringMatching(/^presente\nEstorno de R\$\s30,50 em 10\/11\/2026$/) } });
  });

  it("total remove e devolve as linhas de extrato da compra", () => {
    expect(applyRefund(tx({ import_refs: ["r1"] }), 100, "2026-11-10")).toEqual({ action: "delete", handledRefs: ["r1"] });
  });

  it("sem erro de centavos (0,1 + 0,2)", () => {
    expect(applyRefund(tx({ amount: 0.3 }), 0.1 + 0.2, "2026-11-10")).toMatchObject({ action: "delete" });
  });

  it.each([
    [tx({ type: "income" }), 10, "despesa"],
    [tx({ split_group_id: "g" }), 10, "dividida"],
    [tx({}), 0, "Informe"],
    [tx({}), 101, "passa do valor"],
    [tx({}), Number.NaN, "Informe"],
  ])("recusa caso inválido", (transaction, amount, message) => {
    expect(applyRefund(transaction, amount, "2026-11-10")).toEqual({ error: expect.stringContaining(message) });
  });
});
