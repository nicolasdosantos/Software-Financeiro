import type { TransactionType } from "../app/context/FinanceContext";
import type { PaymentMethod } from "./paymentMethods";

export interface ParsedTransaction {
  date: string; // "YYYY-MM-DD"
  description: string;
  amount: number; // sempre positivo — o sinal já virou `type`
  type: TransactionType;
  /** Já conhecida pelo próprio layout do extrato (ex: "Pix - Enviado" no
   * Banco do Brasil). Ausente = a prévia tenta adivinhar pela descrição. */
  paymentMethod?: PaymentMethod | null;
  /** Data em que o banco lançou na conta, quando é diferente de `date` (a
   * compra no cartão de sábado só entra na segunda). Serve pra também
   * reconhecer como duplicata algo que o usuário lançou à mão nessa data. */
  postedDate?: string;
  /** Texto original do banco, antes da limpeza da descrição — tem pistas
   * que a descrição limpa perde (ex: "Pagto Cartão Crédito"). Ausente = a
   * própria descrição já é o texto original (OFX/CSV). */
  rawText?: string;
}

/**
 * Converte um valor monetário de texto pra número, lidando com as duas
 * convenções mais comuns em extratos: "1.234,56" (brasileira, vírgula
 * decimal) e "1234.56"/"1,234.56" (americana, ponto decimal). A regra: se a
 * ÚLTIMA vírgula vem depois do último ponto, a vírgula é o separador decimal
 * — senão, é o ponto (ou não há separador de milhar nenhum). Também aceita
 * negativo com "-" na frente ou entre parênteses, como "(50,00)".
 */
export function parseAmount(raw: string): number {
  let s = raw.trim().replace(/[R$\s]/gi, "");
  if (!s) return NaN;

  const isNegative = s.startsWith("-") || (s.startsWith("(") && s.endsWith(")"));
  s = s.replace(/[()+-]/g, "");

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > lastDot) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (lastComma === -1 && /^\d{1,3}(\.\d{3})+$/.test(s) && !s.startsWith("0.")) {
    // Só pontos, em grupos de 3 dígitos ("1.500", "1.234.567"): é o ponto
    // de milhar brasileiro sem centavos, não decimal — antes "1.500" virava
    // R$ 1,50. Um decimal de verdade com 3 casas ("12.345" = doze vírgula
    // três) não aparece em valor de dinheiro; "0.500" continua decimal.
    s = s.replace(/\./g, "");
  } else {
    s = s.replace(/,/g, "");
  }

  const value = parseFloat(s);
  if (Number.isNaN(value)) return NaN;
  return isNegative ? -value : value;
}

/** Valor do campo TRNAMT de um OFX. O padrão usa ponto decimal sem
 * separador de milhar ("-1500.00"); alguns bancos brasileiros mandam vírgula
 * decimal ("-1500,00"). Com um separador só, ele é sempre o decimal; com
 * mais de um (fora do padrão), cai no parseAmount genérico. */
export function parseOfxAmount(raw: string): number {
  const s = raw.trim();
  if ((s.match(/[.,]/g) ?? []).length <= 1) {
    const value = parseFloat(s.replace(",", "."));
    return Number.isNaN(value) ? NaN : value;
  }
  return parseAmount(s);
}

/** Tenta reconhecer "YYYY-MM-DD", "YYYY/MM/DD", "DD/MM/YYYY" (com "-" ou
 * "/") ou o número de série de data do Excel (dias desde 30/12/1899 — é como
 * uma célula de data chega de um .xlsx). Retorna null se não reconhecer. */
export function parseFlexibleDate(raw: string): string | null {
  const s = raw.trim();

  // Série do Excel: só a faixa ~1954-2119, pra um número qualquer que caiu
  // na coluna errada não virar uma data absurda.
  if (/^\d{5}$/.test(s)) {
    const serial = Number(s);
    if (serial < 20000 || serial > 80000) return null;
    return new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000).toISOString().slice(0, 10);
  }

  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;

  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;

  return null;
}

function decodeOfxEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Extrai as transações de um arquivo OFX (extrato bancário no padrão aberto
 * que praticamente todo banco brasileiro oferece pra exportar). OFX real
 * quase nunca é XML bem-formado (tags sem fechamento é comum, principalmente
 * nas versões mais antigas/SGML) — por isso a extração é via regex em cima
 * de cada bloco <STMTTRN>...</STMTTRN>, não via parser de XML, que quebraria
 * na primeira tag sem fechar.
 */
