import type { Category, Transaction, TransactionType } from "../app/context/FinanceContext";
import { getInvoicePeriod, summarizeInvoice } from "./cards";
import type { Card, InvoicePayment } from "./cards";
import { guessPaymentMethod, isCardInvoicePayment, stripAccents } from "./importParsers";
import type { PaymentMethod } from "./paymentMethods";
import type { ParsedTransaction } from "./importParsers";

/** De onde veio a categoria sugerida — a prévia mostra isso pro usuário
 * saber o quanto confiar. */
export type SuggestionSource = "history" | "keyword" | "fallback";

export interface CategorySuggestion {
  categoryId: string;
  source: SuggestionSource;
}

/** Chave de comparação de "mesmo estabelecimento": sem acento, sem número,
 * sem pontuação. "Uni Acai Odorindo" e "UNI ACAI ODORINDO 2" batem. */
export function merchantKey(description: string): string {
  return stripAccents(description)
    .toUpperCase()
    .replace(/[^A-Z ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function historyKey(type: TransactionType, description: string): string {
  return `${type}|${merchantKey(description)}`;
}

/**
 * Aprende com o que o usuário já lançou: para cada estabelecimento (por
 * tipo), a categoria usada mais vezes — empate fica com a mais recente.
 * É o que faz a importação do mês seguinte já vir categorizada sozinha:
 * corrigiu "Uni Acai" pra Alimentação uma vez, nas próximas já vem certo.
 * Partes de compra dividida ficam de fora (a categoria de uma parte não
 * representa a compra inteira).
 */
export function buildCategoryHistory(transactions: Transaction[]): Map<string, string> {
  const counts = new Map<string, Map<string, { count: number; lastDate: string }>>();
  for (const t of transactions) {
    if (t.split_group_id) continue;
    const key = historyKey(t.type, t.description);
    if (!merchantKey(t.description)) continue;
    const byCategory = counts.get(key) ?? new Map();
    const entry = byCategory.get(t.category) ?? { count: 0, lastDate: "" };
    entry.count += 1;
    if (t.date > entry.lastDate) entry.lastDate = t.date;
    byCategory.set(t.category, entry);
    counts.set(key, byCategory);
  }

  const history = new Map<string, string>();
  for (const [key, byCategory] of counts) {
    const [best] = [...byCategory.entries()].sort(
      ([, a], [, b]) => b.count - a.count || b.lastDate.localeCompare(a.lastDate),
    );
    history.set(key, best[0]);
  }
  return history;
}

// Palavras-chave -> NOME da categoria padrão (não o id: o usuário pode ter
// apagado/recriado a categoria; casando por nome a regra continua valendo).
// Só para despesas; testadas em ordem, a primeira que bater vence — por isso
// Compras vem antes de Alimentação ("MERCADOLIVRE" não é supermercado).
const KEYWORD_RULES: { category: string; pattern: RegExp }[] = [
  // Assinaturas e Contas não estão entre as categorias padrão: as regras só
  // valem pra quem criou uma categoria com esse nome (senão caem em Lazer/
  // Moradia, mais abaixo).
  { category: "assinaturas", pattern: /NETFLIX|SPOTIFY|DEEZER|DISNEY|PRIME VIDEO|AMAZON PRIME|HBO|GLOBOPLAY|YOUTUBE|DISCORD|NITRO|ICLOUD|APPLE COM|GOOGLE ONE|CHATGPT|OPENAI|DLOCAL|ASSINATURA|MENSALIDADE/ },
  { category: "contas", pattern: /ENERGIA|ELETRIC|SABESP|SANEAMENTO|AGUA |GAS |INTERNET|TELEFONE|VIVO|CLARO|\bTIM\b|\bOI\b|CONDOMIN/ },
  { category: "compras", pattern: /SHOP|MAGAZ|AMAZON|MERCADOLIVRE|MERCADO LIVRE|SHEIN|SHOPEE|ALIEXPRESS|LOJA|BRINQUEDO|RENNER|RIACHUELO|\bC A\b|CENTAURO|DECATHLON/ },
  { category: "alimentacao", pattern: /ACAI|PASTEL|BURG|LANCH|PIZZ|RESTAUR|CANTINA|CATINA|PADARIA|PANIFIC|MERCADO|SUPERMERC|ATACAD|IFOOD|RAPPI|FRUT|HORTI|ACOUGUE|SORVET|CAFE|DOCES|BAR |CHURRAS|CHURRO|SUSHI|ADEGA|EMPORIO/ },
  { category: "transporte", pattern: /UBER|\b99\b|99APP|CABIFY|POSTO|COMBUST|IPIRANGA|SHELL|PETROBRAS|ESTACIONA|PEDAGIO|SEM PARAR|CONECTCAR|BILHETE|METRO|ONIBUS/ },
  { category: "saude", pattern: /FARMA|DROGA|HOSPITAL|CLINICA|LABORAT|ODONTO|MEDIC|UNIMED|PSICO/ },
  { category: "lazer", pattern: /INGRESSO|CINEMA|CINE |DISCORD|NETFLIX|SPOTIFY|DISNEY|PRIME VIDEO|HBO|MAX |YOUTUBE|STEAM|PLAYSTATION|XBOX|NINTENDO|TWITCH|SYMPLA|EVENTIM|SHOW|PLAY CENTER|KID PLAY|PARQUE|\bPARK\b/ },
  { category: "educacao", pattern: /ESCOLA|FACULDADE|UNIVERSI|CURSO|UDEMY|ALURA|LIVRARIA|PAPELARIA/ },
  { category: "moradia", pattern: /ALUGUEL|CONDOMIN|ENERGIA|ELETRIC|SABESP|SANEAMENTO|AGUA |GAS |INTERNET|TELEFONE|VIVO|CLARO|\bTIM\b|\bOI\b/ },
  { category: "investimentos", pattern: /APLICACAO|CDB|TESOURO|CORRETORA|INVEST/ },
];
const INCOME_KEYWORD_RULES: { category: string; pattern: RegExp }[] = [
  { category: "salario", pattern: /SALARIO|PROVENTO|FOLHA|PAGTO SAL/ },
  { category: "investimentos", pattern: /RENDIMENTO|RESGATE|DIVIDENDO|JUROS/ },
];

function normalizeName(name: string): string {
  return stripAccents(name).toLowerCase().trim();
}

/**
 * Categoria sugerida pra uma linha do extrato, em ordem de confiança:
 * 1. histórico do próprio usuário (mesmo estabelecimento já categorizado);
 * 2. palavra-chave conhecida (UBER -> Transporte), se a categoria existir;
 * 3. "Outros" (ou a primeira categoria, se nem essa existir).
 */
export function suggestCategory(
  parsed: ParsedTransaction,
  categories: Category[],
  history: Map<string, string>,
): CategorySuggestion {
  const categoryIds = new Set(categories.map((c) => c.id));
  const learned = history.get(historyKey(parsed.type, parsed.description));
  if (learned && categoryIds.has(learned)) return { categoryId: learned, source: "history" };

  const byName = new Map(categories.map((c) => [normalizeName(c.name), c.id]));
  const text = ` ${merchantKey(parsed.description)} `;
  const rules = parsed.type === "income" ? INCOME_KEYWORD_RULES : KEYWORD_RULES;
  for (const rule of rules) {
    const categoryId = byName.get(rule.category);
    if (categoryId && rule.pattern.test(text)) return { categoryId, source: "keyword" };
  }

  return { categoryId: byName.get("outros") ?? categories[0]?.id ?? "", source: "fallback" };
}

/**
 * Marca quais linhas do extrato já parecem estar lançadas: mesmo tipo,
 * mesmo valor (ao centavo) e mesma data — a da compra ou a do lançamento no
 * banco, já que quem lança à mão pode ter usado qualquer uma das duas.
 * Cada transação existente "casa" com no máximo UMA linha: dois cafés de
 * R$ 5 no mesmo dia, com um só lançado, deixam o segundo livre pra importar.
 */
export function findDuplicates(parsed: ParsedTransaction[], existing: Transaction[]): boolean[] {
  const pool = new Map<string, number>();
  const keyOf = (type: TransactionType, date: string, amount: number) => `${type}|${date}|${Math.round(amount * 100)}`;
  for (const t of existing) {
    const key = keyOf(t.type, t.date, t.amount);
    pool.set(key, (pool.get(key) ?? 0) + 1);
  }

  return parsed.map((p) => {
    for (const date of [p.date, p.postedDate]) {
      if (!date) continue;
      const key = keyOf(p.type, date, p.amount);
      const available = pool.get(key) ?? 0;
      if (available > 0) {
        pool.set(key, available - 1);
        return true;
      }
    }
    return false;
  });
}

/** Onde registrar uma linha de pagamento de fatura: cartão + fatura. */
export interface InvoicePaymentTarget {
  cardId: string;
  invoiceMonth: string;
}

function monthOffset(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

/**
 * Palpite de qual fatura um pagamento de `amount` feito em `paidAt` quitou:
 * 1. uma fatura em aberto (de qualquer cartão) com exatamente esse valor
 *    restante — o caso típico de pagar a fatura inteira;
 * 2. senão, a fatura com vencimento mais próximo da data do pagamento, do
 *    único cartão (ou do primeiro, se houver vários — o usuário confere).
 * null quando não há cartão cadastrado.
 */
export function suggestInvoiceTarget(
  amount: number,
  paidAt: string,
  cards: Card[],
  transactions: Transaction[],
  payments: InvoicePayment[],
): InvoicePaymentTarget | null {
  if (cards.length === 0) return null;
  const paidMonth = paidAt.slice(0, 7);
  const candidateMonths = [-1, 0, 1].map((d) => monthOffset(paidMonth, d));

  for (const card of cards) {
    for (const invoiceMonth of candidateMonths) {
      const invoice = summarizeInvoice(card, invoiceMonth, transactions, payments, paidAt);
      if (invoice.remaining > 0 && Math.abs(invoice.remaining - amount) < 0.005) return { cardId: card.id, invoiceMonth };
    }
  }

  const card = cards[0];
  const nearest = candidateMonths
    .map((invoiceMonth) => ({ invoiceMonth, distance: daysBetween(getInvoicePeriod(invoiceMonth, card.closingDay, card.dueDay).dueDate, paidAt) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return { cardId: card.id, invoiceMonth: nearest.invoiceMonth };
}

/** Pagamento de fatura já registrado no mesmo cartão, com o mesmo valor e
 * até 3 dias de diferença (quem registra à mão costuma usar a data em que
 * mandou pagar, não a que o banco debitou) — o mesmo extrato importado duas
 * vezes não pode pagar a fatura duas vezes. */
export function isDuplicatePayment(amount: number, paidAt: string, cardId: string, payments: InvoicePayment[]): boolean {
  return payments.some((p) => p.cardId === cardId && Math.abs(p.amount - amount) < 0.005 && daysBetween(p.paidAt, paidAt) <= 3);
}

/** Uma linha da prévia de importação, já com todas as sugestões aplicadas. */
export interface ImportRow extends ParsedTransaction {
  categoryId: string;
  /** De onde veio a categoria; null depois que o usuário escolheu à mão. */
  categorySource: SuggestionSource | null;
  paymentMethod: PaymentMethod | null;
  /** O texto do banco diz que é pagamento de fatura de cartão. */
  looksLikeInvoicePayment: boolean;
  /** "invoicePayment" = vira pagamento de fatura do cartão, não despesa. */
  kind: "transaction" | "invoicePayment";
  invoiceTarget: InvoicePaymentTarget | null;
  /** Bate com uma transação já gravada (ver findDuplicates). */
  duplicateTransaction: boolean;
  /** Data depois de hoje: lançamento agendado/futuro que o banco listou. */
  isFuture: boolean;
  include: boolean;
}

export interface ImportContext {
  categories: Category[];
  /** Tudo o que o usuário tem carregado — base do histórico de categorias. */
  history: Map<string, string>;
  /** Transações já gravadas no período do extrato (direto do banco). */
  existingInRange: Transaction[];
  /** Transações carregadas, usadas pra calcular faturas em aberto. */
  transactions: Transaction[];
  cards: Card[];
  invoicePayments: InvoicePayment[];
  today: string;
}

/** Se a linha (do jeito que está agora) já existe — como transação ou, se
 * for pagamento de fatura, como pagamento já registrado. */
export function isRowDuplicate(row: ImportRow, payments: InvoicePayment[]): boolean {
  if (row.kind === "invoicePayment") {
    return row.invoiceTarget !== null && isDuplicatePayment(row.amount, row.date, row.invoiceTarget.cardId, payments);
  }
  return row.duplicateTransaction;
}

/** Quem não tem cartão cadastrado mas lança compras como "crédito" já tem
 * os gastos do cartão no app — o pagamento da fatura seria gasto em dobro. */
function tracksCreditPurchases(transactions: Transaction[], today: string): boolean {
  return transactions.some((t) => t.payment_method === "credit" && daysBetween(t.date, today) <= 120);
}

/**
 * Monta a prévia: categoria sugerida, forma de pagamento, duplicatas,
 * lançamentos futuros e pagamentos de fatura. Regras de "vem marcado ou
 * não" (o usuário pode mudar qualquer uma na prévia):
 * - duplicata ou data futura: desmarcada;
 * - pagamento de fatura com cartão cadastrado: vira pagamento da fatura
 *   (abate a fatura, não entra como gasto);
 * - pagamento de fatura sem cartão: vira despesa comum — a não ser que o
 *   usuário já lance compras no crédito, aí vem desmarcada (seria dobrado).
 */
export function buildImportRows(parsed: ParsedTransaction[], ctx: ImportContext): ImportRow[] {
  const duplicates = findDuplicates(parsed, ctx.existingInRange);
  const creditTracked = tracksCreditPurchases(ctx.transactions, ctx.today);

  return parsed.map((p, i) => {
    const looksLikeInvoicePayment = p.type === "expense" && isCardInvoicePayment(p.rawText ?? p.description);
    const invoiceTarget = looksLikeInvoicePayment
      ? suggestInvoiceTarget(p.amount, p.date, ctx.cards, ctx.transactions, ctx.invoicePayments)
      : null;
    const { categoryId, source } = suggestCategory(p, ctx.categories, ctx.history);

    const row: ImportRow = {
      ...p,
      categoryId,
      categorySource: source,
      paymentMethod: p.paymentMethod !== undefined ? p.paymentMethod : guessPaymentMethod(p.description),
      looksLikeInvoicePayment,
      kind: invoiceTarget ? "invoicePayment" : "transaction",
      invoiceTarget,
      duplicateTransaction: duplicates[i],
      isFuture: p.date > ctx.today,
      include: true,
    };
    const doubleCounted = looksLikeInvoicePayment && !invoiceTarget && creditTracked;
    row.include = !isRowDuplicate(row, ctx.invoicePayments) && !row.isFuture && !doubleCounted;
    return row;
  });
}

/**
 * Re-checagem na hora de gravar, contra o banco de novo: se uma linha
 * marcada estava livre na prévia mas agora já existe (importada em outra
 * aba, lançada em outro aparelho enquanto o usuário revisava), devolve o
 * índice dela. Linha que o usuário marcou sabendo que era duplicata não
 * conta: essa decisão já foi dele.
 */
export function findNewDuplicates(
  rows: ImportRow[],
  freshExisting: Transaction[],
  previewPayments: InvoicePayment[],
  freshPayments: InvoicePayment[],
): number[] {
  const freshTransactionDuplicates = findDuplicates(rows, freshExisting);
  return rows.flatMap((row, i) => {
    if (!row.include) return [];
    const wasDuplicate = isRowDuplicate(row, previewPayments);
    const isDuplicateNow = row.kind === "invoicePayment"
      ? isRowDuplicate(row, freshPayments)
      : freshTransactionDuplicates[i];
    return isDuplicateNow && !wasDuplicate ? [i] : [];
  });
}
