import type { Category, Transaction, TransactionType } from "../app/context/FinanceContext";
import { getInvoicePeriod, summarizeInvoice } from "./cards";
import type { Card, InvoicePayment } from "./cards";
import { guessPaymentMethod, isCardInvoicePayment, isOwnTransfer, isRefund, stripAccents } from "./importParsers";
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

/** O que a importação lembra de um estabelecimento. */
export interface MemoryEntry {
  categoryId: string;
  /** Nome que o usuário deu (ex: "Salgado almoço" pra "Manoel Marcos
   * Rodrig"); null quando é o próprio nome do banco. */
  description: string | null;
}

/**
 * Aprende com o que o usuário já lançou: para cada estabelecimento (por
 * tipo), a categoria usada mais vezes — empate fica com a mais recente — e o
 * nome mais recente que ele deu. A chave é o nome como veio do banco
 * (bank_description) quando a transação foi importada, senão a descrição.
 * É o que faz o mês seguinte vir pronto: "Manoel Marcos Rodrig" renomeado
 * pra "Salgado almoço" em Alimentação uma vez, nas próximas já vem assim.
 * Partes de compra dividida ficam de fora (a categoria de uma parte não
 * representa a compra inteira).
 */
export function buildImportMemory(transactions: Transaction[]): Map<string, MemoryEntry> {
  const stats = new Map<string, { categories: Map<string, { count: number; lastDate: string }>; lastName: string; lastNameDate: string }>();
  for (const t of transactions) {
    if (t.split_group_id) continue;
    const source = t.bank_description || t.description;
    if (!merchantKey(source)) continue;
    const key = historyKey(t.type, source);
    const entry = stats.get(key) ?? { categories: new Map(), lastName: t.description, lastNameDate: "" };
    const byCategory = entry.categories.get(t.category) ?? { count: 0, lastDate: "" };
    byCategory.count += 1;
    if (t.date > byCategory.lastDate) byCategory.lastDate = t.date;
    entry.categories.set(t.category, byCategory);
    if (t.date >= entry.lastNameDate) {
      entry.lastName = t.description;
      entry.lastNameDate = t.date;
    }
    stats.set(key, entry);
  }

  const memory = new Map<string, MemoryEntry>();
  for (const [key, { categories, lastName }] of stats) {
    const [best] = [...categories.entries()].sort(
      ([, a], [, b]) => b.count - a.count || b.lastDate.localeCompare(a.lastDate),
    );
    const renamed = merchantKey(lastName) !== key.slice(key.indexOf("|") + 1);
    memory.set(key, { categoryId: best[0], description: renamed ? lastName : null });
  }
  return memory;
}

