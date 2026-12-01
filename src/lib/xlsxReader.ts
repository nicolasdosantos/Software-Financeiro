import { unzipSync } from "fflate";

/** Teto do tamanho DESCOMPACTADO de cada parte lida do .xlsx. Um extrato de
 * um mês tem poucos KB; o limite existe pra um arquivo malicioso (zip bomb:
 * poucos KB compactados que viram GBs) não travar a aba do navegador. */
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
/** Extrato com mais linhas que isso não é extrato mensal — corta em vez de
 * tentar renderizar uma prévia gigante. */
const MAX_ROWS = 5000;

const SHEET_PATH = /^xl\/worksheets\/sheet\d+\.xml$/;
const SHARED_STRINGS_PATH = "xl/sharedStrings.xml";

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Junta todos os <t> de um trecho — um texto com formatação mista (rich
 * text) vem quebrado em vários <r><t>...</t></r>. */
function joinTextNodes(xml: string): string {
  let text = "";
  for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) text += m[1];
  return decodeXmlEntities(text);
}

/** "AB12" -> índice da coluna (0-based): A=0, Z=25, AA=26... */
function columnIndex(cellRef: string): number {
  const letters = cellRef.match(/^[A-Z]+/)?.[0] ?? "A";
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

/**
 * Lê a primeira planilha de um .xlsx e devolve as linhas como texto, no
 * mesmo formato que parseCsv entrega (string[][]), pra reaproveitar todo o
 * resto da importação. Não usa o xlsx-js-style (que já está no projeto pra
 * exportar relatório) porque a versão de leitura dele herda vulnerabilidades
 * conhecidas do SheetJS 0.18 com arquivos malformados — aqui é só descompactar
 * (fflate) e ler duas partes de XML gerado por máquina, de estrutura fixa.
 *
 * Regex em vez de DOMParser: roda igual no navegador e nos testes (Node), e
 * como não interpreta DTD não existe risco de XXE/"billion laughs".
 * Números saem como estão (uma data em formato numérico do Excel vira
 * "46327" — quem converte é o parseFlexibleDate, que só roda na coluna de
 * data; converter aqui transformaria um valor de R$ 25.000 em data).
 */
export function readXlsxRows(data: Uint8Array): string[][] {
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(data, {
      filter: (file) =>
        (file.name === SHARED_STRINGS_PATH || SHEET_PATH.test(file.name)) && file.originalSize <= MAX_ENTRY_BYTES,
    });
  } catch {
    throw new Error("Arquivo .xlsx corrompido ou inválido.");
  }

  const sheetName = Object.keys(entries).filter((n) => SHEET_PATH.test(n)).sort()[0];
  if (!sheetName) throw new Error("Não encontrei nenhuma planilha nesse arquivo.");

  const decoder = new TextDecoder();
  const sharedStrings: string[] = [];
  const sharedXml = entries[SHARED_STRINGS_PATH];
  if (sharedXml) {
    for (const m of decoder.decode(sharedXml).matchAll(/<si>([\s\S]*?)<\/si>/g)) sharedStrings.push(joinTextNodes(m[1]));
  }

  const rows: string[][] = [];
  const sheetXml = decoder.decode(entries[sheetName]);
  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    if (rows.length >= MAX_ROWS) break;
    const row: string[] = [];
    for (const cell of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1];
      const body = cell[2] ?? "";
      const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
      const type = attrs.match(/\bt="(\w+)"/)?.[1];
      const rawValue = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];

      let value = "";
      if (type === "s" && rawValue !== undefined) value = sharedStrings[Number(rawValue)] ?? "";
      else if (type === "inlineStr") value = joinTextNodes(body);
      else if (rawValue !== undefined) value = decodeXmlEntities(rawValue);

      const col = ref ? columnIndex(ref) : row.length;
      while (row.length < col) row.push("");
      row[col] = value.trim();
    }
    if (row.some((v) => v !== "")) rows.push(row);
  }

  return rows;
}
