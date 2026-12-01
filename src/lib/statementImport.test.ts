import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { Category, Transaction } from "../app/context/FinanceContext";
import { parseFlexibleDate } from "./importParsers";
import type { ParsedTransaction } from "./importParsers";
import { buildCategoryHistory, findDuplicates, merchantKey, suggestCategory } from "./importSuggestions";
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
    const history = buildCategoryHistory([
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

  it("usa Outros quando nada bate", () => {
    expect(suggestCategory(expense("Fulano"), CATEGORIES, new Map())).toEqual({ categoryId: categoryId("Outros"), source: "fallback" });
  });

  it("ignora histórico apontando pra categoria apagada", () => {
    const history = buildCategoryHistory([tx({ description: "Fulano", category: "cat-apagada" })]);
    expect(suggestCategory(expense("Fulano"), CATEGORIES, history).source).toBe("fallback");
  });

  it("não aprende com partes de compra dividida", () => {
    const history = buildCategoryHistory([tx({ description: "Fulano", category: categoryId("Lazer"), split_group_id: "g" })]);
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
