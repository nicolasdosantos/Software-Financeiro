import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { Category, Transaction } from "../app/context/FinanceContext";
import type { Card, InvoicePayment } from "./cards";
import { isCardInvoicePayment, parseFlexibleDate } from "./importParsers";
import type { ParsedTransaction } from "./importParsers";
import {
  buildImportMemory, buildImportRows, findDuplicates, findNewDuplicates, importFingerprints, isDuplicatePayment,
  isRowDuplicate, merchantKey, planImport, reimbursementOptions, reimbursementTargetKey, rememberedName,
  suggestCategory, suggestInvoiceTarget,
} from "./importSuggestions";
import type { ImportRow } from "./importSuggestions";
import { cleanMerchantName, detectStatementProfile, reconciliationGap } from "./statementProfiles";
import { readXlsxRows } from "./xlsxReader";

// Todos os dados abaixo são inventados — nenhum extrato real entra nos testes.

function buildXlsx(rows: (string | number)[][]): Uint8Array {
  const shared: string[] = [];
  const sheetRows = rows.map((row, r) => {
    const cells = row.map((value, c) => {
      const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
      if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
      shared.push(value.replace(/&/g, "&amp;").replace(/</g, "&lt;"));
      return `<c r="${ref}" t="s"><v>${shared.length - 1}</v></c>`;
    });
    return `<row r="${r + 1}">${cells.join("")}</row>`;
  });
  return zipSync({
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${sheetRows.join("")}</sheetData></worksheet>`),
    "xl/sharedStrings.xml": strToU8(`<sst>${shared.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`),
  });
}

const BB_HEADERS = ["Data", "Lançamento", "Detalhes", "N° documento", "Valor", "Tipo Lançamento"];
const BB_ROWS: string[][] = [
  ["30/12/2025", "Saldo Anterior", "", "", "500,00", ""],
  ["02/01/2026", "Compra com Cartão", "31/12 21:10 MP*PADARIAEXEMPLO", "1001", "-20,00", "Saída"],
  ["02/01/2026", "Pix - Recebido", "02/01 10:00 12345678901 FULANO DE TAL", "1002", "1.200,00", "Entrada"],
  ["02/01/2026", "Saldo do dia", "", "", "1.680,00", ""],
  ["05/01/2026", "Pix - Enviado", "05/01 08:00 UBER DO BRASIL TECNOLOGIA", "1003", "-30,50", "Saída"],
  ["06/01/2026", "Telefone Pre-Pago", "06/01 09:00 (11)91234-5678 Operadora", "1004", "-15,00", "Saída"],
  ["06/01/2026", "S A L D O", "", "", "1.634,50", ""],
];

const CATEGORIES: Category[] = ["Alimentação", "Transporte", "Moradia", "Lazer", "Compras", "Salário", "Outros"].map(
  (name, i) => ({ id: `cat-${i + 1}`, name, icon: "", color: "", type: "default" }),
);
const categoryId = (name: string) => CATEGORIES.find((c) => c.name === name)!.id;

function tx(partial: Partial<Transaction>): Transaction {
  return { id: "x", type: "expense", amount: 10, description: "", category: "cat-7", date: "2026-01-01", ...partial };
}

describe("readXlsxRows", () => {
  it("lê texto compartilhado, texto com entidades e números", () => {
    const rows = readXlsxRows(buildXlsx([["Data", "Valor"], ["01/02/2026", 12.5], ["A & B <C>", "x"]]));
    expect(rows).toEqual([["Data", "Valor"], ["01/02/2026", "12.5"], ["A & B <C>", "x"]]);
  });

  it("preenche células vazias puladas pela posição da coluna", () => {
    const data = zipSync({
      "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="C1"><v>3</v></c></row></sheetData></worksheet>'),
    });
    expect(readXlsxRows(data)).toEqual([["a", "", "3"]]);
  });

  it("rejeita arquivo que não é xlsx", () => {
    expect(() => readXlsxRows(strToU8("isso não é um zip"))).toThrow();
  });

  it("rejeita zip sem planilha", () => {
    expect(() => readXlsxRows(zipSync({ "outro.txt": strToU8("oi") }))).toThrow(/planilha/);
  });
});

describe("parseFlexibleDate com série do Excel", () => {
  it("converte o número de série de data do Excel", () => {
    expect(parseFlexibleDate("46023")).toBe("2026-01-01");
  });

  it("ignora números fora da faixa de datas plausíveis", () => {
    expect(parseFlexibleDate("99999")).toBeNull();
  });
});

describe("perfil Banco do Brasil", () => {
  const profile = detectStatementProfile(BB_HEADERS)!;
  const { transactions, balances } = profile.parse(BB_ROWS);

  it("é reconhecido pelo cabeçalho, e um cabeçalho qualquer não", () => {
    expect(profile.bankName).toBe("Banco do Brasil");
    expect(detectStatementProfile(["Data", "Descrição", "Valor"])).toBeNull();
  });

  it("ignora linhas de saldo e guarda saldo inicial/final", () => {
    expect(transactions).toHaveLength(4);
    expect(balances).toEqual({ opening: 500, closing: 1634.5 });
    expect(reconciliationGap(transactions, balances!)).toBe(0);
  });

  it("usa a data real da compra, inclusive virando o ano", () => {
    expect(transactions[0]).toMatchObject({ date: "2025-12-31", postedDate: "2026-01-02", amount: 20, type: "expense" });
  });

  it("tira documento, telefone e prefixo de maquininha da descrição", () => {
    expect(transactions.map((t) => t.description)).toEqual([
      "Padariaexemplo", "Fulano de Tal", "Uber do Brasil Tecnologia", "Operadora",
    ]);
  });

  it("tira a forma de pagamento do tipo do lançamento", () => {
    expect(transactions.map((t) => t.paymentMethod)).toEqual(["debit", "pix", "pix", null]);
  });

  it("liga o IOF à compra no exterior pelo número do documento", () => {
    const parsed = profile.parse([
      ["23/11/2026", "Compra com Cartão", "22/11 21:58 DISCORD* NITROMONTHL", "7791", "-24,99", "Saída"],
      ["24/11/2026", "IOF-CompraExterior Cartão", "", "7791", "-0,87", "Saída"],
      ["24/11/2026", "IOF-CompraExterior Cartão", "", "9999", "-0,50", "Saída"],
    ]).transactions;
    expect(parsed.map((t) => t.description)).toEqual(["Discord Nitromonthl", "IOF · Discord Nitromonthl", "IOF-CompraExterior Cartão"]);
  });

  it("deixa claro na descrição que é pagamento de fatura", () => {
    const [row] = profile.parse([["02/01/2026", "Pagto Cartão Crédito", "02/01 10:00 OUROCARD VISA", "9", "-80,00", "Saída"]]).transactions;
    expect(row).toMatchObject({ description: "Pagamento de fatura · Ourocard Visa", paymentMethod: null });
  });

  it("acusa diferença quando falta transação", () => {
    expect(reconciliationGap(transactions.slice(1), balances!)).toBe(-20);
  });
});

describe("cleanMerchantName", () => {
  it("mantém o nome da loja quando o prefixo com * é a própria loja", () => {
    expect(cleanMerchantName("DISCORD* NITROMONTHL")).toBe("Discord Nitromonthl");
  });

  it("tira CNPJ formatado de MEI", () => {
    expect(cleanMerchantName("12.345.678 MARIA")).toBe("Maria");
  });
});

describe("suggestCategory", () => {
  const expense = (description: string): ParsedTransaction => ({ date: "2026-01-01", description, amount: 10, type: "expense" });

  it("prefere o histórico do usuário", () => {
    const history = buildImportMemory([
      tx({ description: "UBER DO BRASIL", category: categoryId("Lazer") }),
      tx({ description: "Uber do Brasil", category: categoryId("Lazer") }),
      tx({ description: "Uber do Brasil", category: categoryId("Compras") }),
    ]);
    expect(suggestCategory(expense("Uber do Brasil"), CATEGORIES, history)).toEqual({ categoryId: categoryId("Lazer"), source: "history" });
  });

  it("cai na palavra-chave quando não há histórico", () => {
    expect(suggestCategory(expense("Uber do Brasil"), CATEGORIES, new Map())).toEqual({ categoryId: categoryId("Transporte"), source: "keyword" });
    expect(suggestCategory(expense("Mercadolivre"), CATEGORIES, new Map()).categoryId).toBe(categoryId("Compras"));
  });

  it("usa Assinaturas e Contas quando o usuário tem essas categorias", () => {
    const withExtras: Category[] = [
      ...CATEGORIES,
      { id: "c-ass", name: "Assinaturas", icon: "", color: "", type: "custom" },
      { id: "c-con", name: "Contas", icon: "", color: "", type: "custom" },
    ];
    expect(suggestCategory(expense("Discord Nitromonthl"), withExtras, new Map()).categoryId).toBe("c-ass");
    expect(suggestCategory(expense("Vivo"), withExtras, new Map()).categoryId).toBe("c-con");
    // Sem essas categorias, cai nas padrão.
    expect(suggestCategory(expense("Discord Nitromonthl"), CATEGORIES, new Map()).categoryId).toBe(categoryId("Lazer"));
    expect(suggestCategory(expense("Vivo"), CATEGORIES, new Map()).categoryId).toBe(categoryId("Moradia"));
  });

  it("usa Outros quando nada bate", () => {
    expect(suggestCategory(expense("Fulano"), CATEGORIES, new Map())).toEqual({ categoryId: categoryId("Outros"), source: "fallback" });
  });

  it("ignora histórico apontando pra categoria apagada", () => {
    const history = buildImportMemory([tx({ description: "Fulano", category: "cat-apagada" })]);
    expect(suggestCategory(expense("Fulano"), CATEGORIES, history).source).toBe("fallback");
  });

  it("não aprende com partes de compra dividida", () => {
    const history = buildImportMemory([tx({ description: "Fulano", category: categoryId("Lazer"), split_group_id: "g" })]);
    expect(history.size).toBe(0);
  });

  it("merchantKey ignora acento, número e caixa", () => {
    expect(merchantKey("Açaí  Uni 2")).toBe(merchantKey("ACAI UNI"));
  });
});

describe("findDuplicates", () => {
  const row = (date: string, amount: number, postedDate?: string): ParsedTransaction => ({ date, postedDate, amount, description: "x", type: "expense" });

  it("casa por data da compra ou do lançamento", () => {
    const existing = [tx({ date: "2026-01-02", amount: 20 }), tx({ date: "2026-01-05", amount: 30 })];
    expect(findDuplicates([row("2025-12-31", 20, "2026-01-02"), row("2026-01-05", 30), row("2026-01-05", 31)], existing))
      .toEqual([true, true, false]);
  });

  it("cada transação existente só cobre uma linha", () => {
    expect(findDuplicates([row("2026-01-01", 5), row("2026-01-01", 5)], [tx({ amount: 5 })])).toEqual([true, false]);
  });

  it("não confunde despesa com receita de mesmo valor", () => {
    expect(findDuplicates([row("2026-01-01", 10)], [tx({ type: "income" })])).toEqual([false]);
  });
});

describe("pagamento de fatura de cartão", () => {
  const card: Card = { id: "card-1", name: "Nubank", color: "", limit: null, closingDay: 3, dueDay: 10 };
  const payment = (amount: number, date = "2026-01-10"): ParsedTransaction => ({
    date, amount, type: "expense", description: "Pagto Cartao Credito", rawText: "Pagto Cartão Crédito 10/01 NUBANK",
  });
  const baseCtx = {
    categories: CATEGORIES, memory: new Map(), existing: [], transactions: [] as Transaction[],
    cards: [card], invoicePayments: [] as InvoicePayment[], today: "2026-01-20",
  };

  it("reconhece os textos comuns de pagamento de fatura", () => {
    expect(isCardInvoicePayment("Pagto Cartão Crédito")).toBe(true);
    expect(isCardInvoicePayment("PAGAMENTO DE FATURA")).toBe(true);
    expect(isCardInvoicePayment("Compra com Cartão")).toBe(false);
    expect(isCardInvoicePayment("Pix - Enviado")).toBe(false);
  });

  it("acha a fatura em aberto com o mesmo valor", () => {
    // Compra em 15/12 (depois do fechamento dia 3) cai na fatura que vence em 10/01.
    const purchases = [tx({ amount: 300, date: "2025-12-15", card_id: "card-1", invoice_month: "2026-01" })];
    expect(suggestInvoiceTarget(300, "2026-01-09", [card], purchases, [])).toEqual({ cardId: "card-1", invoiceMonth: "2026-01" });
  });

  it("sem valor igual, usa a fatura de vencimento mais próximo", () => {
    expect(suggestInvoiceTarget(123, "2026-02-08", [card], [], [])).toEqual({ cardId: "card-1", invoiceMonth: "2026-02" });
  });

  it("vira pagamento da fatura quando há cartão", () => {
    const [row] = buildImportRows([payment(300)], baseCtx);
    expect(row).toMatchObject({ kind: "invoicePayment", include: true, paymentMethod: null });
  });

  it("sem cartão vira despesa comum", () => {
    const [row] = buildImportRows([payment(300)], { ...baseCtx, cards: [] });
    expect(row).toMatchObject({ kind: "transaction", include: true, looksLikeInvoicePayment: true });
  });

  it("sem cartão mas com compras no crédito lançadas, vem desmarcado (seria gasto em dobro)", () => {
    const transactions = [tx({ payment_method: "credit", date: "2026-01-05" })];
    const [row] = buildImportRows([payment(300)], { ...baseCtx, cards: [], transactions });
    expect(row.include).toBe(false);
  });

  it("pagamento já registrado (até 3 dias de diferença) vem desmarcado", () => {
    const invoicePayments = [{ id: "p", cardId: "card-1", invoiceMonth: "2026-01", amount: 300, paidAt: "2026-01-08" }];
    const [row] = buildImportRows([payment(300)], { ...baseCtx, invoicePayments });
    expect(isRowDuplicate(row, invoicePayments)).toBe(true);
    expect(row.include).toBe(false);
    expect(isDuplicatePayment(300, "2026-01-20", "card-1", invoicePayments)).toBe(false);
  });
});

describe("buildImportRows / findNewDuplicates", () => {
  const ctx = {
    categories: CATEGORIES, memory: new Map(), existing: [] as Transaction[], transactions: [] as Transaction[],
    cards: [] as Card[], invoicePayments: [] as InvoicePayment[], today: "2026-01-20",
  };
  const row = (date: string, amount: number): ParsedTransaction => ({ date, amount, type: "expense", description: "Uber" });

  it("desmarca lançamento com data futura", () => {
    const rows = buildImportRows([row("2026-01-19", 10), row("2026-01-25", 10)], ctx);
    expect(rows.map((r) => [r.isFuture, r.include])).toEqual([[false, true], [true, false]]);
  });

  it("usa a forma de pagamento do layout e, sem ela, o palpite pela descrição", () => {
    const rows = buildImportRows([{ ...row("2026-01-02", 5), paymentMethod: null }, { ...row("2026-01-02", 6), description: "PIX ENVIADO" }], ctx);
    expect(rows.map((r) => r.paymentMethod)).toEqual([null, "pix"]);
  });

  it("acusa só o que virou duplicata depois da prévia", () => {
    const rows = buildImportRows([row("2026-01-02", 10), row("2026-01-03", 20), row("2026-01-04", 30)], {
      ...ctx, existing: [tx({ date: "2026-01-04", amount: 30 })],
    });
    rows[2].include = true; // usuário marcou mesmo sendo duplicata
    const fresh = [tx({ date: "2026-01-04", amount: 30 }), tx({ date: "2026-01-03", amount: 20 })];
    expect(findNewDuplicates(rows, fresh, [], [])).toEqual(["1"]);
  });

  it("ignora linhas desmarcadas", () => {
    const rows = buildImportRows([row("2026-01-02", 10)], ctx);
    rows[0].include = false;
    expect(findNewDuplicates(rows, [tx({ date: "2026-01-02", amount: 10 })], [], [])).toEqual([]);
  });
});

describe("memória da importação (nome e categoria)", () => {
  const bankRow = (description: string, date = "2026-12-03"): ParsedTransaction => ({ date, description, amount: 22, type: "expense" });

  it("lembra o nome que o usuário deu pelo nome do banco", () => {
    const memory = buildImportMemory([
      tx({ description: "Salgado almoço", bank_description: "Manoel Marcos Rodrig", category: categoryId("Alimentação"), date: "2026-11-03" }),
    ]);
    expect(rememberedName(bankRow("Manoel Marcos Rodrig"), memory)).toBe("Salgado almoço");
    expect(suggestCategory(bankRow("Manoel Marcos Rodrig"), CATEGORIES, memory)).toEqual({ categoryId: categoryId("Alimentação"), source: "history" });
  });

  it("usa o nome mais recente quando o usuário mudou de ideia", () => {
    const memory = buildImportMemory([
      tx({ description: "Lanche", bank_description: "Manoel Marcos Rodrig", date: "2026-10-01" }),
      tx({ description: "Salgado almoço", bank_description: "Manoel Marcos Rodrig", date: "2026-11-01" }),
    ]);
    expect(rememberedName(bankRow("Manoel Marcos Rodrig"), memory)).toBe("Salgado almoço");
  });

  it("não inventa nome quando o usuário manteve o do banco", () => {
    const memory = buildImportMemory([tx({ description: "Uni Acai Odorindo", bank_description: "Uni Acai Odorindo" })]);
    expect(rememberedName(bankRow("Uni Acai Odorindo"), memory)).toBeNull();
  });

  it("a prévia já vem com o nome lembrado e guarda o do banco", () => {
    const memory = buildImportMemory([tx({ description: "Salgado almoço", bank_description: "Manoel Marcos Rodrig", category: categoryId("Alimentação") })]);
    const [row] = buildImportRows([bankRow("Manoel Marcos Rodrig")], {
      categories: CATEGORIES, memory, existing: [], transactions: [], cards: [], invoicePayments: [], today: "2026-12-31",
    });
    expect(row).toMatchObject({ description: "Salgado almoço", bankDescription: "Manoel Marcos Rodrig", nameSource: "history", categoryId: categoryId("Alimentação") });
  });
});

describe("impressão digital e duplicatas exatas", () => {
  const p = (date: string, amount: number, description = "Cafe"): ParsedTransaction => ({ date, amount, description, type: "expense" });

  it("numera linhas idênticas no mesmo arquivo", () => {
    const [a, b, c] = importFingerprints([p("2026-01-01", 5), p("2026-01-01", 5), p("2026-01-02", 5)]);
    expect(b).toBe(`${a}#2`);
    expect(c).not.toBe(a);
  });

  it("reconhece linha já importada mesmo renomeada e com valor abatido", () => {
    const [fp] = importFingerprints([p("2026-11-04", 217.6, "Berzerk")]);
    const saved = tx({ date: "2026-11-04", amount: 102.8, description: "Roupas", import_refs: [fp] });
    expect(findDuplicates([p("2026-11-04", 217.6, "Berzerk")], [saved])).toEqual([true]);
  });

  it("transação importada não entra na regra de data e valor", () => {
    // Já se sabe exatamente qual linha ela representa: outra linha de mesmo
    // valor e data não é ela.
    const saved = tx({ date: "2026-01-01", amount: 5, import_refs: ["outra-linha"] });
    expect(findDuplicates([p("2026-01-01", 5)], [saved])).toEqual([false]);
  });
});

