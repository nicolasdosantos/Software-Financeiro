import type { Category, Transaction, TransactionType } from "../app/context/FinanceContext";
import { stripAccents } from "./importParsers";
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
  { category: "compras", pattern: /SHOP|MAGAZ|AMAZON|MERCADOLIVRE|MERCADO LIVRE|SHEIN|SHOPEE|ALIEXPRESS|LOJA|BRINQUEDO|RENNER|RIACHUELO|\bC A\b|CENTAURO|DECATHLON/ },
  { category: "alimentacao", pattern: /ACAI|PASTEL|BURG|LANCH|PIZZ|RESTAUR|CANTINA|CATINA|PADARIA|PANIFIC|MERCADO|SUPERMERC|ATACAD|IFOOD|RAPPI|FRUT|HORTI|ACOUGUE|SORVET|CAFE|DOCES|BAR |CHURRAS|SUSHI|ADEGA|EMPORIO/ },
  { category: "transporte", pattern: /UBER|\b99\b|99APP|CABIFY|POSTO|COMBUST|IPIRANGA|SHELL|PETROBRAS|ESTACIONA|PEDAGIO|SEM PARAR|CONECTCAR|BILHETE|METRO|ONIBUS/ },
  { category: "saude", pattern: /FARMA|DROGA|HOSPITAL|CLINICA|LABORAT|ODONTO|MEDIC|UNIMED|PSICO/ },
  { category: "lazer", pattern: /INGRESSO|CINEMA|CINE |DISCORD|NETFLIX|SPOTIFY|DISNEY|PRIME VIDEO|HBO|MAX |YOUTUBE|STEAM|PLAYSTATION|XBOX|NINTENDO|TWITCH|SYMPLA|EVENTIM|SHOW/ },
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
