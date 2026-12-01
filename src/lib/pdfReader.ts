/**
 * Leitura do extrato em PDF do Banco do Brasil ("Extrato de Conta Corrente").
 *
 * O PDF não tem linhas nem colunas — só pedaços de texto soltos, cada um com
 * a sua posição na página. Este módulo remonta a tabela pelas coordenadas e
 * devolve as linhas EXATAMENTE no formato do .xlsx do BB
 * (Data | Lançamento | Detalhes | N° documento | Valor | Tipo Lançamento),
 * pra todo o resto da importação (perfil BB, aprendizado de nomes,
 * impressões digitais contra duplicadas) funcionar igual. Importar o mesmo
 * mês em PDF depois de já ter importado em .xlsx não duplica nada.
 *
 * Armadilhas do layout (por isso não dá pra ler "linha a linha"):
 * - o Histórico ocupa 1 a 3 linhas e fica CENTRALIZADO na altura da data:
 *   "Compra com Cartão" aparece acima da linha da data e o detalhe abaixo;
 * - o detalhe quebra no meio do nome ("UBER DO BRASIL" / "TECNOLOGIA");
 * - o sinal vem como "30,00 (-)" e não como número negativo;
 * - cabeçalho e título se repetem em cada página.
 *
 * Por segurança, prefere recusar a importar errado: se os "Saldo do dia" e o
 * saldo final não baterem com a soma dos lançamentos lidos, dá erro.
 */

/** Um pedaço de texto do PDF. y cresce para CIMA (coordenada do PDF). */
export interface PdfTextItem {
  str: string;
  x: number;
  y: number;
}

/** Mesmo cabeçalho do .xlsx do BB — é o que faz o perfil BB reconhecer. */
export const BB_PDF_HEADER = ["Data", "Lançamento", "Detalhes", "N° documento", "Valor", "Tipo Lançamento"];

const MAX_PAGES = 50;
const DATE = /^\d{2}\/\d{2}\/\d{4}$/;
const MONEY = /^(\d{1,3}(?:\.\d{3})*,\d{2})\s*\(([+-])\)$/;
/** Folga (em pontos) ao comparar alturas de textos na mesma linha. */
const SAME_LINE = 1;

export class PdfStatementError extends Error {}

interface Columns {
  lote: number;
  documento: number;
  historico: number;
  valor: number;
}

function findColumns(items: PdfTextItem[]): Columns | null {
  const at = (label: string) => items.find((i) => i.str.trim() === label);
  const dia = at("Dia");
  const lote = at("Lote");
  const documento = at("Documento");
  const historico = at("Histórico");
  const valor = at("Valor");
  if (!dia || !lote || !documento || !historico || !valor) return null;
  // Todos na mesma linha (o cabeçalho), na ordem esperada.
  if ([lote, documento, historico, valor].some((c) => Math.abs(c.y - dia.y) > SAME_LINE)) return null;
  if (!(dia.x < lote.x && lote.x < documento.x && documento.x < historico.x && historico.x < valor.x)) return null;
  return { lote: lote.x, documento: documento.x, historico: historico.x, valor: valor.x };
}

function toCents(money: string): number {
  return Math.round(Number(money.replace(/\./g, "").replace(",", ".")) * 100);
}

interface Row {
  y: number;
  date: string;
  documento: string;
  money: string;
  sign: "+" | "-" | "";
  historico: PdfTextItem[];
}

/**
 * Distribui as linhas do Histórico entre as linhas da tabela. O BB centraliza
 * o Histórico na altura da data, então o bloco de cada linha é o menor grupo
 * de linhas seguidas (de cima pra baixo) cuja altura média coincide com a da
 * data. Mais seguro que "a data mais próxima": com linhas apertadas, o fim de
 * um histórico de 3 linhas fica mais perto da data de BAIXO.
 */
function assignHistorico(rows: Row[], items: PdfTextItem[]) {
  // De cima pra baixo; na mesma altura, da esquerda pra direita.
  const lines = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  let next = 0;
  for (const row of rows) {
    let sum = 0;
    for (let k = 1; next + k <= lines.length; k++) {
      sum += lines[next + k - 1].y;
      if (Math.abs(sum / k - row.y) <= SAME_LINE) {
        row.historico = lines.slice(next, next + k);
        next += k;
        break;
      }
      if (sum / k < row.y - SAME_LINE) break; // já passou da linha
    }
    if (row.historico.length === 0) {
      const text = lines[next]?.str.trim();
      throw new PdfStatementError(
        text
          ? `Não consegui ligar o texto "${text}" à linha de ${row.date}.`
          : `Linha incompleta em ${row.date} (sem histórico).`,
      );
    }
  }
  if (next < lines.length) {
    throw new PdfStatementError(`Não consegui ligar o texto "${lines[next].str.trim()}" a uma data.`);
  }
}

/**
 * Monta as linhas a partir dos textos de cada página. Função pura (sem
 * pdf.js) — é o que os testes exercitam.
 */