/** Nome lembrado pra esse estabelecimento, se o usuário já tiver renomeado. */
export function rememberedName(parsed: ParsedTransaction, memory: Map<string, MemoryEntry>): string | null {
  return memory.get(historyKey(parsed.type, parsed.description))?.description ?? null;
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
  memory: Map<string, MemoryEntry>,
): CategorySuggestion {
  const categoryIds = new Set(categories.map((c) => c.id));
  const learned = memory.get(historyKey(parsed.type, parsed.description))?.categoryId;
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
 * Impressão digital de cada linha do extrato: data|tipo|centavos|
 * estabelecimento (do texto original do banco), com "#2", "#3"... quando a
 * mesma linha se repete no arquivo (dois cafés iguais no mesmo dia). Fica
 * gravada em import_refs da transação importada — é o jeito exato de saber
 * que a linha já entrou, mesmo depois de o usuário renomear, recategorizar ou
 * o valor mudar por um reembolso abatido.
 */
export function importFingerprints(parsed: ParsedTransaction[]): string[] {
  const seen = new Map<string, number>();
  return parsed.map((p) => {
    const base = `${p.date}|${p.type}|${Math.round(p.amount * 100)}|${merchantKey(p.rawText ?? p.description)}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}#${count}`;
  });
}

/**
 * Quais linhas do extrato já estão lançadas:
 * 1. pela impressão digital (import_refs das transações, ou as linhas
 *    tratadas sem virar transação — compra + estorno total) — exato, vale
 *    pra tudo o que já foi importado antes;
 * 2. senão, pela regra de quem lançou à mão: mesmo tipo, mesmo valor (ao
 *    centavo) e mesma data — a da compra ou a do lançamento no banco. Só
 *    transações SEM import_refs entram aqui (as importadas já se sabe
 *    exatamente quais linhas representam), e cada uma casa com no máximo uma
 *    linha: dois cafés de R$ 5 no mesmo dia, com um só lançado, deixam o
 *    segundo livre.
 */
export function findDuplicates(
  parsed: ParsedTransaction[],
  existing: Transaction[],
  fingerprints = importFingerprints(parsed),
  handledRefs: ReadonlySet<string> = new Set(),
): boolean[] {
  const knownRefs = new Set([...existing.flatMap((t) => t.import_refs ?? []), ...handledRefs]);
  const pool = new Map<string, number>();
  const keyOf = (type: TransactionType, date: string, amount: number) => `${type}|${date}|${Math.round(amount * 100)}`;
  for (const t of existing) {
    if (t.import_refs?.length) continue;
    const key = keyOf(t.type, t.date, t.amount);
    pool.set(key, (pool.get(key) ?? 0) + 1);
  }

  return parsed.map((p, i) => {
    if (knownRefs.has(fingerprints[i])) return true;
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
  /** Estável durante a prévia (é o índice original) — reembolsos apontam
   * pra linhas por ele, e linhas saem da lista depois de gravadas. */
  id: string;
  fingerprint: string;
  /** Nome como veio do banco (já limpo). `description` é o que vai ser
   * gravado — pode ser o lembrado ou o que o usuário digitou. */
  bankDescription: string;
  /** "history" = nome lembrado de um mês anterior; "user" = editado agora. */
  nameSource: "bank" | "history" | "user";
  categoryId: string;
  /** De onde veio a categoria; null depois que o usuário escolheu à mão. */
  categorySource: SuggestionSource | null;
  paymentMethod: PaymentMethod | null;
  /** O texto do banco diz que é pagamento de fatura de cartão. */
  looksLikeInvoicePayment: boolean;
  /** O texto do banco diz que é estorno/devolução de compra. */
  looksLikeRefund: boolean;
  /** Por que veio como transferência: pelo texto do banco ("entre contas",
   * "aplicação"...) ou por ser um nome que o usuário já marcou como conta
   * dele. null = não veio como transferência sozinha. */
  transferSource: "text" | "name" | null;
  /** "invoicePayment" = abate a fatura do cartão; "reimbursement" = abate
   * uma despesa (Pix do amigo pagando a parte dele); "refund" = estorno de
   * uma compra (abate, ou anula se for o valor todo); "transfer" =
   * dinheiro mudando de conta do próprio usuário (não é gasto nem ganho).
   * Nenhum vira transação própria. */
  kind: "transaction" | "invoicePayment" | "reimbursement" | "refund" | "transfer";
  invoiceTarget: InvoicePaymentTarget | null;
  /** Despesa que esta linha abate (reembolso ou estorno). */
  reimbursementTarget: ReimbursementTarget | null;
  /** Bate com uma transação já gravada (ver findDuplicates). */
  duplicateTransaction: boolean;
  /** Data depois de hoje: lançamento agendado/futuro que o banco listou. */
  isFuture: boolean;
  include: boolean;
}

/** Despesa que um reembolso abate: outra linha deste extrato ou uma
 * transação já gravada (ex: compra do mês passado). */
export type ReimbursementTarget = { kind: "row"; rowId: string } | { kind: "transaction"; transactionId: string };

export interface ImportContext {
  categories: Category[];
  /** O que se aprendeu com as transações do usuário (buildImportMemory). */
  memory: Map<string, MemoryEntry>;
  /** Transações já gravadas no período do extrato ou com alguma das
   * impressões digitais dele (direto do banco). */
  existing: Transaction[];
  /** Transações carregadas, usadas pra calcular faturas em aberto. */
  transactions: Transaction[];
  cards: Card[];
  invoicePayments: InvoicePayment[];
  /** Linhas tratadas sem virar transação (tabela import_handled_refs). */
  handledRefs?: ReadonlySet<string>;
  /** Nomes (merchantKey) que o usuário já marcou como contas dele. */
  ownAccountNames?: readonly string[];
  today: string;
}

/** Se a linha (do jeito que está agora) já existe — como transação ou, se
 * for pagamento de fatura, como pagamento já registrado. */
export function isRowDuplicate(row: ImportRow, payments: InvoicePayment[]): boolean {
  if (row.kind === "invoicePayment") {
    return row.duplicateTransaction || (row.invoiceTarget !== null && isDuplicatePayment(row.amount, row.date, row.invoiceTarget.cardId, payments));
  }
  return row.duplicateTransaction;
}

/** Quem não tem cartão cadastrado mas lança compras como "crédito" já tem
 * os gastos do cartão no app — o pagamento da fatura seria gasto em dobro. */
function tracksCreditPurchases(transactions: Transaction[], today: string): boolean {
  return transactions.some((t) => t.payment_method === "credit" && daysBetween(t.date, today) <= 120);
}

/**
 * Monta a prévia: nome e categoria lembrados (ou sugeridos), forma de
 * pagamento, duplicatas, lançamentos futuros e pagamentos de fatura. Regras
 * de "vem marcado ou não" (o usuário pode mudar qualquer uma na prévia):
 * - duplicata ou data futura: desmarcada;
 * - pagamento de fatura com cartão cadastrado: vira pagamento da fatura
 *   (abate a fatura, não entra como gasto);
 * - pagamento de fatura sem cartão: vira despesa comum — a não ser que o
 *   usuário já lance compras no crédito, aí vem desmarcada (seria dobrado).
 * Reembolso nunca é automático: só o usuário sabe que o Pix do amigo é a
 * parte dele de uma compra.
 */
export function buildImportRows(parsed: ParsedTransaction[], ctx: ImportContext): ImportRow[] {
  const fingerprints = importFingerprints(parsed);
  const duplicates = findDuplicates(parsed, ctx.existing, fingerprints, ctx.handledRefs);
  const creditTracked = tracksCreditPurchases(ctx.transactions, ctx.today);

  const rows = parsed.map((p, i) => {
    const looksLikeInvoicePayment = p.type === "expense" && isCardInvoicePayment(p.rawText ?? p.description);
    const invoiceTarget = looksLikeInvoicePayment
      ? suggestInvoiceTarget(p.amount, p.date, ctx.cards, ctx.transactions, ctx.invoicePayments)
      : null;
    const { categoryId, source } = suggestCategory(p, ctx.categories, ctx.memory);
    const remembered = rememberedName(p, ctx.memory);

    const row: ImportRow = {
      ...p,
      id: String(i),
      fingerprint: fingerprints[i],
      bankDescription: p.description,
      description: remembered ?? p.description,
      nameSource: remembered ? "history" : "bank",
      categoryId,
      categorySource: source,
      paymentMethod: p.paymentMethod !== undefined ? p.paymentMethod : guessPaymentMethod(p.description),
      looksLikeInvoicePayment,
      looksLikeRefund: p.type === "income" && isRefund(p.rawText ?? p.description),
      transferSource: null,
      kind: invoiceTarget ? "invoicePayment" : "transaction",
      invoiceTarget,
      reimbursementTarget: null,
      duplicateTransaction: duplicates[i],
      isFuture: p.date > ctx.today,
      include: true,
    };
    const doubleCounted = looksLikeInvoicePayment && !invoiceTarget && creditTracked;
    row.include = !isRowDuplicate(row, ctx.invoicePayments) && !row.isFuture && !doubleCounted;
    return row;
  });

  // Transferências entre contas próprias: pelo texto do banco, ou por um
  // nome que o usuário já marcou como conta dele. Pagamento de fatura e
  // estorno têm prioridade (texto mais específico).
  const ownNames = new Set(ctx.ownAccountNames ?? []);
  const withTransfers = rows.map((row): ImportRow => {
    if (row.kind !== "transaction" || row.looksLikeInvoicePayment || row.looksLikeRefund) return row;
    const transferSource = isOwnTransfer(row.rawText ?? row.bankDescription)
      ? "text"
      : ownNames.has(merchantKey(row.bankDescription)) ? "name" : null;
    return transferSource ? { ...row, kind: "transfer", transferSource } : row;
  });

  // Estornos: com as linhas prontas dá pra achar a compra original (pode
  // estar neste extrato). Sem compra encontrada, a linha fica como receita
  // e a prévia avisa — o usuário decide.
  return withTransfers.map((row) => {
    if (!row.looksLikeRefund) return row;
    const target = refundOptions(row, withTransfers, ctx.transactions).find((o) => o.sameMerchant)?.target ?? null;
    return target ? { ...row, kind: "refund" as const, reimbursementTarget: target } : row;
  });
}

/**
 * Re-checagem na hora de gravar, contra o banco de novo: se uma linha
 * marcada estava livre na prévia mas agora já existe (importada em outra
 * aba, lançada em outro aparelho enquanto o usuário revisava), devolve o id
 * dela. Linha que o usuário marcou sabendo que era duplicata não conta:
 * essa decisão já foi dele.
 */
export function findNewDuplicates(
  rows: ImportRow[],
  freshExisting: Transaction[],
  previewPayments: InvoicePayment[],
  freshPayments: InvoicePayment[],
  freshHandledRefs: ReadonlySet<string> = new Set(),
): string[] {
  const freshTransactionDuplicates = findDuplicates(rows, freshExisting, rows.map((r) => r.fingerprint), freshHandledRefs);
  return rows.flatMap((row, i) => {
    if (!row.include) return [];
    const wasDuplicate = isRowDuplicate(row, previewPayments);
    const isDuplicateNow = freshTransactionDuplicates[i] || (row.kind === "invoicePayment" && isRowDuplicate(row, freshPayments));
    return isDuplicateNow && !wasDuplicate ? [row.id] : [];
  });
}

/** Uma despesa que pode receber um reembolso, pra lista de escolha. */
export interface ReimbursementOption {
  target: ReimbursementTarget;
  description: string;
  date: string;
  amount: number;
  /** Mesmo estabelecimento da linha (pelo nome do banco). */
  sameMerchant: boolean;
}

const REIMBURSEMENT_WINDOW_DAYS = 60;

/**
 * Despesas que um reembolso recebido em `row.date` pode estar pagando: as
 * deste extrato e as já gravadas, de até 60 dias antes (o amigo pode pagar
 * a parte dele semanas depois) até a data do reembolso, com valor maior que
 * o reembolso. Da mais próxima pra mais distante. Partes de compra
 * dividida ficam de fora (o valor de uma parte não é a compra).
 */
export function reimbursementOptions(row: ImportRow, rows: ImportRow[], transactions: Transaction[]): ReimbursementOption[] {
  return offsetOptions(row, rows, transactions, REIMBURSEMENT_WINDOW_DAYS, false)
    .sort((a, b) => b.date.localeCompare(a.date));
}

const REFUND_WINDOW_DAYS = 120;

/**
 * Compras que um estorno recebido em `row.date` pode estar devolvendo: de
 * até 120 dias antes (devolução de loja demora), com valor IGUAL ou maior
 * (estorno total é o caso comum). Ordem de preferência: mesmo
 * estabelecimento com o valor exato, mesmo estabelecimento, e o resto (da
 * mais recente pra mais antiga).
 */
export function refundOptions(row: ImportRow, rows: ImportRow[], transactions: Transaction[]): ReimbursementOption[] {
  const rank = (o: ReimbursementOption) => (o.sameMerchant ? (Math.abs(o.amount - row.amount) < 0.005 ? 0 : 1) : 2);
  return offsetOptions(row, rows, transactions, REFUND_WINDOW_DAYS, true)
    .sort((a, b) => rank(a) - rank(b) || b.date.localeCompare(a.date));
}

/** Opções da prévia pra uma linha de reembolso ou estorno. */
export function offsetOptionsFor(row: ImportRow, rows: ImportRow[], transactions: Transaction[]): ReimbursementOption[] {
  return row.kind === "refund" ? refundOptions(row, rows, transactions) : reimbursementOptions(row, rows, transactions);
}

function offsetOptions(row: ImportRow, rows: ImportRow[], transactions: Transaction[], windowDays: number, allowEqual: boolean): ReimbursementOption[] {
  const inWindow = (date: string) => date <= row.date && daysBetween(date, row.date) <= windowDays;
  const bigEnough = (amount: number) => (allowEqual ? amount > row.amount - 0.005 : amount > row.amount);
  const key = merchantKey(row.bankDescription);
  const same = (bankName: string) => key !== "" && merchantKey(bankName) === key;
  const fromRows: ReimbursementOption[] = rows
    .filter((r) => r.id !== row.id && r.kind === "transaction" && r.type === "expense" && bigEnough(r.amount) && inWindow(r.date))
    .map((r) => ({ target: { kind: "row", rowId: r.id }, description: r.description, date: r.date, amount: r.amount, sameMerchant: same(r.bankDescription) }));
  const fromSaved: ReimbursementOption[] = transactions
    .filter((t) => t.type === "expense" && !t.split_group_id && bigEnough(t.amount) && inWindow(t.date))
    .map((t) => ({ target: { kind: "transaction", transactionId: t.id }, description: t.description, date: t.date, amount: t.amount, sameMerchant: same(t.bank_description || t.description) }));
  return [...fromRows, ...fromSaved];
}

export function reimbursementTargetKey(target: ReimbursementTarget): string {
  return target.kind === "row" ? `row:${target.rowId}` : `tx:${target.transactionId}`;
}

/** Resultado de juntar a prévia no que vai de fato pro banco. */
export interface ImportPlan {
  inserts: { rowId: string; transaction: Omit<Transaction, "id"> }[];
  /** Transações já gravadas que recebem reembolso/estorno (valor abatido). */
  updates: { transaction: Transaction; rowIds: string[] }[];
  /** Transações já gravadas anuladas por um estorno total (excluídas). */
  deletes: { transaction: Transaction; rowIds: string[] }[];
  /** Linhas de reembolso/estorno cobertas por um insert (gravadas junto com
   * ele), e compras deste extrato anuladas por estorno total. */
  reimbursementRowIds: string[];
  /** Impressões digitais de linhas que não viram transação nenhuma (compra
   * + estorno total) — vão pra import_handled_refs, pra não voltarem. */
  handledRefs: string[];
  /** Transferências entre contas próprias: linhas marcadas como tratadas
   * (motivo "transfer"). */
  transferRowIds: string[];
  transferRefs: string[];
  /** Nomes marcados como transferência que ainda não eram conhecidos — a
   * importação passa a reconhecê-los sozinha nos próximos extratos. */
  newOwnAccountNames: string[];
}

export interface PlanOptions {
  categories: Category[];
  /** Nomes (merchantKey) já conhecidos como contas do usuário. */
  ownAccountNames?: readonly string[];
  transactions: Transaction[];
  /** Cartão das compras no crédito (extrato de fatura); null = nenhum. */
  creditCard: Card | null;
  invoiceMonthFor: (date: string, card: Card) => string;
}

function formatBRL(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function reimbursementNote(rows: ImportRow[]): string {
  return rows
    .map((r) => (r.kind === "refund" ? `Estorno de ${formatBRL(r.amount)}` : `Reembolso de ${formatBRL(r.amount)} (${r.description})`))
    .join("; ");
}

/**
 * Transforma as linhas marcadas da prévia em escritas no banco, validando
 * tudo antes (nada é gravado se der erro): retorna a mensagem do problema ou
 * o plano. Reembolsos e estornos abatem o valor da despesa e entram nas
 * import_refs dela — não viram receita. Estorno que cobre o valor todo
 * anula a compra: nenhuma das duas fica gravada (a já gravada é excluída) e
 * as impressões digitais vão pra handledRefs.
 */
export function planImport(rows: ImportRow[], opts: PlanOptions): ImportPlan | { error: string } {
  const included = rows.filter((r) => r.include);
  const categoryIds = new Set(opts.categories.map((c) => c.id));

  for (const r of included) {
    if (r.kind === "transaction" && !categoryIds.has(r.categoryId)) return { error: `"${r.description}" está sem categoria válida.` };
    if (!r.description.trim()) return { error: "Há linhas com o nome em branco." };
  }

  const reimbursementsByTarget = new Map<string, ImportRow[]>();
  for (const r of included.filter((row) => row.kind === "reimbursement" || row.kind === "refund")) {
    if (!r.reimbursementTarget) {
      return { error: `Escolha de qual ${r.kind === "refund" ? "compra é o estorno" : "despesa é o reembolso"} "${r.description}".` };
    }
    const key = reimbursementTargetKey(r.reimbursementTarget);
    reimbursementsByTarget.set(key, [...(reimbursementsByTarget.get(key) ?? []), r]);
  }

  const updates: ImportPlan["updates"] = [];
  const deletes: ImportPlan["deletes"] = [];
  const reimbursementRowIds: string[] = [];
  const handledRefs: string[] = [];
  /** Compras deste extrato anuladas por estorno total: não são inseridas. */
  const cancelledRowIds = new Set<string>();
  for (const reimbursements of reimbursementsByTarget.values()) {
    const total = reimbursements.reduce((sum, r) => sum + r.amount, 0);
    const target = reimbursements[0].reimbursementTarget!;
    const hasRefund = reimbursements.some((r) => r.kind === "refund");
    const fingerprints = reimbursements.map((r) => r.fingerprint);
    const rowIds = reimbursements.map((r) => r.id);
    // Valor todo: só um estorno anula a compra (reembolso de amigo cobrindo
    // tudo é engano — aí era melhor nem lançar a despesa).
    const checkTotal = (amount: number, description: string): "partial" | "full" | { error: string } => {
      if (total > amount + 0.005) return { error: `O que foi abatido de "${description}" passa do valor dela — confira.` };
      if (total < amount - 0.005) return "partial";
      return hasRefund ? "full" : { error: `Os reembolsos de "${description}" somam o valor todo — confira.` };
    };
    if (target.kind === "row") {
      const expense = rows.find((r) => r.id === target.rowId);
      if (!expense || !expense.include || expense.kind !== "transaction" || expense.type !== "expense") {
        return { error: `A compra/despesa de "${reimbursements[0].description}" precisa estar marcada pra importar.` };
      }
      const result = checkTotal(expense.amount, expense.description);
      if (typeof result === "object") return result;
      reimbursementRowIds.push(...rowIds);
      if (result === "full") {
        cancelledRowIds.add(expense.id);
        reimbursementRowIds.push(expense.id);
        handledRefs.push(expense.fingerprint, ...fingerprints);
      }
    } else {
      const saved = opts.transactions.find((t) => t.id === target.transactionId);
      if (!saved) return { error: `A compra/despesa de "${reimbursements[0].description}" não existe mais.` };
      const result = checkTotal(saved.amount, saved.description);
      if (typeof result === "object") return result;
      if (result === "full") {
        deletes.push({ transaction: saved, rowIds });
        handledRefs.push(...(saved.import_refs ?? []), ...fingerprints);
        continue;
      }
      updates.push({
        transaction: {
          ...saved,
          amount: Math.round((saved.amount - total) * 100) / 100,
          notes: [saved.notes, reimbursementNote(reimbursements)].filter(Boolean).join("\n"),
          import_refs: [...(saved.import_refs ?? []), ...fingerprints],
        },
        rowIds,
      });
    }
  }

  const inserts = included
    .filter((r) => r.kind === "transaction" && !cancelledRowIds.has(r.id))
    .map((r) => {
      const reimbursements = reimbursementsByTarget.get(reimbursementTargetKey({ kind: "row", rowId: r.id })) ?? [];
      const reimbursed = reimbursements.reduce((sum, x) => sum + x.amount, 0);
      const card = r.paymentMethod === "credit" && r.type === "expense" ? opts.creditCard : null;
      const transaction: Omit<Transaction, "id"> = {
        type: r.type,
        amount: Math.round((r.amount - reimbursed) * 100) / 100,
        description: r.description.trim(),
        category: r.categoryId,
        date: r.date,
        bank_description: r.bankDescription,
        import_refs: [r.fingerprint, ...reimbursements.map((x) => x.fingerprint)],
        ...(reimbursements.length > 0 ? { notes: reimbursementNote(reimbursements) } : {}),
        ...(r.paymentMethod ? { payment_method: r.paymentMethod } : {}),
        ...(card ? { card_id: card.id, invoice_month: opts.invoiceMonthFor(r.date, card) } : {}),
      };
      return { rowId: r.id, transaction };
    });

  // Transferências: nada é gravado como transação. Aprende o nome quando a
  // linha não foi reconhecida pelo texto do banco ("Pix pra NICOLAS ..."),
  // pra reconhecer sozinha da próxima vez.
  const transfers = included.filter((r) => r.kind === "transfer");
  const known = new Set(opts.ownAccountNames ?? []);
  const newOwnAccountNames = [...new Set(transfers
    .filter((r) => !isOwnTransfer(r.rawText ?? r.bankDescription))
    .map((r) => merchantKey(r.bankDescription))
    .filter((key) => key !== "" && !known.has(key)))];

  return {
    inserts, updates, deletes, reimbursementRowIds, handledRefs,
    transferRowIds: transfers.map((r) => r.id),
    transferRefs: transfers.map((r) => r.fingerprint),
    newOwnAccountNames,
  };
}

