import { describe, expect, it } from "vitest";
import { BB_PDF_HEADER, PdfStatementError, rowsFromPdfItems, type PdfTextItem } from "./pdfReader";
import { importFingerprints } from "./importSuggestions";
import { detectStatementProfile } from "./statementProfiles";

// Reproduz o layout real do PDF do BB (posições tiradas de um extrato de
// verdade), com dados fictícios: cabeçalho por página, Histórico em 1 a 3
// linhas centralizadas na altura da data, valor "30,00 (-)".
const X = { dia: 30, lote: 99, doc: 148, hist: 265, valor: 550 };

function header(top = 725.7): PdfTextItem[] {
  return [
    { str: "Extrato de Conta Corrente", x: 25, y: 802.7 },
    { str: "Cliente: FULANO DE TAL", x: 25, y: 783.2 },
    { str: "Período: 01 a 30/11/2026", x: 20, y: 767.5 },
    { str: "Lançamentos", x: 30, y: 740 },
    { str: "Dia", x: X.dia, y: top },
    { str: " ", x: 45.6, y: top },
    { str: "Lote", x: X.lote, y: top },
    { str: "Documento", x: X.doc, y: top },
    { str: "Histórico", x: X.hist, y: top },
    { str: "Valor", x: X.valor, y: top },
  ];
}

function row(y: number, date: string, hist: string[], value: string, doc = "", lote = "99008"): PdfTextItem[] {
  const items: PdfTextItem[] = [
    { str: date, x: X.dia, y },
    { str: " ", x: 80, y },
    { str: value, x: 575 - value.length * 5, y },
  ];
  if (lote) items.push({ str: lote, x: X.lote, y });
  if (doc) items.push({ str: doc, x: X.doc, y });
  // Linhas do Histórico centralizadas em y, espaçadas ~11.5pt.
  const top = y + ((hist.length - 1) * 11.5) / 2;
  hist.forEach((str, i) => items.push({ str, x: X.hist, y: top - i * 11.5 }));
  return items;
}

const page1: PdfTextItem[] = [
  ...header(),
  ...row(710.7, "30/10/2026", ["Saldo Anterior"], "1.000,00 (+)", "", ""),
  ...row(690.7, "03/11/2026", ["Compra com Cartão", "31/10 02:19 MP*PASTELARIA"], "30,00 (-)", "108344"),
  ...row(666.7, "03/11/2026", ["Pix - Recebido", "03/11 15:35 00049586560813 FULANO"], "100,00 (+)", "51535148800222", "14397"),
  ...row(646.7, "03/11/2026", ["Saldo do dia"], "1.070,00 (+)"),
  // 3 linhas: o detalhe quebra no meio do nome
  ...row(620.7, "04/11/2026", ["Pix - Enviado", "04/11 07:40 UBER DO BRASIL", "TECNOLOGIA"], "28,95 (-)", "111201", "13105"),
  ...row(594.7, "04/11/2026", ["Pix - Enviado", "04/11 20:31 C D CANTINA", "LTD"], "13,00 (-)", "112403", "13105"),
  ...row(574.7, "04/11/2026", ["Saldo do dia"], "1.028,05 (+)"),
];

// Página 2: cabeçalho repetido e os lançamentos continuam.
const page2: PdfTextItem[] = [
  ...header(730.7),
  ...row(715.7, "05/11/2026", ["Compra com Cartão", "05/11 21:58 DISCORD* NITRO"], "24,99 (-)", "779101"),
  ...row(695.7, "06/11/2026", ["IOF-CompraExterior Cartão"], "0,87 (-)", "779101", "13030"),
  ...row(675.7, "06/11/2026", ["S A L D O"], "1.002,19 (+)", "", ""),
];

const EXPECTED = [
  BB_PDF_HEADER,
  ["30/10/2026", "Saldo Anterior", "", "", "1.000,00", ""],
  ["03/11/2026", "Compra com Cartão", "31/10 02:19 MP*PASTELARIA", "108344", "-30,00", "Saída"],
  ["03/11/2026", "Pix - Recebido", "03/11 15:35 00049586560813 FULANO", "51535148800222", "100,00", "Entrada"],
  ["03/11/2026", "Saldo do dia", "", "", "1.070,00", ""],
  ["04/11/2026", "Pix - Enviado", "04/11 07:40 UBER DO BRASIL TECNOLOGIA", "111201", "-28,95", "Saída"],
  ["04/11/2026", "Pix - Enviado", "04/11 20:31 C D CANTINA LTD", "112403", "-13,00", "Saída"],
  ["04/11/2026", "Saldo do dia", "", "", "1.028,05", ""],
  ["05/11/2026", "Compra com Cartão", "05/11 21:58 DISCORD* NITRO", "779101", "-24,99", "Saída"],
  ["06/11/2026", "IOF-CompraExterior Cartão", "", "779101", "-0,87", "Saída"],
  ["06/11/2026", "S A L D O", "", "", "1.002,19", ""],
];

describe("PDF do Banco do Brasil", () => {
  it("remonta as linhas no mesmo formato do .xlsx (histórico centralizado, quebrado, virada de página)", () => {
    expect(rowsFromPdfItems([page1, page2])).toEqual(EXPECTED);
  });

  it("a ordem dos textos dentro da página não importa", () => {
    expect(rowsFromPdfItems([[...page1].reverse(), [...page2].reverse()])).toEqual(EXPECTED);
  });

  it("gera as mesmas impressões digitais que o .xlsx (importar os dois não duplica)", () => {
    const fromPdf = rowsFromPdfItems([page1, page2]);
    const [headers, ...rows] = EXPECTED;
    const xlsxParsed = detectStatementProfile(headers)!.parse(rows);
    const [pdfHeaders, ...pdfRows] = fromPdf;
    const pdfParsed = detectStatementProfile(pdfHeaders)!.parse(pdfRows);
    expect(pdfParsed).toEqual(xlsxParsed);
    expect(importFingerprints(pdfParsed.transactions)).toEqual(importFingerprints(xlsxParsed.transactions));
    expect(pdfParsed.transactions).toHaveLength(6);
  });

  it("recusa se um 'Saldo do dia' não bate com a soma dos lançamentos lidos", () => {
    const broken = page1.map((i) => (i.str === "28,95 (-)" ? { ...i, str: "29,95 (-)" } : i));
    expect(() => rowsFromPdfItems([broken, page2])).toThrow(/conferência de saldo falhou em 04\/11\/2026/);
  });

  it("recusa PDF sem texto (digitalizado)", () => {
    expect(() => rowsFromPdfItems([[], [{ str: " ", x: 0, y: 0 }]])).toThrow(/não tem texto/);
  });

  it("recusa layout que não é o extrato de conta corrente do BB", () => {
    const other = [{ str: "Fatura do cartão", x: 30, y: 700 }, { str: "Total 100,00", x: 30, y: 680 }];
    expect(() => rowsFromPdfItems([other])).toThrow(PdfStatementError);
    expect(() => rowsFromPdfItems([other])).toThrow(/layout/);
  });

  it("recusa texto do histórico que não fica perto de nenhuma data", () => {
    const orphan = [...page1, { str: "texto solto", x: X.hist, y: 400 }];
    expect(() => rowsFromPdfItems([orphan])).toThrow(/texto solto/);
  });

  it("recusa linha sem valor", () => {
    const noValue = page1.filter((i) => i.str !== "30,00 (-)");
    expect(() => rowsFromPdfItems([noValue])).toThrow(/Linha incompleta em 03\/11\/2026/);
  });
});