export function parseOfx(content: string): ParsedTransaction[] {
  const blocks = content.split(/<STMTTRN>/i).slice(1);
  const results: ParsedTransaction[] = [];

  for (const block of blocks) {
    const dateMatch = block.match(/<DTPOSTED>\s*(\d{8})/i);
    const amountMatch = block.match(/<TRNAMT>\s*(-?[\d.,]+)/i);
    if (!dateMatch || !amountMatch) continue;

    const rawDate = dateMatch[1];
    const date = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;

    // TRNAMT no padrão OFX usa ponto como decimal (parseOfxAmount), então
    // "1.500" ali é 1,5 — diferente de um CSV/planilha, onde parseAmount
    // leria como milhar. Comentário original: parseAmount lida com
    // isso do mesmo jeito (sem vírgula, cai no caminho "ponto é decimal").
    const rawAmount = parseOfxAmount(amountMatch[1]);
    if (Number.isNaN(rawAmount)) continue;

    const memoMatch = block.match(/<MEMO>\s*([^\r\n<]+)/i);
    const nameMatch = block.match(/<NAME>\s*([^\r\n<]+)/i);
    const description = decodeOfxEntities((memoMatch?.[1] ?? nameMatch?.[1] ?? "Transação importada").trim());

    results.push({
      date,
      description,
      amount: Math.abs(rawAmount),
      type: rawAmount < 0 ? "expense" : "income",
    });
  }

  return results;
}

/** Quebra uma linha respeitando campos entre aspas (que podem conter o
 * próprio delimitador ou aspas escapadas como ""). */
function splitCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === delimiter && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

/** Exportações de banco/planilha brasileiras costumam usar ";" (porque "," já
 * é o separador decimal) — conta os dois na primeira linha e usa o que
 * aparece mais, em vez de assumir vírgula sempre. */
function detectDelimiter(firstLine: string): string {
  const commaCount = (firstLine.match(/,/g) ?? []).length;
  const semicolonCount = (firstLine.match(/;/g) ?? []).length;
  return semicolonCount > commaCount ? ";" : ",";
}

export interface ParsedCsv {
  headers: string[];
  rows: string[][];
}

export function parseCsv(content: string): ParsedCsv {
  const lines = content.split(/\r\n|\n|\r/).filter(l => l.trim().length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };

  const delimiter = detectDelimiter(lines[0]);
  const [headerLine, ...dataLines] = lines;

  return {
    headers: splitCsvLine(headerLine, delimiter),
    rows: dataLines.map(l => splitCsvLine(l, delimiter)),
  };
}

const DATE_KEYWORDS = ["data", "date", "dt"];
const DESCRIPTION_KEYWORDS = ["descri", "histor", "memo", "detalhe", "lancamento", "lançamento", "title"];
const AMOUNT_KEYWORDS = ["valor", "amount", "value", "montante"];

export function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export interface CsvColumnMapping {
  dateCol: number;
  descCol: number;
  amountCol: number;
}

/** Tenta adivinhar quais colunas são data/descrição/valor pelo nome do
 * cabeçalho. -1 quando não reconhece — a tela de importação sempre deixa o
 * usuário conferir e corrigir manualmente antes de importar, então um
 * palpite errado aqui não importa nenhuma transação sozinho. */
export function guessColumnMapping(headers: string[]): CsvColumnMapping {
  const normalized = headers.map(h => stripAccents(h.toLowerCase()));
  const findCol = (keywords: string[]) => normalized.findIndex(h => keywords.some(k => h.includes(stripAccents(k))));

  return {
    dateCol: findCol(DATE_KEYWORDS),
    descCol: findCol(DESCRIPTION_KEYWORDS),
    amountCol: findCol(AMOUNT_KEYWORDS),
  };
}

/** Aplica um mapeamento de colunas às linhas de um CSV já separado em campos,
 * convertendo cada linha válida numa transação. Linhas com data ou valor que
 * não dá pra interpretar são simplesmente ignoradas (não travam a importação
 * inteira por causa de uma linha de rodapé/total, comum em extratos). */
export function buildTransactionsFromCsv(rows: string[][], mapping: CsvColumnMapping): ParsedTransaction[] {
  const results: ParsedTransaction[] = [];

  for (const row of rows) {
    const rawDate = row[mapping.dateCol];
    const rawAmount = row[mapping.amountCol];
    const rawDesc = row[mapping.descCol];
    if (rawDate === undefined || rawAmount === undefined) continue;

    const date = parseFlexibleDate(rawDate);
    const amount = parseAmount(rawAmount);
    if (!date || Number.isNaN(amount) || amount === 0) continue;

    results.push({
      date,
      description: (rawDesc ?? "").trim() || "Transação importada",
      amount: Math.abs(amount),
      type: amount < 0 ? "expense" : "income",
    });
  }

  return results;
}