export function rowsFromPdfItems(pages: PdfTextItem[][]): string[][] {
  if (pages.every((p) => p.every((i) => !i.str.trim()))) {
    throw new PdfStatementError(
      "Esse PDF não tem texto (parece digitalizado/foto). Baixe o extrato pelo app ou site do banco, ou use o .xlsx.",
    );
  }

  const out: string[][] = [BB_PDF_HEADER];
  for (const [pageIndex, rawItems] of pages.entries()) {
    const items = rawItems.filter((i) => i.str.trim());
    const columns = findColumns(items);
    if (!columns) {
      throw new PdfStatementError(
        `Não reconheci o layout da página ${pageIndex + 1}. Por enquanto só o extrato de conta corrente do Banco do Brasil é lido em PDF — para outros, use .xlsx, .csv ou .ofx.`,
      );
    }
    const headerY = items.find((i) => i.str.trim() === "Dia")!.y;
    const body = items.filter((i) => i.y < headerY - SAME_LINE);

    // Âncoras: cada data na coluna "Dia" é uma linha da tabela.
    const rows: Row[] = body
      .filter((i) => i.x < columns.lote && DATE.test(i.str.trim()))
      .map((i) => ({ y: i.y, date: i.str.trim(), documento: "", money: "", sign: "", historico: [] }));
    if (rows.length === 0) continue;

    const historico: PdfTextItem[] = [];
    for (const item of body) {
      const text = item.str.trim();
      if (item.x < columns.lote) {
        if (DATE.test(text)) continue;
        throw new PdfStatementError(`Texto inesperado na coluna de data: "${text}".`);
      }
      const money = text.match(MONEY);
      if (money && item.x > columns.historico) {
        const row = rows.find((r) => Math.abs(r.y - item.y) <= SAME_LINE);
        if (!row || row.money) throw new PdfStatementError(`Não consegui ligar o valor ${text} a uma data.`);
        row.money = money[1];
        row.sign = money[2] as "+" | "-";
        continue;
      }
      if (item.x < columns.documento) continue; // Lote: não existe no .xlsx
      if (item.x < columns.historico) {
        const row = rows.find((r) => Math.abs(r.y - item.y) <= SAME_LINE);
        if (!row) throw new PdfStatementError(`Não consegui ligar o documento ${text} a uma data.`);
        row.documento = text;
        continue;
      }
      historico.push(item);
    }

    rows.sort((a, b) => b.y - a.y);
    assignHistorico(rows, historico);
    for (const row of rows) {
      if (!row.money || row.historico.length === 0) {
        throw new PdfStatementError(`Linha incompleta em ${row.date} (sem valor ou sem histórico).`);
      }
      const lines = row.historico.map((i) => i.str.trim());
      const [lancamento, ...detalhes] = lines;
      const isBalance = /^saldo/i.test(lancamento.replace(/\s+/g, ""));
      const value = `${row.sign === "-" ? "-" : ""}${row.money}`;
      const tipo = isBalance ? "" : row.sign === "-" ? "Saída" : "Entrada";
      out.push([row.date, lancamento, detalhes.join(" "), row.documento, value, tipo]);
    }
  }

  if (out.length === 1) throw new PdfStatementError("Não encontrei nenhum lançamento nesse PDF.");
  checkBalances(out);
  return out;
}

/**
 * Confere que o saldo anterior + lançamentos bate com cada "Saldo do dia" e
 * com o saldo final. Se não bater, alguma linha foi lida errada — melhor
 * recusar o arquivo do que importar valores errados.
 */
function checkBalances(rows: string[][]) {
  let running: number | null = null;
  for (const [date, lancamento, , , value] of rows.slice(1)) {
    const key = lancamento.replace(/\s+/g, "").toUpperCase();
    const cents = toCents(value.replace("-", "")) * (value.startsWith("-") ? -1 : 1);
    if (key === "SALDOANTERIOR") {
      running = cents;
      continue;
    }
    if (key.startsWith("SALDO")) {
      if (running !== null && running !== cents) {
        throw new PdfStatementError(
          `A conferência de saldo falhou em ${date}: o extrato diz ${value}, a soma dos lançamentos dá ${(running / 100).toFixed(2).replace(".", ",")}. Nada foi importado — use o .xlsx desse mês.`,
        );
      }
      continue;
    }
    if (running !== null) running += cents;
  }
}

/**
 * Lê o PDF no navegador (nada sai da máquina) e devolve as linhas da tabela.
 * O pdf.js só é baixado quando alguém escolhe um PDF.
 */
export async function readPdfRows(data: Uint8Array): Promise<string[][]> {
  const pdfjs = await import("pdfjs-dist");
  const { default: workerUrl } = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

  // O pdf.js 6 não executa mais código vindo do PDF (a falha CVE-2024-4367,
  // via fontes maliciosas, era justamente isso). Formulários XFA desligados.
  const task = pdfjs.getDocument({ data, enableXfa: false });
  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    void task.destroy();
    if (err instanceof Error && err.name === "PasswordException") {
      throw new PdfStatementError("Esse PDF tem senha. Baixe o extrato sem senha, ou use o .xlsx.");
    }
    throw new PdfStatementError("Não consegui abrir esse PDF — o arquivo pode estar corrompido.");
  }
  try {
    if (doc.numPages > MAX_PAGES) {
      throw new PdfStatementError(`PDF com ${doc.numPages} páginas — grande demais para um extrato mensal.`);
    }
    const pages: PdfTextItem[][] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      pages.push(
        content.items.flatMap((item) =>
          "str" in item ? [{ str: item.str, x: item.transform[4], y: item.transform[5] }] : [],
        ),
      );
    }
    return rowsFromPdfItems(pages);
  } finally {
    void task.destroy();
  }
}
