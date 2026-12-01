import { describe, expect, it } from "vitest";
import type { Category, Transaction } from "../app/context/FinanceContext";
import { isOwnTransfer } from "./importParsers";
import type { ParsedTransaction } from "./importParsers";
import { buildImportRows, findDuplicates, importFingerprints, merchantKey, planImport } from "./importSuggestions";

// Dados inventados.
const CATEGORIES: Category[] = [{ id: "c1", name: "Outros", icon: "", color: "", type: "default" }];
const ctx = (ownAccountNames: string[] = []) => ({
  categories: CATEGORIES, memory: new Map(), existing: [] as Transaction[], transactions: [] as Transaction[],
  cards: [], invoicePayments: [], today: "2026-12-31", ownAccountNames,
});
const plan = (rows: ReturnType<typeof buildImportRows>, ownAccountNames: string[] = []) =>
  planImport(rows, { categories: CATEGORIES, transactions: [], creditCard: null, invoiceMonthFor: () => "2026-12", ownAccountNames });
const line = (description: string, rawText: string, type: "income" | "expense" = "expense", amount = 100): ParsedTransaction =>
  ({ date: "2026-11-05", amount, type, description, rawText });

describe("isOwnTransfer", () => {
  it.each(["Transferência entre contas", "TED MESMA TITULARIDADE", "Aplicação Poupança", "BB Rende Fácil", "Resgate CDB", "Transf. própria"])("reconhece %s", (text) => {
    expect(isOwnTransfer(text)).toBe(true);
  });
  it.each(["Pix - Enviado 05/11 FULANO", "Compra com Cartão", "Pix - Recebido VIAJA FLUX"])("não confunde %s", (text) => {
    expect(isOwnTransfer(text)).toBe(false);
  });
});

describe("transferência na importação", () => {
  it("vem como transferência pelo texto do banco", () => {
    const [row] = buildImportRows([line("Rende Facil", "Aplicação BB Rende Fácil")], ctx());
    expect(row).toMatchObject({ kind: "transfer", transferSource: "text" });
  });

  it("vem como transferência por nome já marcado como conta própria", () => {
    const rows = buildImportRows([
      line("Nicolas Teste da Silva", "Pix - Enviado 05/11 NICOLAS TESTE DA SILVA"),
      line("Nicolas Teste da Silva", "Pix - Recebido 06/11 NICOLAS TESTE DA SILVA", "income"),
      line("Fulano", "Pix - Enviado 05/11 FULANO"),
    ], ctx([merchantKey("Nicolas Teste da Silva")]));
    expect(rows.map((r) => [r.kind, r.transferSource])).toEqual([["transfer", "name"], ["transfer", "name"], ["transaction", null]]);
  });

  it("estorno e pagamento de fatura têm prioridade sobre o texto de transferência", () => {
    const [refund] = buildImportRows([line("Loja", "Estorno de Compra resgate", "income")], ctx());
    expect(refund.kind).not.toBe("transfer");
  });

  it("nada vira transação; as linhas ficam tratadas e o nome é aprendido", () => {
    const rows = buildImportRows([
      line("Nicolas Teste da Silva", "Pix - Enviado 05/11 NICOLAS TESTE DA SILVA"),
      line("Rende Facil", "Aplicação BB Rende Fácil"),
    ], ctx()).map((r) => ({ ...r, kind: "transfer" as const }));
    const p = plan(rows);
    if ("error" in p) throw new Error(p.error);
    expect(p.inserts).toEqual([]);
    expect(p.transferRefs).toEqual(rows.map((r) => r.fingerprint));
    // Só o Pix ensina um nome — "Rende Facil" já é reconhecido pelo texto.
    expect(p.newOwnAccountNames).toEqual([merchantKey("Nicolas Teste da Silva")]);
  });

  it("não reaprende nome já conhecido", () => {
    const key = merchantKey("Nicolas Teste da Silva");
    const rows = buildImportRows([line("Nicolas Teste da Silva", "Pix - Enviado NICOLAS TESTE DA SILVA")], ctx([key]));
    const p = plan(rows, [key]);
    if ("error" in p) throw new Error(p.error);
    expect(p.newOwnAccountNames).toEqual([]);
  });

  it("transferência desmarcada não é gravada nem aprendida", () => {
    const rows = buildImportRows([line("Fulano", "Pix - Enviado FULANO")], ctx()).map((r) => ({ ...r, kind: "transfer" as const, include: false }));
    const p = plan(rows);
    if ("error" in p) throw new Error(p.error);
    expect([p.transferRefs, p.newOwnAccountNames]).toEqual([[], []]);
  });

  it("reimportar: transferência já tratada vem como duplicata", () => {
    const parsed = [line("Rende Facil", "Aplicação BB Rende Fácil")];
    const handled = new Set(importFingerprints(parsed));
    expect(findDuplicates(parsed, [], undefined, handled)).toEqual([true]);
    const [row] = buildImportRows(parsed, { ...ctx(), handledRefs: handled });
    expect(row).toMatchObject({ kind: "transfer", include: false });
  });
});