// Regras de palpite da forma de pagamento pela descrição do extrato, na
// ordem em que são testadas (a primeira que bater vence). A ordem importa:
// "TRANSFERENCIA PIX" precisa cair em Pix antes da regra de transferência, e
// "PAGAMENTO BOLETO" em boleto antes de qualquer regra genérica.
const PAYMENT_METHOD_RULES: { method: PaymentMethod; pattern: RegExp }[] = [
  { method: "pix", pattern: /\bPIX\b/ },
  { method: "boleto", pattern: /\bBOLETO\b|\bPAG(AMEN)?TO?\.? (DE )?TITULO\b/ },
  { method: "cash", pattern: /\bSAQUE\b/ },
  { method: "transfer", pattern: /\bTED\b|\bDOC\b|\bTRANSF/ },
  { method: "credit", pattern: /\bCOMPRA (NO |COM )?(CARTAO )?(DE )?CREDITO\b|\bCARTAO DE CREDITO\b/ },
  { method: "debit", pattern: /\bCOMPRA (NO |COM )?(CARTAO )?(DE )?DEBITO\b|\bCARTAO DE DEBITO\b|\bDEBITO VISA\b|\bELO DEBITO\b|\bVISA ELECTRON\b|\bMAESTRO\b|\bCOMPRA (COM )?CARTAO\b/ },
];

/**
 * Palpite da forma de pagamento a partir da descrição de uma linha de
 * extrato ("PIX ENVIADO FULANO" -> pix, "COMPRA CARTAO DEB MERCADO" ->
 * débito). null quando nada bate com segurança — melhor deixar "não
 * informado" do que chutar errado. É só uma sugestão: a prévia da importação
 * deixa corrigir linha por linha (ou todas de uma vez) antes de gravar.
 */
export function guessPaymentMethod(description: string): PaymentMethod | null {
  const normalized = stripAccents(description.toUpperCase());
  return PAYMENT_METHOD_RULES.find((rule) => rule.pattern.test(normalized))?.method ?? null;
}

const CARD_INVOICE_PAYMENT = /\b(PAGTO|PGTO|PAGAMENTO|PAG)\.?\s*(DE\s+)?(FATURA|CARTAO(\s+DE)?\s+CREDITO|CARTAO\s+CRED)\b|\bFATURA\s+(DO\s+)?CARTAO\b/;

/**
 * Linha de extrato de conta que é o pagamento da fatura de um cartão de
 * crédito ("Pagto Cartão Crédito", "Pagamento de Fatura"). Não é gasto
 * novo: as compras já são lançadas no cartão, então importar isso como
 * despesa contaria o mesmo dinheiro duas vezes.
 */
export function isCardInvoicePayment(text: string): boolean {
  return CARD_INVOICE_PAYMENT.test(stripAccents(text.toUpperCase()));
}

const REFUND = /\b(ESTORNO|ESTORNAD[AO]|DEVOLUCAO|DEVOLVID[AO]|CANCELAMENTO|CANCELAD[AO]|REEMBOLSO DE COMPRA|CHARGEBACK)\b/;

/**
 * Linha de extrato que é dinheiro de volta de uma compra ("Estorno de
 * Compra", "Devolução", "Cancelamento"). Não é receita: abate a compra
 * original (ou a anula, se o estorno for total).
 */
export function isRefund(text: string): boolean {
  return REFUND.test(stripAccents(text.toUpperCase()));
}

const OWN_TRANSFER = /\b(TRANSF(ERENCIA)?\.? ENTRE CONTAS|MESMA TITULARIDADE|MESMA TIT|TRANSF(ERENCIA)?\.? PROPRIA|CONTA PROPRIA|APLICACAO|APLIC\.?|RESGATE|RESG\.?|POUPANCA|RENDE FACIL|INVEST FACIL|CDB|LCI|LCA|TESOURO DIRETO)\b/;

/**
 * Linha que é dinheiro mudando de lugar entre contas do próprio usuário:
 * transferência entre contas/mesma titularidade, ou aplicação/resgate na
 * poupança e investimentos do banco. Não é gasto nem ganho.
 */
export function isOwnTransfer(text: string): boolean {
  return OWN_TRANSFER.test(stripAccents(text.toUpperCase()));
}
