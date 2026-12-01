import type { PaymentMethod } from "./paymentMethods";
import { isCardInvoicePayment, parseAmount, parseFlexibleDate, stripAccents } from "./importParsers";
import type { ParsedTransaction } from "./importParsers";

/** Saldos que o próprio extrato informa — permitem conferir se a soma das
 * transações lidas fecha com o que o banco diz (nada ficou de fora). */
export interface StatementBalances {
  opening: number;
  closing: number;
}

export interface ProfileResult {
  transactions: ParsedTransaction[];
  balances: StatementBalances | null;
}

/** Um layout de extrato conhecido: reconhecido pelo cabeçalho, lido sem
 * precisar que o usuário diga qual coluna é qual. */
export interface StatementProfile {
  id: string;
  bankName: string;
  detect: (headers: string[]) => boolean;
  parse: (rows: string[][]) => ProfileResult;
}

const MAX_DESCRIPTION_LENGTH = 120;
/** Prefixos de maquininha/intermediador, que não dizem nada sobre a loja. */
const ACQUIRER_PREFIX = /^(MP|MERCPAGO|PAYGO|PAG|PAGS|PG|SUMUP|STONE|IZ|PICPAY|EC|CIELO|REDE)\s?\*\s*/i;
const LOWERCASE_WORDS = new Set(["de", "da", "do", "das", "dos", "e", "com"]);

function normalizeHeader(h: string): string {
  return stripAccents(h).toLowerCase().replace(/[^a-z]/g, "");
}