describe("reembolso abatido da despesa", () => {
  const ctx = {
    categories: CATEGORIES, memory: new Map(), existing: [] as Transaction[], transactions: [] as Transaction[],
    cards: [] as Card[], invoicePayments: [] as InvoicePayment[], today: "2026-12-31",
  };
  const planOpts = (transactions: Transaction[] = []) => ({
    categories: CATEGORIES, transactions, creditCard: null, invoiceMonthFor: () => "2026-12",
  });
  const rowsOf = () => buildImportRows([
    { date: "2026-11-04", amount: 217.6, description: "Berzerk", type: "expense" },
    { date: "2026-11-05", amount: 114.8, description: "Thiago Pani", type: "income" },
  ], ctx);
  const asReimbursementOf = (rows: ImportRow[], target: ImportRow["reimbursementTarget"]) =>
    rows.map((r) => (r.id === "1" ? { ...r, kind: "reimbursement" as const, reimbursementTarget: target } : r));

  it("sugere as despesas maiores, até 60 dias antes", () => {
    const rows = rowsOf();
    const saved = [tx({ id: "velha", date: "2026-08-01", amount: 500 }), tx({ id: "ok", date: "2026-10-20", amount: 300 }), tx({ id: "pequena", date: "2026-11-01", amount: 50 })];
    expect(reimbursementOptions(rows[1], rows, saved).map((o) => reimbursementTargetKey(o.target))).toEqual(["row:0", "tx:ok"]);
  });

  it("abate da despesa deste extrato e guarda as duas linhas", () => {
    const rows = asReimbursementOf(rowsOf(), { kind: "row", rowId: "0" });
    const plan = planImport(rows, planOpts());
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.inserts).toHaveLength(1);
    expect(plan.inserts[0].transaction).toMatchObject({ amount: 102.8, bank_description: "Berzerk", import_refs: [rows[0].fingerprint, rows[1].fingerprint] });
    expect(plan.inserts[0].transaction.notes).toContain("Thiago Pani");
    expect(plan.reimbursementRowIds).toEqual(["1"]);
  });

  it("abate de uma despesa já gravada (mês passado)", () => {
    const saved = tx({ id: "b", date: "2026-10-30", amount: 217.6, description: "Roupas", notes: "loja", import_refs: ["ref-compra"] });
    const rows = asReimbursementOf(rowsOf(), { kind: "transaction", transactionId: "b" });
    const plan = planImport(rows, planOpts([saved]));
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.updates[0].transaction).toMatchObject({ id: "b", amount: 102.8, import_refs: ["ref-compra", rows[1].fingerprint] });
    expect(plan.updates[0].transaction.notes).toMatch(/^loja\nReembolso de/);
    expect(plan.inserts.map((i) => i.rowId)).toEqual(["0"]); // a compra deste extrato segue normal
  });

  it("recusa reembolso de despesa desmarcada", () => {
    const rows = asReimbursementOf(rowsOf(), { kind: "row", rowId: "0" }).map((r) => (r.id === "0" ? { ...r, include: false } : r));
    expect(planImport(rows, planOpts())).toEqual({ error: expect.stringContaining("precisa estar marcada") });
  });

  it("recusa reembolso que cobre o valor todo", () => {
    const rows = asReimbursementOf(rowsOf(), { kind: "row", rowId: "0" }).map((r) => (r.id === "1" ? { ...r, amount: 217.6 } : r));
    expect(planImport(rows, planOpts())).toEqual({ error: expect.stringContaining("valor todo") });
  });

  it("recusa reembolso sem despesa escolhida", () => {
    expect(planImport(asReimbursementOf(rowsOf(), null), planOpts())).toEqual({ error: expect.stringContaining("de qual despesa") });
  });

  it("transação comum leva o nome do banco e a impressão digital", () => {
    const plan = planImport(rowsOf(), planOpts());
    if ("error" in plan) throw new Error(plan.error);
    expect(plan.inserts.map((i) => i.transaction.import_refs?.length)).toEqual([1, 1]);
    expect(plan.inserts[1].transaction).toMatchObject({ type: "income", amount: 114.8 });
  });
});