function titleCase(text: string): string {
  return text
    .toLowerCase()
    .split(" ")
    .map((word, i) => (i > 0 && LOWERCASE_WORDS.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/**
 * Deixa legível o "nome do estabelecimento" que o banco manda, que vem com
 * prefixo de maquininha ("MP*", "PAYGO*"), CPF/CNPJ de quem mandou o Pix,
 * telefone da recarga etc. Tirar documentos e telefone também evita gravar
 * dado pessoal de terceiros na descrição. Retorna "" se não sobrar nada.
 */
export function cleanMerchantName(raw: string): string {
  const cleaned = raw
    .replace(/\(\d{2}\)\s?\d{4,5}-?\d{4}/g, " ") // telefone
    .replace(ACQUIRER_PREFIX, "") // MP*, PAYGO*... (o "DISCORD*" fica: é a loja)
    .replace(/\b\d{2}\.\d{3}\.\d{3}\b/g, " ") // raiz de CNPJ formatada (MEI)
    .replace(/\d{5,}/g, " ") // CPF/CNPJ/código sem formatação
    .replace(/[*_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return titleCase(cleaned).slice(0, MAX_DESCRIPTION_LENGTH);
}

/** "31/10" de um extrato lançado em 2026-11-03 -> "2026-10-31". Se o mês do
 * detalhe for depois do mês do lançamento, a compra foi no ano anterior
 * (compra em 31/12 que só entra na conta em 02/01). */
function resolveDayMonth(dayMonth: string, postedDate: string): string {
  const [day, month] = dayMonth.split("/");
  const postedYear = Number(postedDate.slice(0, 4));
  const postedMonth = Number(postedDate.slice(5, 7));
  const year = Number(month) > postedMonth ? postedYear - 1 : postedYear;
  return `${year}-${month}-${day}`;
}

function bbPaymentMethod(entryType: string): PaymentMethod | null {
  // Pagamento de fatura não é compra: a forma de pagamento "débito" que o
  // "CARTAO" abaixo daria estaria errada.
  if (isCardInvoicePayment(entryType)) return null;
  const t = stripAccents(entryType).toUpperCase();
  if (t.includes("PIX")) return "pix";
  if (t.includes("BOLETO") || t.includes("TITULO")) return "boleto";
  if (t.includes("SAQUE")) return "cash";
  if (t.includes("TED") || t.includes("DOC") || t.includes("TRANSF")) return "transfer";
  // Conta corrente: compra no cartão aqui é sempre débito (crédito cai na
  // fatura, não no extrato da conta). O IOF de compra no exterior acompanha.
  if (t.includes("CARTAO")) return "debit";
  return null;
}

/** Descrição final de uma linha: o estabelecimento/pessoa, ou o tipo do
 * lançamento quando não há nome. Pagamento de fatura ganha o prefixo — só
 * "Cartao Ourocard" na lista não diria o que foi. */
function describe(entryType: string, merchant: string): string {
  const entry = entryType.trim();
  if (isCardInvoicePayment(entry)) return merchant ? `Pagamento de fatura · ${merchant}` : "Pagamento de fatura";
  return merchant || entry || "Transação importada";
}

/**
 * Extrato de conta corrente do Banco do Brasil (exportação em .xlsx/.csv
 * pelo app ou internet banking). Colunas: Data | Lançamento | Detalhes |
 * N° documento | Valor | Tipo Lançamento. Particularidades tratadas:
 * - linhas de saldo ("Saldo Anterior", "Saldo do dia", "S A L D O") não são
 *   transação — viram os saldos de conferência;
 * - "Detalhes" começa com "DD/MM HH:MM", a data real da compra (a coluna
 *   Data é quando o banco lançou, até 3 dias depois num fim de semana);
 * - o tipo do lançamento já diz a forma de pagamento.
 */
const bancoDoBrasil: StatementProfile = {
  id: "bb-conta-corrente",
  bankName: "Banco do Brasil",
  detect: (headers) => {
    const h = headers.map(normalizeHeader);
    return h[0] === "data" && h[1] === "lancamento" && h[2] === "detalhes" && h[4] === "valor";
  },
  parse: (rows) => {
    const transactions: ParsedTransaction[] = [];
    let opening: number | null = null;
    let closing: number | null = null;
    // O IOF de compra no exterior vem numa linha à parte, sem detalhes, mas
    // com o MESMO número de documento da compra — dá pra dizer de qual compra
    // ele é (e a categoria acompanha a da compra).
    const merchantByDocument = new Map<string, string>();
    for (const [, , details = "", doc = ""] of rows) {
      const name = cleanMerchantName(details.replace(/^\d{2}\/\d{2}\s+\d{2}:\d{2}\s*/, ""));
      if (doc.trim() && name) merchantByDocument.set(doc.trim(), name);
    }

    for (const row of rows) {
      const [rawDate = "", entryType = "", details = "", doc = "", rawAmount = ""] = row;
      const postedDate = parseFlexibleDate(rawDate);
      const amount = parseAmount(rawAmount);
      if (!postedDate || Number.isNaN(amount)) continue;

      const entryKey = stripAccents(entryType).toUpperCase().replace(/\s/g, "");
      if (entryKey === "SALDOANTERIOR") {
        opening = amount;
        continue;
      }
      if (entryKey === "SALDO") {
        closing = amount;
        continue;
      }
      if (entryKey.startsWith("SALDO") || amount === 0) continue;

      const detailMatch = details.match(/^(\d{2}\/\d{2})\s+\d{2}:\d{2}\s*(.*)$/);
      const date = detailMatch ? resolveDayMonth(detailMatch[1], postedDate) : postedDate;
      let merchant = cleanMerchantName(detailMatch ? detailMatch[2] : details);
      const linkedPurchase = merchantByDocument.get(doc.trim());
      if (!merchant && entryKey.startsWith("IOF") && linkedPurchase) merchant = `IOF · ${linkedPurchase}`;

      transactions.push({
        date,
        postedDate: date === postedDate ? undefined : postedDate,
        description: describe(entryType, merchant),
        amount: Math.abs(amount),
        type: amount < 0 ? "expense" : "income",
        paymentMethod: bbPaymentMethod(entryType),
        rawText: `${entryType} ${details}`.trim(),
      });
    }

    return {
      transactions,
      balances: opening !== null && closing !== null ? { opening, closing } : null,
    };
  },
};

const PROFILES: StatementProfile[] = [bancoDoBrasil];

export function detectStatementProfile(headers: string[]): StatementProfile | null {
  return PROFILES.find((p) => p.detect(headers)) ?? null;
}

/** Diferença (em reais) entre o saldo final informado e saldo inicial +
 * transações lidas. 0 = o extrato fecha: nada ficou de fora da leitura. */
export function reconciliationGap(transactions: ParsedTransaction[], balances: StatementBalances): number {
  const net = transactions.reduce((sum, t) => sum + (t.type === "income" ? t.amount : -t.amount), 0);
  return Math.round((balances.closing - balances.opening - net) * 100) / 100;
}
