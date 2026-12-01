import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { motion, AnimatePresence } from "motion/react";
import { Plus, Search, Edit2, Trash2, ChevronUp, ChevronDown, ChevronRight, X, Copy, Ban, Upload, Wallet, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { useFinance, formatCurrency, getMonthName, getTodayDateInput, toLocalDate, getDistinctMonths } from "../context/FinanceContext";
import type { Transaction, RecurringTransaction, NewRecurringTransaction, NewSplitTransaction } from "../context/FinanceContext";
import { useAuth } from "../context/AuthContext";
import {
  getPaymentMethodInfo, isPaymentMethod, loadLastPaymentMethod, saveLastPaymentMethod,
  PAYMENT_METHODS, UNSPECIFIED_PAYMENT_METHOD, UNSPECIFIED_PAYMENT_METHOD_INFO,
} from "../../lib/paymentMethods";
import type { PaymentMethod, PaymentMethodKey } from "../../lib/paymentMethods";
import { formatInvoiceMonth, getInvoiceMonthForDate, getInvoicePeriod } from "../../lib/cards";
import type { Card } from "../../lib/cards";
import { splitGroupParts, getTransactionIndex } from "../../lib/financeIndex";
import { applyRefund } from "../../lib/refunds";
import { useUndoableDelete } from "../hooks/useUndoableDelete";
import { useOpenAddFromNav } from "../hooks/useOpenAddFromNav";
import { Modal } from "./shared/Modal";
import { ImportTransactionsModal } from "./ImportTransactions";
import { ConfirmDeleteDialog } from "./shared/ConfirmDeleteDialog";
import { PaymentMethodPicker } from "./shared/PaymentMethodPicker";
import { EmptyState } from "./shared/EmptyState";
import { Skeleton } from "./ui/skeleton";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { Checkbox } from "./ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

function TransactionsSkeleton() {
  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-3.5 w-40" />
        </div>
        <Skeleton className="h-10 w-40 rounded-xl" />
      </div>
      <Skeleton className="h-12 w-full rounded-xl" />
      <div className="rounded-2xl p-3 sm:p-4" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="flex items-center justify-between py-3">
            <div className="flex items-center gap-3 min-w-0">
              <Skeleton className="w-9 h-9 rounded-xl shrink-0" />
              <div className="space-y-1.5">
                <Skeleton className="h-3.5 w-36" />
                <Skeleton className="h-3 w-24" />
              </div>
            </div>
            <Skeleton className="h-4 w-16 shrink-0" />
          </div>
        ))}
      </div>
    </div>
  );
}

const PAGE_SIZE_OPTIONS = [5, 10, 15] as const;
/** "all" = sem paginação, mostra tudo que passou nos filtros de uma vez. */
type PageSize = typeof PAGE_SIZE_OPTIONS[number] | "all";
const DEFAULT_PAGE_SIZE: PageSize = 10;
/** "Todas": em vez de desenhar milhares de linhas de uma vez (trava o
 * navegador), mostra blocos deste tamanho conforme a rolagem chega ao fim. */
const INFINITE_SCROLL_STEP = 50;

/** Comparador de texto reaproveitado — localeCompare(..., "pt-BR") cria um
 * comparador novo a cada chamada e fica lento ordenando milhares de itens. */
const collator = new Intl.Collator("pt-BR");

/** Páginas a mostrar na paginação: primeira, última e vizinhas da atual,
 * com "…" nos buracos — nunca um botão por página (com milhares de
 * transações seriam milhares de botões). */
function pageWindow(page: number, totalPages: number): (number | "gap")[] {
  const pages = new Set([1, totalPages, page - 1, page, page + 1].filter(p => p >= 1 && p <= totalPages));
  const sorted = [...pages].sort((a, b) => a - b);
  const result: (number | "gap")[] = [];
  sorted.forEach((p, i) => {
    if (i > 0 && p - sorted[i - 1] > 1) result.push("gap");
    result.push(p);
  });
  return result;
}

type SortKey = "date" | "amount" | "description" | "category";

const TABLE_COLUMNS: { key: SortKey | null; label: string }[] = [
  { key: "description", label: "Descrição" },
  { key: "category", label: "Categoria" },
  { key: "date", label: "Data" },
  { key: null, label: "Tipo" },
  { key: "amount", label: "Valor" },
  { key: null, label: "Ações" },
];

/** "🔁" pra recorrência indefinida, "2/3" pra parcelado. null = transação avulsa. */
function getRecurringBadge(tx: Transaction, recurringTransactions: RecurringTransaction[]): string | null {
  if (!tx.recurring_id) return null;
  if (tx.installment_number) {
    const series = recurringTransactions.find(r => r.id === tx.recurring_id);
    return `${tx.installment_number}/${series?.installmentsTotal ?? "?"}`;
  }
  return "🔁";
}

/** Só recorrências indefinidas e ainda ativas podem ser canceladas — parcelado
 * já nasce completo (nada a interromper) e uma já cancelada não precisa de novo. */
function canCancelRecurring(tx: Transaction, recurringTransactions: RecurringTransaction[]): boolean {
  if (!tx.recurring_id) return false;
  const series = recurringTransactions.find(r => r.id === tx.recurring_id);
  return Boolean(series?.active && series.installmentsTotal === null);
}

/** "✂️ 3x" quando a transação é uma das partes de uma compra dividida entre
 * categorias — a contagem vem de contar quantas partes ainda existem entre as
 * transações carregadas, não de um total fixo guardado em algum lugar (não
 * existe "tabela do grupo", só o split_group_id em comum). */
function getSplitBadge(tx: Transaction, transactions: Transaction[]): string | null {
  if (!tx.split_group_id) return null;
  const partCount = splitGroupParts(transactions, tx.split_group_id).length;
  // Se sobrou só 1 parte (as outras foram apagadas depois), não faz mais
  // sentido rotular como "dividida" — virou uma transação avulsa normal.
  if (partCount < 2) return null;
  return `✂️ ${partCount}x`;
}

/** Uma linha da lista: uma transação avulsa, ou um grupo de partes de uma
 * mesma compra dividida (ver `SplitDisplayMode` em Transactions). */
type ListRow =
  | { kind: "tx"; tx: Transaction }
  | { kind: "splitGroup"; groupId: string; parts: Transaction[] };

/** "collapsed"/"expanded" agrupam as partes de uma compra dividida numa
 * única linha (só muda se ela já nasce expandida ou não); "separated" é o
 * comportamento de antes dessa função existir — cada parte é sua própria
 * linha, com a etiqueta "✂️ Nx". */
type SplitDisplayMode = "collapsed" | "expanded" | "separated";

const SPLIT_DISPLAY_MODE_OPTIONS: { value: SplitDisplayMode; label: string; title: string }[] = [
  { value: "collapsed", label: "Recolhidas", title: "Cada compra dividida vira 1 linha; clique nela pra ver as partes" },
  { value: "expanded", label: "Mostrar", title: "Cada compra dividida já aparece com as partes visíveis" },
  { value: "separated", label: "Separadas", title: "Cada parte é uma linha própria, sem agrupar nada" },
];

/**
 * Monta as linhas a exibir a partir da lista já filtrada/ordenada.
 * "separated" reproduz o comportamento de sempre — uma linha por transação,
 * cada parte de uma divisão aparecendo separada. Os outros dois modos juntam
 * as partes de uma mesma compra dividida numa única linha — sem isso, uma
 * compra dividida em 4 categorias "infla" a lista com 4 linhas idênticas em
 * data/descrição.
 */
function buildListRows(list: Transaction[], mode: SplitDisplayMode): ListRow[] {
  if (mode === "separated") return list.map(tx => ({ kind: "tx", tx }));

  // Partes de cada grupo numa passada só (antes era um filter da lista
  // inteira por grupo — quadrático com muitas compras divididas).
  const partsByGroup = new Map<string, Transaction[]>();
  for (const tx of list) {
    if (!tx.split_group_id) continue;
    const parts = partsByGroup.get(tx.split_group_id);
    if (parts) parts.push(tx);
    else partsByGroup.set(tx.split_group_id, [tx]);
  }

  const rows: ListRow[] = [];
  const seenGroups = new Set<string>();
  for (const tx of list) {
    if (!tx.split_group_id) {
      rows.push({ kind: "tx", tx });
      continue;
    }
    if (seenGroups.has(tx.split_group_id)) continue;
    // Só agrupa partes que também passaram nos filtros ativos — um filtro de
    // categoria, por exemplo, pode deixar só 1 parte visível, e nesse caso
    // não faz sentido mostrar como "grupo".
    const parts = partsByGroup.get(tx.split_group_id)!;
    if (parts.length < 2) {
      rows.push({ kind: "tx", tx });
      continue;
    }
    seenGroups.add(tx.split_group_id);
    rows.push({ kind: "splitGroup", groupId: tx.split_group_id, parts });
  }
  return rows;
}

/** "YYYY-MM" deslocado `delta` meses. */
function shiftMonthKey(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Chave de filtro/agrupamento de uma transação: a forma dela, ou
 * "unspecified" quando não tem (ou tem um valor desconhecido). */
function paymentKeyOf(tx: Transaction): PaymentMethodKey {
  return isPaymentMethod(tx.payment_method) ? tx.payment_method : UNSPECIFIED_PAYMENT_METHOD;
}

/** Forma de pagamento comum a todas as partes de uma compra dividida, ou
 * null se nenhuma tiver forma (ou se as partes divergirem — dá pra editar
 * uma parte só depois de criada). */
function commonPaymentMethod(parts: Transaction[]): PaymentMethod | null {
  const first = parts[0]?.payment_method;
  if (!isPaymentMethod(first)) return null;
  return parts.every(p => p.payment_method === first) ? first : null;
}

/** Selo pequeno com a forma de pagamento, ao lado da categoria na lista.
 * Transação sem forma não mostra selo nenhum — com o histórico inteiro como
 * "não informado" no começo, um selo cinza em toda linha só poluiria. */
function PaymentMethodBadge({ method, card, size = "md" }: { method: string | null | undefined; card?: Card | null; size?: "sm" | "md" }) {
  if (!isPaymentMethod(method)) return null;
  const info = getPaymentMethodInfo(method);
  // Compra no crédito ligada a um cartão mostra o nome do cartão ("💳
  // Bradesco") em vez de só "Crédito" — com mais de um cartão, é isso que
  // importa saber na lista.
  const showCard = method === "credit" && card;
  const color = showCard ? card.color : info.color;
  return (
    <span className={`${size === "sm" ? "px-1.5 py-0.5" : "px-2 py-1"} rounded-full text-xs whitespace-nowrap`}
      title={showCard ? `Cartão de crédito ${card.name}` : info.label}
      style={{ background: `${color}20`, color }}>
      <span aria-hidden="true">{info.icon}</span> {showCard ? card.name : info.shortLabel}
    </span>
  );
}

interface BulkPaymentMethodFormProps {
  /** As transações visíveis com os filtros atuais — é sobre elas que a
   * ação age, então dá pra mirar com os filtros (mês, categoria, busca). */
  transactions: Transaction[];
  onApply: (ids: string[], method: PaymentMethod | null) => Promise<void>;
  cards: Card[];
  /** Usado quando a forma escolhida é crédito e um cartão foi escolhido. */
  onApplyCard: (ids: string[], cardId: string) => Promise<void>;
  onClose: () => void;
}

function BulkPaymentMethodForm({ transactions, onApply, cards, onApplyCard, onClose }: BulkPaymentMethodFormProps) {
  const [method, setMethod] = useState<PaymentMethod | null>(null);
  const [cardId, setCardId] = useState(cards[0]?.id ?? "");
  // Desligado por padrão: o caso comum é preencher só as que ainda estão
  // sem forma, sem sobrescrever o que alguém já marcou à mão.
  const [includeAlreadySet, setIncludeAlreadySet] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const assigningCard = method === "credit" && cards.length > 0 && cardId !== "";
  // Ligando a um cartão, "já preenchida" = já está em algum cartão (uma
  // compra marcada só como "Crédito" ainda precisa receber o cartão).
  const isAlreadySet = (t: Transaction) => assigningCard ? Boolean(t.card_id) : isPaymentMethod(t.payment_method);
  const notSet = transactions.filter(t => !isAlreadySet(t));
  const targets = includeAlreadySet ? transactions : notSet;
  const alreadySetCount = transactions.length - notSet.length;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting || !method || targets.length === 0) return;
    setSubmitting(true);
    try {
      if (assigningCard) {
        await onApplyCard(targets.map(t => t.id), cardId);
      } else {
        await onApply(targets.map(t => t.id), method);
      }
      toast.success(`Forma de pagamento definida em ${targets.length} ${targets.length === 1 ? "transação" : "transações"}.`);
      onClose();
    } catch (err) {
      console.error("Erro ao definir forma de pagamento em lote:", err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <p style={{ color: "var(--muted-foreground)", fontSize: "0.85rem" }}>
        Vale para as transações que estão na lista agora, com os filtros atuais. Filtre antes por mês,
        categoria ou busca para escolher quais mudar (ex: só &quot;Uber&quot; de novembro).
      </p>
      <div className="space-y-1.5">
        <Label id="bulk-payment-method-label">Forma de pagamento</Label>
        <PaymentMethodPicker value={method} onChange={setMethod} labelledBy="bulk-payment-method-label" />
      </div>
      {method === "credit" && cards.length > 0 && (
        <div className="space-y-1.5">
          <Label htmlFor="bulk-card">Cartão</Label>
          <Select value={cardId || "none"} onValueChange={(v) => setCardId(v === "none" ? "" : v)}>
            <SelectTrigger id="bulk-card" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {cards.map(c => <SelectItem key={c.id} value={c.id}>💳 {c.name}</SelectItem>)}
              <SelectItem value="none">Sem cartão (só marcar como crédito)</SelectItem>
            </SelectContent>
          </Select>
          {assigningCard && (
            <p style={{ color: "var(--muted-foreground)", fontSize: "0.75rem" }}>
              Cada compra vai para a fatura certa pela data dela.
            </p>
          )}
        </div>
      )}
      {alreadySetCount > 0 && (
        <label className="flex items-center gap-2 cursor-pointer" htmlFor="bulk-include-set">
          <Checkbox id="bulk-include-set" checked={includeAlreadySet}
            onCheckedChange={(checked) => setIncludeAlreadySet(checked === true)} />
          <Label htmlFor="bulk-include-set" className="cursor-pointer" style={{ fontWeight: 400, color: "var(--muted-foreground)", fontSize: "0.8rem" }}>
            {assigningCard
              ? (alreadySetCount === 1 ? "Mover também a 1 que já está em um cartão" : `Mover também as ${alreadySetCount} que já estão em um cartão`)
              : (alreadySetCount === 1 ? "Substituir também a 1 que já tem forma de pagamento" : `Substituir também as ${alreadySetCount} que já têm forma de pagamento`)}
          </Label>
        </label>
      )}
      <div className="flex gap-3 pt-1">
        <Button type="button" variant="secondary" onClick={onClose} disabled={submitting} className="flex-1">
          Cancelar
        </Button>
        <Button type="submit" disabled={submitting || !method || targets.length === 0} className="flex-1">
          {submitting
            ? "Salvando..."
            : targets.length === 0
              ? "Nenhuma transação"
              : `Aplicar em ${targets.length} ${targets.length === 1 ? "transação" : "transações"}`}
        </Button>
      </div>
    </form>
  );
}

interface TransactionFormProps {
  initial?: Transaction;
  // Pré-preenche o formulário de uma NOVA transação com os valores de outra
  // (usado por "Duplicar"), sem transformar isso numa edição — ao contrário
  // de "initial", salvar aqui sempre cria uma transação nova (onAdd).
  prefill?: Omit<Transaction, "id">;
  onAdd: (t: Omit<Transaction, "id">) => Promise<void>;
  onUpdate: (t: Transaction) => Promise<void>;
  onAddRecurring: (r: NewRecurringTransaction) => Promise<void>;
  onAddSplit: (s: NewSplitTransaction) => Promise<void>;
  onClose: () => void;
}

type RepeatMode = "none" | "monthly" | "installments";
interface SplitPartInput {
  categoryId: string;
  amount: string;
  /** Nome do item em si (opcional) — sem ele, a parte herda a descrição
   * da compra inteira (o campo "Descrição" lá em cima). */
  description: string;
}

function TransactionForm({ initial, prefill, onAdd, onUpdate, onAddRecurring, onAddSplit, onClose }: TransactionFormProps) {
  const { categories, cards } = useFinance();
  const { user } = useAuth();
  const source = initial ?? prefill;
  const [form, setForm] = useState({
    type: source?.type || "expense" as "income" | "expense",
    amount: source?.amount?.toString() || "",
    description: source?.description || "",
    category: source?.category || categories[0]?.id || "",
    date: source?.date || getTodayDateInput(),
    notes: source?.notes || "",
  });
  // Editar/duplicar mantém a forma da transação de origem (inclusive "não
  // informado"); um lançamento novo começa com a última forma usada nesta
  // conta, que é quase sempre a mesma de novo.
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | null>(
    () => source ? (source.payment_method ?? null) : loadLastPaymentMethod(user?.id),
  );
  // Cartão (só aparece no crédito). Novo lançamento começa no primeiro
  // cartão cadastrado — quem tem um cartão só nem precisa escolher.
  const [cardId, setCardId] = useState<string>(() => source ? (source.card_id ?? "") : (cards[0]?.id ?? ""));
  // Fatura escolhida à mão; null = automática pela data e pelo fechamento.
  // Só uma edição herda o ajuste manual (duplicar usa a data de hoje, então
  // a fatura volta a ser calculada).
  const [invoiceOverride, setInvoiceOverride] = useState<string | null>(() => {
    if (!initial?.card_id || !initial.invoice_month) return null;
    const card = cards.find(c => c.id === initial.card_id);
    if (!card) return null;
    return getInvoiceMonthForDate(initial.date, card.closingDay, card.dueDay) === initial.invoice_month ? null : initial.invoice_month;
  });
  const [submitting, setSubmitting] = useState(false);
  // Repetir e Dividir só fazem sentido criando uma transação do zero — editar
  // uma ocorrência existente ou duplicar não mexe em nenhum dos dois.
  const canRepeat = !initial && !prefill;
  const [repeatMode, setRepeatMode] = useState<RepeatMode>("none");
  const [installmentsCount, setInstallmentsCount] = useState("3");
  // Repetir e Dividir são mutuamente exclusivos por enquanto — combinar as
  // duas (ex: aluguel recorrente já dividido entre categorias) fica pra
  // depois, é bem mais complexo de acertar.
  const [isSplitting, setIsSplitting] = useState(false);
  const [splitParts, setSplitParts] = useState<SplitPartInput[]>([
    { categoryId: categories[0]?.id || "", amount: "", description: "" },
    { categoryId: categories[1]?.id || categories[0]?.id || "", amount: "", description: "" },
  ]);
  // Opcional — "" = sem categoria principal (a lista de Transações mostra um
  // ícone genérico ✂️ pra ela). Não precisa ser a categoria de nenhuma parte
  // (ex: cinema + pipoca dividido entre "Lazer" e "Alimentação", com "Lazer"
  // como a categoria que resume a compra inteira).
  const [splitMainCategoryId, setSplitMainCategoryId] = useState("");
  const splitTotal = splitParts.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);

  function updateSplitPart(index: number, patch: Partial<SplitPartInput>) {
    setSplitParts(prev => prev.map((p, i) => i === index ? { ...p, ...patch } : p));
  }
  function addSplitPart() {
    setSplitParts(prev => [...prev, { categoryId: categories[0]?.id || "", amount: "", description: "" }]);
  }
  function removeSplitPart(index: number) {
    setSplitParts(prev => prev.filter((_, i) => i !== index));
  }

  const selectedCard = paymentMethod === "credit" ? cards.find(c => c.id === cardId) ?? null : null;
  const autoInvoice = selectedCard ? getInvoiceMonthForDate(form.date, selectedCard.closingDay, selectedCard.dueDay) : null;
  const invoiceMonth = selectedCard ? (invoiceOverride ?? autoInvoice) : null;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;

    const isReallySplitting = canRepeat && isSplitting;

    if (isReallySplitting) {
      if (splitParts.length < 2) {
        toast.error("Adicione pelo menos 2 categorias pra dividir.");
        return;
      }
      const parts = splitParts.map(p => ({ categoryId: p.categoryId, amount: parseFloat(p.amount), description: p.description.trim() || undefined }));
      if (parts.some(p => !p.categoryId || Number.isNaN(p.amount) || p.amount <= 0)) {
        toast.error("Escolha uma categoria e informe um valor válido (maior que zero) em cada parte.");
        return;
      }

      setSubmitting(true);
      try {
        await onAddSplit({
          type: form.type,
          description: form.description,
          date: form.date,
          notes: form.notes || undefined,
          parts,
          mainCategoryId: splitMainCategoryId || null,
          paymentMethod,
          cardId: selectedCard?.id ?? null,
          invoiceMonth,
        });
        saveLastPaymentMethod(user?.id, paymentMethod);
        toast.success("Transação dividida criada com sucesso!");
        onClose();
      } catch (err) {
        console.error("Erro ao salvar transação dividida:", err);
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const amount = parseFloat(form.amount);
    if (Number.isNaN(amount) || amount <= 0) {
      toast.error("Informe um valor válido maior que zero.");
      return;
    }

    const isRepeating = canRepeat && repeatMode !== "none";
    let installmentsTotal: number | null = null;
    if (isRepeating && repeatMode === "installments") {
      const n = parseInt(installmentsCount, 10);
      if (!Number.isInteger(n) || n < 2) {
        toast.error("Informe em quantas parcelas (mínimo 2).");
        return;
      }
      installmentsTotal = n;
    }

    setSubmitting(true);
    try {
      // payment_method só entra no payload quando há algo a gravar: uma forma
      // escolhida, ou uma edição que limpou a forma que a transação tinha.
      // Sem isso, salvar mandaria a coluna sempre — e quebraria num banco em
      // que a migração da coluna ainda não rodou.
      const paymentFields = paymentMethod || initial?.payment_method ? { payment_method: paymentMethod } : {};
      // Mesma lógica pro cartão: grava quando tem cartão, ou limpa quando uma
      // edição tirou a transação do cartão (ex: trocou crédito por Pix).
      const cardFields = selectedCard
        ? { card_id: selectedCard.id, invoice_month: invoiceMonth }
        : initial?.card_id ? { card_id: null, invoice_month: null } : {};
      const data = { ...form, amount, ...paymentFields, ...cardFields };
      if (initial) {
        await onUpdate({ ...data, id: initial.id });
      } else if (isRepeating) {
        await onAddRecurring({
          type: data.type,
          amount: data.amount,
          description: data.description,
          categoryId: data.category,
          notes: data.notes || undefined,
          startDate: data.date,
          installmentsTotal,
          paymentMethod,
          cardId: selectedCard?.id ?? null,
        });
      } else {
        await onAdd(data);
      }
      if (!initial) saveLastPaymentMethod(user?.id, paymentMethod);
      toast.success(
        initial ? "Transação atualizada com sucesso!" : isRepeating ? "Recorrência criada com sucesso!" : "Transação adicionada com sucesso!"
      );
      onClose();
    } catch (err) {
      console.error("Erro ao salvar transação:", err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="flex rounded-xl overflow-hidden border border-border">
        {(["income", "expense"] as const).map(t => (
          <button key={t} type="button" onClick={() => setForm(f => ({ ...f, type: t }))}
            className="flex-1 py-2.5 text-sm font-medium transition-colors"
            style={{
              background: form.type === t ? (t === "income" ? "rgba(16,217,164,0.15)" : "rgba(239,68,68,0.15)") : "transparent",
              color: form.type === t ? (t === "income" ? "var(--success)" : "var(--red)") : "var(--muted-foreground)",
            }}>
            {t === "income" ? "Receita" : "Despesa"}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="tx-amount">Valor (R$)</Label>
          <Input id="tx-amount" type="number" step="0.01" min="0" required={!isSplitting} disabled={isSplitting}
            value={isSplitting ? splitTotal.toFixed(2) : form.amount}
            onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} placeholder="0,00" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tx-date">Data</Label>
          <Input id="tx-date" type="date" required value={form.date}
            onChange={e => setForm(f => ({ ...f, date: e.target.value }))} />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="tx-description">Descrição</Label>
        <Input id="tx-description" required value={form.description}
          onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="Ex: Supermercado" />
      </div>
      {isSplitting ? (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="tx-split-main-category">Categoria principal <span style={{ fontWeight: 400, color: "var(--muted-foreground)" }}>(opcional)</span></Label>
            <Select value={splitMainCategoryId || "none"} onValueChange={(value) => setSplitMainCategoryId(value === "none" ? "" : value)}>
              <SelectTrigger id="tx-split-main-category" className="w-full"><SelectValue placeholder="Nenhuma" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Nenhuma — mostra um ícone genérico</SelectItem>
                {categories.map(c => <SelectItem key={c.id} value={c.id}>{c.icon} {c.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>
              A categoria que melhor resume a compra inteira — não precisa ser nenhuma das de baixo (ex: ingresso de cinema + pipoca, com "Lazer" como principal).
            </p>
          </div>
          <Label>Dividir entre categorias</Label>
          {splitParts.map((part, i) => (
            <div key={i} className="space-y-1.5 p-2.5 rounded-xl" style={{ background: "var(--secondary)" }}>
              <div className="flex gap-2 items-center">
                <Input
                  className="flex-1"
                  placeholder={`O que foi isso? (opcional — sem nome, usa "${form.description || "a descrição da compra"}")`}
                  value={part.description} onChange={e => updateSplitPart(i, { description: e.target.value })} />
                {splitParts.length > 2 && (
                  <button type="button" onClick={() => removeSplitPart(i)} aria-label="Remover esta parte da divisão"
                    className="shrink-0 p-1.5 rounded-lg" style={{ color: "var(--muted-foreground)" }}>
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
              <div className="flex gap-2 items-center">
                <Select value={part.categoryId} onValueChange={(value) => updateSplitPart(i, { categoryId: value })}>
                  <SelectTrigger className="flex-1"><SelectValue placeholder="Categoria" /></SelectTrigger>
                  <SelectContent>
                    {categories.map(c => <SelectItem key={c.id} value={c.id}>{c.icon} {c.name}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Input type="number" step="0.01" min="0" className="w-28 shrink-0" placeholder="0,00"
                  value={part.amount} onChange={e => updateSplitPart(i, { amount: e.target.value })} />
              </div>
            </div>
          ))}
          <div className="flex items-center justify-between pt-0.5">
            <Button type="button" variant="ghost" size="sm" onClick={addSplitPart}>
              <Plus size={13} /> Adicionar categoria
            </Button>
            <span style={{ color: "var(--muted-foreground)", fontSize: "0.8rem" }}>Total: {formatCurrency(splitTotal)}</span>
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor="tx-category">Categoria</Label>
          <Select value={form.category} onValueChange={(value) => setForm(f => ({ ...f, category: value }))}>
            <SelectTrigger id="tx-category" className="w-full">
              <SelectValue placeholder="Selecione uma categoria" />
            </SelectTrigger>
            <SelectContent>
              {categories.map(c => <SelectItem key={c.id} value={c.id}>{c.icon} {c.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
      <div className="space-y-1.5">
        <Label id="tx-payment-method-label">
          Forma de pagamento <span style={{ fontWeight: 400, color: "var(--muted-foreground)" }}>(opcional)</span>
        </Label>
        <PaymentMethodPicker value={paymentMethod} onChange={setPaymentMethod} labelledBy="tx-payment-method-label" />
        {paymentMethod === "credit" && (
          <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>
            Pix no crédito também entra aqui — o dinheiro só sai quando a fatura é paga.
            {cards.length === 0 && (
              <> Cadastre seus cartões em <Link to="/cartoes" style={{ color: "var(--primary)" }}>Cartões</Link> para acompanhar cada fatura.</>
            )}
          </p>
        )}
      </div>
      {paymentMethod === "credit" && cards.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="tx-card">Cartão</Label>
            <Select value={cardId || "none"} onValueChange={(v) => { setCardId(v === "none" ? "" : v); setInvoiceOverride(null); }}>
              <SelectTrigger id="tx-card" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {cards.map(c => <SelectItem key={c.id} value={c.id}>💳 {c.name}</SelectItem>)}
                <SelectItem value="none">Sem cartão</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {selectedCard && autoInvoice && invoiceMonth && (
            repeatMode !== "none" && canRepeat ? (
              <p className="self-end pb-2" style={{ color: "var(--muted-foreground)", fontSize: "0.75rem" }}>
                Cada parcela/mês entra na fatura da sua data.
              </p>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor="tx-invoice">Fatura</Label>
                <Select value={invoiceMonth} onValueChange={(v) => setInvoiceOverride(v === autoInvoice ? null : v)}>
                  <SelectTrigger id="tx-invoice" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {[-1, 0, 1, 2].map(delta => {
                      const m = shiftMonthKey(autoInvoice, delta);
                      const due = getInvoicePeriod(m, selectedCard.closingDay, selectedCard.dueDay).dueDate;
                      return (
                        <SelectItem key={m} value={m}>
                          {formatInvoiceMonth(m)} · vence {toLocalDate(due).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}
                          {delta === 0 ? " (pela data)" : ""}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            )
          )}
        </div>
      )}
      {canRepeat && (
        <label className="flex items-center gap-2 cursor-pointer" htmlFor="tx-split">
          <Checkbox id="tx-split" checked={isSplitting} disabled={repeatMode !== "none"}
            onCheckedChange={(checked) => setIsSplitting(checked === true)} />
          <Label htmlFor="tx-split" className="cursor-pointer" style={{ fontWeight: 400, color: "var(--muted-foreground)", fontSize: "0.8rem" }}>
            Dividir entre categorias
          </Label>
        </label>
      )}
      {canRepeat && (
        <div className="space-y-1.5">
          <Label htmlFor="tx-repeat">Repetir</Label>
          <Select value={repeatMode} onValueChange={(value) => setRepeatMode(value as RepeatMode)} disabled={isSplitting}>
            <SelectTrigger id="tx-repeat" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">Não repete</SelectItem>
              <SelectItem value="monthly">Todo mês</SelectItem>
              <SelectItem value="installments">Parcelado</SelectItem>
            </SelectContent>
          </Select>
          {isSplitting && (
            <p style={{ color: "var(--muted-foreground)", fontSize: "0.75rem" }}>
              Ainda não dá pra combinar com "Dividir entre categorias".
            </p>
          )}
          {!isSplitting && repeatMode === "monthly" && (
            <p style={{ color: "var(--muted-foreground)", fontSize: "0.75rem" }}>
              Lança este mês agora; os próximos meses são gerados sozinhos conforme o tempo passa — sem fim definido, até você cancelar.
            </p>
          )}
          {!isSplitting && repeatMode === "installments" && (
            <div className="space-y-1.5 pt-1">
              <Label htmlFor="tx-installments">Em quantas vezes?</Label>
              <Input id="tx-installments" type="number" min="2" step="1" value={installmentsCount}
                onChange={e => setInstallmentsCount(e.target.value)} placeholder="Ex: 3" />
              <p style={{ color: "var(--muted-foreground)", fontSize: "0.75rem" }}>
                Cria todas as parcelas de uma vez, uma por mês a partir da data acima.
              </p>
            </div>
          )}
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="tx-notes">Observações</Label>
        <Textarea id="tx-notes" className="min-h-[72px]" value={form.notes}
          onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} placeholder="Notas..." />
      </div>
      <div className="flex gap-3 pt-1">
        <Button type="button" variant="secondary" onClick={onClose} disabled={submitting} className="flex-1">
          Cancelar
        </Button>
        <Button type="submit" disabled={submitting} className="flex-1">
          {submitting ? "Salvando..." : initial ? "Salvar" : "Adicionar"}
        </Button>
      </div>
    </form>
  );
}

interface EditSplitGroupFormProps {
  initial: { groupId: string; description: string; mainCategoryId: string };
  onSave: (groupId: string, patch: { description: string; mainCategoryId: string | null }) => Promise<void>;
  onClose: () => void;
}

/** Editar só os campos "de grupo" de uma compra dividida — a descrição da
 * compra inteira e a categoria principal. Categoria/valor/nome de item de
 * cada parte continuam se editando individualmente, expandindo a compra e
 * abrindo a parte como qualquer transação avulsa. */
function EditSplitGroupForm({ initial, onSave, onClose }: EditSplitGroupFormProps) {
  const { categories } = useFinance();
  const [description, setDescription] = useState(initial.description);
  const [mainCategoryId, setMainCategoryId] = useState(initial.mainCategoryId);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    if (!description.trim()) {
      toast.error("Informe uma descrição pra compra.");
      return;
    }
    setSubmitting(true);
    try {
      await onSave(initial.groupId, { description: description.trim(), mainCategoryId: mainCategoryId || null });
      toast.success("Compra dividida atualizada!");
      onClose();
    } catch (err) {
      console.error("Erro ao salvar edição da compra dividida:", err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="split-group-description">Descrição da compra</Label>
        <Input id="split-group-description" required value={description} onChange={e => setDescription(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="split-group-main-category">Categoria principal <span style={{ fontWeight: 400, color: "var(--muted-foreground)" }}>(opcional)</span></Label>
        <Select value={mainCategoryId || "none"} onValueChange={(value) => setMainCategoryId(value === "none" ? "" : value)}>
          <SelectTrigger id="split-group-main-category" className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="none">Nenhuma — mostra um ícone genérico</SelectItem>
            {categories.map(c => <SelectItem key={c.id} value={c.id}>{c.icon} {c.name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>
        Pra mudar a categoria, o valor ou o nome de um item específico, expanda a compra na lista e edite aquela parte.
      </p>
      <div className="flex gap-3 pt-1">
        <Button type="button" variant="secondary" onClick={onClose} disabled={submitting} className="flex-1">Cancelar</Button>
        <Button type="submit" disabled={submitting} className="flex-1">{submitting ? "Salvando..." : "Salvar"}</Button>
      </div>
    </form>
  );
}

/** Estorno manual: só despesas avulsas (parte de compra dividida não — o
 * valor de uma parte não é a compra). */
function canRefund(tx: Transaction): boolean {
  return tx.type === "expense" && !tx.split_group_id;
}

/** Valor e data do estorno, com a prévia do que vai acontecer (abate ou
 * remove a compra) antes de confirmar. */
function RefundForm({ transaction, onConfirm, onClose }: {
  transaction: Transaction;
  onConfirm: (amount: number, date: string) => Promise<void>;
  onClose: () => void;
}) {
  const [amount, setAmount] = useState(transaction.amount.toFixed(2));
  const [date, setDate] = useState(getTodayDateInput());
  const [saving, setSaving] = useState(false);
  const value = Number(amount.replace(",", "."));
  const result = applyRefund(transaction, value, date || getTodayDateInput());

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if ("error" in result || !date) return;
    setSaving(true);
    try {
      await onConfirm(value, date);
    } catch {
      // O contexto já mostrou o erro; o formulário continua aberto.
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <p style={{ color: "var(--muted-foreground)", fontSize: "0.85rem" }}>
        "{transaction.description}" · {formatCurrency(transaction.amount)} em {toLocalDate(transaction.date).toLocaleDateString("pt-BR")}
      </p>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="refund-amount">Valor estornado</Label>
          <Input id="refund-amount" type="number" inputMode="decimal" step="0.01" min="0.01" max={transaction.amount}
            value={amount} onChange={e => setAmount(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="refund-date">Data do estorno</Label>
          <Input id="refund-date" type="date" value={date} onChange={e => setDate(e.target.value)} />
        </div>
      </div>
      <p style={{ fontSize: "0.8rem", color: "error" in result || result.action === "delete" ? "var(--warning)" : "var(--muted-foreground)" }}>
        {"error" in result
          ? result.error
          : result.action === "delete"
            ? "Estorno do valor todo: a compra será removida (não dá pra desfazer)."
            : `A compra passa a valer ${formatCurrency(result.transaction.amount)}, com o estorno anotado nas observações.`}
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancelar</Button>
        <Button type="submit" disabled={saving || "error" in result || !date}>{saving ? "Salvando..." : "Registrar estorno"}</Button>
      </div>
    </form>
  );
}

export function Transactions() {
  const {
    transactions, categories, recurringTransactions,
    addTransaction, updateTransaction, deleteTransaction, setPaymentMethodBulk, setCardBulk, cards,
    addRecurringTransaction, cancelRecurringTransaction, addSplitTransaction, updateSplitGroup, deleteSplitGroup,
    refundTransaction, loading,
  } = useFinance();
  const [refundingTx, setRefundingTx] = useState<Transaction | null>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const [search, setSearch] = useState("");

  // Chegando aqui pela busca rápida (Ctrl+K) com uma transação escolhida —
  // preenche o filtro de busca com a mesma descrição, pra já cair filtrado
  // nela. Limpa o state da navegação em seguida (replace), senão um F5 ou
  // voltar pra essa rota de novo reaplicaria a busca sem o usuário pedir.
  useEffect(() => {
    const incomingSearch = (location.state as { search?: string } | null)?.search;
    if (incomingSearch) {
      setSearch(incomingSearch);
      navigate(location.pathname, { replace: true, state: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [filterType, setFilterType] = useState<"all" | "income" | "expense">("all");
  const [filterCategory, setFilterCategory] = useState("all");
  const [filterMonth, setFilterMonth] = useState("all");
  const [filterPayment, setFilterPayment] = useState<"all" | PaymentMethodKey>("all");
  // Intervalo de datas livre, independente do filtro de mês — dá pra auditar
  // qualquer período (ex: uma quinzena entre pagamentos), não só um mês
  // inteiro do calendário. Os dois filtros combinam (AND) se usados juntos.
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [sortBy, setSortBy] = useState<SortKey>("date");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(DEFAULT_PAGE_SIZE);
  // "collapsed" (padrão): partes de uma compra dividida somem numa linha só,
  // que o usuário expande individualmente (expandedGroups) pra ver o
  // detalhamento. "expanded": mesma linha agrupada, mas todas já abertas de
  // cara. "separated": comportamento de antes dessa função existir — cada
  // parte é sua própria linha, sem nenhum agrupamento.
  const [splitDisplayMode, setSplitDisplayMode] = useState<SplitDisplayMode>("collapsed");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());

  function toggleGroupExpanded(groupId: string) {
    if (splitDisplayMode !== "collapsed") return; // "expanded" já mostra tudo; "separated" não tem o que expandir
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
      return next;
    });
  }
  function isGroupExpanded(groupId: string) {
    return splitDisplayMode === "expanded" || (splitDisplayMode === "collapsed" && expandedGroups.has(groupId));
  }
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [duplicatingTx, setDuplicatingTx] = useState<Transaction | null>(null);
  // Edita só os campos "de grupo" de uma compra dividida (descrição da
  // compra + categoria principal) — categoria/valor/nome de item de cada
  // parte continuam se editando individualmente, abrindo a parte expandida
  // como qualquer transação avulsa.
  const [editingGroup, setEditingGroup] = useState<{ groupId: string; description: string; mainCategoryId: string } | null>(null);
  // Sem undo de propósito — ver deleteSplitGroup em FinanceContext.
  const [deletingGroup, setDeletingGroup] = useState<{ groupId: string; description: string; partsCount: number } | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  useOpenAddFromNav(setShowAdd);
  const [showImport, setShowImport] = useState(false);
  const [showBulkPayment, setShowBulkPayment] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [cancelingRecurringId, setCancelingRecurringId] = useState<string | null>(null);
  const { pendingIds: pendingDeleteIds, requestDelete: requestDeleteTransaction } = useUndoableDelete(deleteTransaction);

  // Tudo que depende da lista inteira fica em useMemo: abrir um modal,
  // expandir um grupo etc. não refaz filtro/ordenação de milhares de linhas.
  // A busca usa o valor "adiado" (useDeferredValue): a digitação responde
  // na hora e a lista acompanha logo em seguida, sem travar o campo.
  const deferredSearch = useDeferredValue(search);
  const filtered = useMemo(() => {
    const query = deferredSearch.toLowerCase();
    const categoryName = new Map(categories.map(c => [c.id, c.name]));
    return transactions.filter(t => {
      if (pendingDeleteIds.has(t.id)) return false;
      if (filterType !== "all" && t.type !== filterType) return false;
      if (filterCategory !== "all" && t.category !== filterCategory) return false;
      if (filterMonth !== "all" && !t.date.startsWith(filterMonth)) return false;
      if (filterPayment !== "all" && paymentKeyOf(t) !== filterPayment) return false;
      if (dateFrom && t.date < dateFrom) return false;
      if (dateTo && t.date > dateTo) return false;
      if (query && !t.description.toLowerCase().includes(query)) return false;
      return true;
    }).sort((a, b) => {
      let result: number;
      if (sortBy === "date") result = a.date.localeCompare(b.date);
      else if (sortBy === "amount") result = a.amount - b.amount;
      else if (sortBy === "description") result = collator.compare(a.description, b.description);
      else result = collator.compare(categoryName.get(a.category) || "", categoryName.get(b.category) || "");
      return sortDir === "asc" ? result : -result;
    });
  }, [transactions, categories, pendingDeleteIds, filterType, filterCategory, filterMonth, filterPayment, dateFrom, dateTo, deferredSearch, sortBy, sortDir]);

  const rows = useMemo(() => buildListRows(filtered, splitDisplayMode), [filtered, splitDisplayMode]);
  const months = useMemo(() => getDistinctMonths(transactions).reverse(), [transactions]);
  // Soma do que está filtrado — responde direto "quanto gastei no Pix em
  // novembro" escolhendo os dois filtros, sem precisar ir pros gráficos.
  const { filteredExpense, filteredIncome } = useMemo(() => {
    let expense = 0;
    let income = 0;
    for (const t of filtered) {
      if (t.type === "expense") expense += t.amount;
      else if (t.type === "income") income += t.amount;
    }
    return { filteredExpense: expense, filteredIncome: income };
  }, [filtered]);

  // Rolagem infinita do "Todas": volta pro primeiro bloco quando a lista
  // muda (filtro, busca, ordenação) e carrega o próximo quando o marcador
  // no fim da lista aparece na tela.
  const [visibleCount, setVisibleCount] = useState(INFINITE_SCROLL_STEP);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setVisibleCount(INFINITE_SCROLL_STEP); }, [rows, pageSize]);
  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (pageSize !== "all" || !sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting)) setVisibleCount(count => Math.min(count + INFINITE_SCROLL_STEP, rows.length));
    }, { rootMargin: "400px" });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [pageSize, rows.length, visibleCount, loading]);

  if (loading) return <TransactionsSkeleton />;

  function toggleSort(key: SortKey) {
    if (sortBy === key) {
      setSortDir(d => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(key);
      setSortDir(key === "description" || key === "category" ? "asc" : "desc");
    }
  }

  const hasCustomFilters = search !== "" || filterType !== "all" || filterCategory !== "all" || filterMonth !== "all" || filterPayment !== "all" || dateFrom !== "" || dateTo !== "";
  const hasSplitTransactions = getTransactionIndex(transactions).bySplitGroup.size > 0;

  function clearFilters() {
    setSearch("");
    setFilterType("all");
    setFilterCategory("all");
    setFilterMonth("all");
    setFilterPayment("all");
    setDateFrom("");
    setDateTo("");
    setPage(1);
  }

  const totalPages = pageSize === "all" ? 1 : Math.max(1, Math.ceil(rows.length / pageSize));
  const pagedRows = pageSize === "all" ? rows.slice(0, visibleCount) : rows.slice((page - 1) * pageSize, page * pageSize);
  const hasMoreRows = pageSize === "all" && visibleCount < rows.length;
  const cardOf = (id: string | null | undefined) => (id ? cards.find(c => c.id === id) ?? null : null);

  // Card de uma transação avulsa na lista mobile — também usado pra cada
  // parte de um grupo dividido quando expandido (`indented`), então o visual
  // de uma parte expandida é idêntico ao de uma transação normal.
  function renderMobileTxCard(tx: Transaction, indented = false) {
    const cat = categories.find(c => c.id === tx.category);
    const recurringBadge = getRecurringBadge(tx, recurringTransactions);
    const splitBadge = splitDisplayMode === "separated" ? getSplitBadge(tx, transactions) : null;
    // Uma parte de compra dividida com nome de item próprio (guardado em
    // `notes`) mostra ele em vez da descrição — que é sempre a da compra
    // inteira, repetida em toda parte. Sem nome de item, cai de volta na
    // descrição, igual antes dessa opção existir.
    const label = tx.split_group_id && tx.notes ? tx.notes : tx.description;
    return (
      <div key={tx.id} className="flex items-center justify-between p-4 gap-3" style={indented ? { paddingLeft: "3.25rem", background: "var(--secondary)" } : undefined}>
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
            style={{ background: cat ? `${cat.color}20` : "var(--secondary)" }}>
            <span style={{ fontSize: "14px" }}>{cat?.icon || "💳"}</span>
          </div>
          <div className="min-w-0">
            <p className="truncate" style={{ fontSize: "0.875rem", fontWeight: 500, color: "var(--foreground)" }}>{label}</p>
            <div className="flex items-center gap-2 flex-wrap mt-0.5">
              <span className="px-1.5 py-0.5 rounded-full text-xs"
                style={{ background: cat ? `${cat.color}20` : "var(--secondary)", color: cat?.color || "var(--muted-foreground)" }}>
                {cat?.name}
              </span>
              <PaymentMethodBadge method={tx.payment_method} card={cardOf(tx.card_id)} size="sm" />
              {recurringBadge && (
                <span className="px-1.5 py-0.5 rounded-full text-xs" style={{ background: "rgba(var(--primary-rgb),0.14)", color: "var(--primary)" }}>
                  {recurringBadge}
                </span>
              )}
              {splitBadge && (
                <span className="px-1.5 py-0.5 rounded-full text-xs" style={{ background: "rgba(var(--primary-rgb),0.14)", color: "var(--primary)" }}>
                  {splitBadge}
                </span>
              )}
              <span style={{ color: "var(--muted-foreground)", fontSize: "0.7rem" }}>
                {toLocalDate(tx.date).toLocaleDateString("pt-BR")}
              </span>
            </div>
          </div>
        </div>
        <div className="flex flex-col items-end gap-2 shrink-0">
          <span style={{ color: tx.type === "income" ? "var(--success)" : "var(--red)", fontWeight: 600, fontSize: "0.875rem", fontFamily: "var(--font-mono)" }}>
            {tx.type === "income" ? "+" : "-"}{formatCurrency(tx.amount)}
          </span>
          <div className="flex gap-1">
            {canCancelRecurring(tx, recurringTransactions) && (
              <button onClick={() => setCancelingRecurringId(tx.recurring_id!)} aria-label={`Cancelar recorrência de "${tx.description}"`} className="p-1.5 rounded-lg" style={{ color: "var(--muted-foreground)", background: "var(--secondary)" }}>
                <Ban size={13} />
              </button>
            )}
            {canRefund(tx) && (
              <button onClick={() => setRefundingTx(tx)} aria-label={`Registrar estorno de "${tx.description}"`} title="Registrar estorno" className="p-1.5 rounded-lg" style={{ color: "var(--muted-foreground)", background: "var(--secondary)" }}>
                <Undo2 size={13} />
              </button>
            )}
            <button onClick={() => setDuplicatingTx(tx)} aria-label={`Duplicar transação "${tx.description}"`} className="p-1.5 rounded-lg" style={{ color: "var(--muted-foreground)", background: "var(--secondary)" }}>
              <Copy size={13} />
            </button>
            <button onClick={() => setEditingTx(tx)} aria-label={`Editar transação "${tx.description}"`} className="p-1.5 rounded-lg" style={{ color: "var(--muted-foreground)", background: "var(--secondary)" }}>
              <Edit2 size={13} />
            </button>
            <button onClick={() => setDeletingId(tx.id)} aria-label={`Excluir transação "${tx.description}"`} className="p-1.5 rounded-lg" style={{ color: "var(--destructive)", background: "rgba(239,68,68,0.1)" }}>
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Linha resumo de um grupo de partes divididas na lista mobile — some com
  // "N linhas iguais" na lista, mostrando só uma, expansível.
  function renderMobileSplitGroup(groupId: string, parts: Transaction[]) {
    const first = parts[0];
    const total = parts.reduce((sum, p) => sum + p.amount, 0);
    const expanded = isGroupExpanded(groupId);
    // Categoria "guarda-chuva" da compra, se definida na criação — dá um
    // ícone/cor coerente à linha-resumo em vez da tesourinha genérica.
    const mainCat = categories.find(c => c.id === first.split_main_category);
    return (
      <div key={groupId}>
        <div onClick={() => splitDisplayMode === "collapsed" && toggleGroupExpanded(groupId)}
          onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && splitDisplayMode === "collapsed") { e.preventDefault(); toggleGroupExpanded(groupId); } }}
          role="button" tabIndex={0} aria-expanded={expanded}
          aria-label={`${expanded ? "Recolher" : "Expandir"} divisão de "${first.description}" em ${parts.length} categorias`}
          className="w-full flex items-center justify-between p-4 gap-3 text-left"
          style={{ cursor: splitDisplayMode === "collapsed" ? "pointer" : "default" }}>
          <div className="flex items-center gap-3 min-w-0">
            <span aria-hidden className="flex items-center justify-center w-5 h-5 shrink-0" style={{ color: "var(--muted-foreground)" }}>
              <ChevronRight size={14} style={{ transform: expanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 150ms ease" }} />
            </span>
            <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0" style={{ background: mainCat ? `${mainCat.color}20` : "rgba(var(--primary-rgb),0.14)" }}>
              <span style={{ fontSize: "14px" }}>{mainCat?.icon || "✂️"}</span>
            </div>
            <div className="min-w-0">
              <p className="truncate" style={{ fontSize: "0.875rem", fontWeight: 500, color: "var(--foreground)" }}>{first.description}</p>
              <div className="flex items-center gap-2 flex-wrap mt-0.5">
                {mainCat && (
                  <span className="px-1.5 py-0.5 rounded-full text-xs" style={{ background: `${mainCat.color}20`, color: mainCat.color }}>
                    {mainCat.name}
                  </span>
                )}
                <span className="px-1.5 py-0.5 rounded-full text-xs whitespace-nowrap" style={{ background: "rgba(var(--primary-rgb),0.14)", color: "var(--primary)" }}>
                  <span className="hidden sm:inline">Dividida em </span>{parts.length} categorias
                </span>
                <PaymentMethodBadge method={commonPaymentMethod(parts)} card={cardOf(parts[0]?.card_id)} size="sm" />
                <span style={{ color: "var(--muted-foreground)", fontSize: "0.7rem" }}>
                  {toLocalDate(first.date).toLocaleDateString("pt-BR")}
                </span>
              </div>
            </div>
          </div>
          {/* Mesmo padrão "valor em cima, ações embaixo" dos cards normais
              (ver renderMobileTxCard) — com 2 botões a mais que uma linha
              comum, colocar tudo numa fileira só espremia o resto do card em
              telas estreitas. */}
          <div className="flex flex-col items-end gap-2 shrink-0">
            <span style={{ color: first.type === "income" ? "var(--success)" : "var(--red)", fontWeight: 600, fontSize: "0.875rem", fontFamily: "var(--font-mono)" }}>
              {first.type === "income" ? "+" : "-"}{formatCurrency(total)}
            </span>
            <div className="flex gap-1">
              <button onClick={(e) => { e.stopPropagation(); setEditingGroup({ groupId, description: first.description, mainCategoryId: first.split_main_category || "" }); }}
                aria-label={`Editar descrição e categoria principal de "${first.description}"`}
                title="Editar descrição e categoria principal da compra"
                className="p-1.5 rounded-lg" style={{ color: "var(--muted-foreground)", background: "var(--secondary)" }}>
                <Edit2 size={13} />
              </button>
              <button onClick={(e) => { e.stopPropagation(); setDeletingGroup({ groupId, description: first.description, partsCount: parts.length }); }}
                aria-label={`Excluir compra dividida "${first.description}"`}
                title="Excluir a compra dividida inteira"
                className="p-1.5 rounded-lg" style={{ color: "var(--destructive)", background: "rgba(239,68,68,0.1)" }}>
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        </div>
        {expanded && (
          <div className="divide-y" style={{ borderColor: "var(--border)" }}>
            {parts.map(part => renderMobileTxCard(part, true))}
          </div>
        )}
      </div>
    );
  }

  // Linha de uma transação avulsa na tabela desktop — também usada pra cada
  // parte de um grupo dividido quando expandido (`indented`).
  function renderDesktopTxRow(tx: Transaction, i: number, indented = false) {
    const cat = categories.find(c => c.id === tx.category);
    const recurringBadge = getRecurringBadge(tx, recurringTransactions);
    const splitBadge = splitDisplayMode === "separated" ? getSplitBadge(tx, transactions) : null;
    // Ver mesmo comentário em renderMobileTxCard.
    const label = tx.split_group_id && tx.notes ? tx.notes : tx.description;
    return (
      <motion.tr key={tx.id} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        transition={{ delay: i * 0.04 }}
        className="hover:bg-[var(--secondary)]"
        style={{ borderBottom: "1px solid var(--border)", background: indented ? "var(--secondary)" : undefined }}>
        <td style={{ padding: "12px 16px", position: "relative" }}>
          <div className="flex items-center gap-2.5" style={{ paddingLeft: indented ? "2.25rem" : 0 }}>
            {/* Guia vertical "de árvore" ligando a parte à linha-resumo acima, no
                mesmo espírito de uma lista de subtarefas — o traço vertical
                sai do centro da seta da linha-resumo (26px) até a metade
                desta linha, com um tracinho horizontal encontrando o ícone. */}
            {indented && <span aria-hidden style={{ position: "absolute", left: "26px", top: 0, bottom: "50%", width: "1px", background: "var(--border)" }} />}
            {indented && <span aria-hidden style={{ position: "absolute", left: "26px", top: "50%", width: "10px", height: "1px", background: "var(--border)" }} />}
            <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
              style={{ background: cat ? `${cat.color}20` : "var(--secondary)" }}>
              <span style={{ fontSize: "13px" }}>{cat?.icon || "💳"}</span>
            </div>
            <span style={{ fontSize: "0.875rem", fontWeight: 500, color: "var(--foreground)", whiteSpace: "nowrap" }}>{label}</span>
          </div>
        </td>
        <td style={{ padding: "12px 16px" }}>
          <div className="flex items-center gap-1.5">
            <span className="px-2 py-1 rounded-full text-xs" style={{ background: cat ? `${cat.color}20` : "var(--secondary)", color: cat?.color || "var(--muted-foreground)" }}>
              {cat?.name || "-"}
            </span>
            <PaymentMethodBadge method={tx.payment_method} card={cardOf(tx.card_id)} />
            {recurringBadge && (
              <span className="px-2 py-1 rounded-full text-xs" style={{ background: "rgba(var(--primary-rgb),0.14)", color: "var(--primary)" }}>
                {recurringBadge}
              </span>
            )}
            {splitBadge && (
              <span className="px-2 py-1 rounded-full text-xs" style={{ background: "rgba(var(--primary-rgb),0.14)", color: "var(--primary)" }}>
                {splitBadge}
              </span>
            )}
          </div>
        </td>
        <td style={{ padding: "12px 16px", color: "var(--muted-foreground)", fontSize: "0.8rem", whiteSpace: "nowrap" }}>
          {toLocalDate(tx.date).toLocaleDateString("pt-BR")}
        </td>
        <td style={{ padding: "12px 16px" }}>
          <span className="px-2 py-1 rounded-full text-xs font-medium" style={{
            background: tx.type === "income" ? "rgba(16,217,164,0.12)" : "rgba(239,68,68,0.12)",
            color: tx.type === "income" ? "var(--success)" : "var(--red)"
          }}>
            {tx.type === "income" ? "Receita" : "Despesa"}
          </span>
        </td>
        <td style={{ padding: "12px 16px", fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: "0.875rem", color: tx.type === "income" ? "var(--success)" : "var(--red)", whiteSpace: "nowrap" }}>
          {tx.type === "income" ? "+" : "-"}{formatCurrency(tx.amount)}
        </td>
        <td style={{ padding: "12px 16px" }}>
          <div className="flex items-center gap-1.5">
            {canCancelRecurring(tx, recurringTransactions) && (
              <button onClick={() => setCancelingRecurringId(tx.recurring_id!)} aria-label={`Cancelar recorrência de "${tx.description}"`} className="p-1.5 rounded-lg hover:bg-[var(--secondary)]" style={{ color: "var(--muted-foreground)" }}><Ban size={14} /></button>
            )}
            {canRefund(tx) && (
              <button onClick={() => setRefundingTx(tx)} aria-label={`Registrar estorno de "${tx.description}"`} title="Registrar estorno" className="p-1.5 rounded-lg hover:bg-[var(--secondary)]" style={{ color: "var(--muted-foreground)" }}><Undo2 size={14} /></button>
            )}
            <button onClick={() => setDuplicatingTx(tx)} aria-label={`Duplicar transação "${tx.description}"`} className="p-1.5 rounded-lg hover:bg-[var(--secondary)]" style={{ color: "var(--muted-foreground)" }}><Copy size={14} /></button>
            <button onClick={() => setEditingTx(tx)} aria-label={`Editar transação "${tx.description}"`} className="p-1.5 rounded-lg hover:bg-blue-500/10" style={{ color: "var(--muted-foreground)" }}><Edit2 size={14} /></button>
            <button onClick={() => setDeletingId(tx.id)} aria-label={`Excluir transação "${tx.description}"`} className="p-1.5 rounded-lg hover:bg-red-500/10" style={{ color: "var(--muted-foreground)" }}><Trash2 size={14} /></button>
          </div>
        </td>
      </motion.tr>
    );
  }

  // Linha resumo de um grupo de partes divididas na tabela desktop, com as
  // partes reais logo abaixo (indentadas) quando expandido.
  function renderDesktopSplitGroup(groupId: string, parts: Transaction[], i: number) {
    const first = parts[0];
    const total = parts.reduce((sum, p) => sum + p.amount, 0);
    const expanded = isGroupExpanded(groupId);
    // Categoria "guarda-chuva" da compra, se definida na criação — dá um
    // ícone/cor coerente à linha-resumo em vez da tesourinha genérica.
    const mainCat = categories.find(c => c.id === first.split_main_category);
    return (
      <Fragment key={groupId}>
        <motion.tr initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          transition={{ delay: i * 0.04 }}
          className="hover:bg-[var(--secondary)] cursor-pointer" onClick={() => toggleGroupExpanded(groupId)}
          style={{ borderBottom: "1px solid var(--border)" }}>
          {/* Seta + ícone + descrição na mesma célula/posição de uma linha
              normal — uma transação sem divisão reserva o mesmo espaço da
              seta (vazio), então a coluna Descrição nunca "pula" de lugar
              entre um tipo de linha e outro. */}
          <td style={{ padding: "12px 16px" }}>
            <div className="flex items-center gap-2.5">
              <button type="button" onClick={(e) => { e.stopPropagation(); toggleGroupExpanded(groupId); }}
                disabled={splitDisplayMode !== "collapsed"}
                aria-expanded={expanded}
                aria-label={`${expanded ? "Recolher" : "Expandir"} divisão de "${first.description}" em ${parts.length} categorias`}
                className="flex items-center justify-center w-5 h-5 rounded-md shrink-0 transition-colors enabled:hover:bg-[var(--border)] disabled:cursor-default"
                style={{ color: "var(--muted-foreground)" }}>
                <ChevronRight size={13} style={{ transform: expanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 150ms ease" }} />
              </button>
              <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style={{ background: mainCat ? `${mainCat.color}20` : "rgba(var(--primary-rgb),0.14)" }}>
                <span style={{ fontSize: "13px" }}>{mainCat?.icon || "✂️"}</span>
              </div>
              <span style={{ fontSize: "0.875rem", fontWeight: 500, color: "var(--foreground)", whiteSpace: "nowrap" }}>{first.description}</span>
            </div>
          </td>
          <td style={{ padding: "12px 16px" }}>
            <div className="flex items-center gap-1.5">
              {mainCat && (
                <span className="px-2 py-1 rounded-full text-xs" style={{ background: `${mainCat.color}20`, color: mainCat.color }}>
                  {mainCat.name}
                </span>
              )}
              <span className="px-2 py-1 rounded-full text-xs" style={{ background: "rgba(var(--primary-rgb),0.14)", color: "var(--primary)" }}>
                Dividida em {parts.length} categorias
              </span>
              <PaymentMethodBadge method={commonPaymentMethod(parts)} card={cardOf(parts[0]?.card_id)} />
            </div>
          </td>
          <td style={{ padding: "12px 16px", color: "var(--muted-foreground)", fontSize: "0.8rem", whiteSpace: "nowrap" }}>
            {toLocalDate(first.date).toLocaleDateString("pt-BR")}
          </td>
          <td style={{ padding: "12px 16px" }}>
            <span className="px-2 py-1 rounded-full text-xs font-medium" style={{
              background: first.type === "income" ? "rgba(16,217,164,0.12)" : "rgba(239,68,68,0.12)",
              color: first.type === "income" ? "var(--success)" : "var(--red)"
            }}>
              {first.type === "income" ? "Receita" : "Despesa"}
            </span>
          </td>
          <td style={{ padding: "12px 16px", fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: "0.875rem", color: first.type === "income" ? "var(--success)" : "var(--red)", whiteSpace: "nowrap" }}>
            {first.type === "income" ? "+" : "-"}{formatCurrency(total)}
          </td>
          <td style={{ padding: "12px 16px" }}>
            <div className="flex items-center gap-1.5">
              <button onClick={(e) => { e.stopPropagation(); setEditingGroup({ groupId, description: first.description, mainCategoryId: first.split_main_category || "" }); }}
                aria-label={`Editar descrição e categoria principal de "${first.description}"`}
                title="Editar descrição e categoria principal da compra"
                className="p-1.5 rounded-lg hover:bg-blue-500/10" style={{ color: "var(--muted-foreground)" }}>
                <Edit2 size={14} />
              </button>
              <button onClick={(e) => { e.stopPropagation(); setDeletingGroup({ groupId, description: first.description, partsCount: parts.length }); }}
                aria-label={`Excluir compra dividida "${first.description}"`}
                title="Excluir a compra dividida inteira"
                className="p-1.5 rounded-lg hover:bg-red-500/10" style={{ color: "var(--muted-foreground)" }}>
                <Trash2 size={14} />
              </button>
            </div>
          </td>
        </motion.tr>
        {expanded && parts.map((part, partIndex) => renderDesktopTxRow(part, i + partIndex * 0.01, true))}
      </Fragment>
    );
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 style={{ fontSize: "clamp(1.2rem,4vw,1.5rem)", fontWeight: 700, color: "var(--foreground)" }}>Transações</h1>
          <p style={{ color: "var(--muted-foreground)", fontSize: "0.875rem" }}>
            {filtered.length} registros encontrados
            {hasCustomFilters && filtered.length > 0 && (
              <>
                {filteredExpense > 0 && <> · gastos <span style={{ color: "var(--red)", fontFamily: "var(--font-mono)" }}>{formatCurrency(filteredExpense)}</span></>}
                {filteredIncome > 0 && <> · receitas <span style={{ color: "var(--success)", fontFamily: "var(--font-mono)" }}>{formatCurrency(filteredIncome)}</span></>}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 w-full sm:w-auto">
          <Button variant="secondary" onClick={() => setShowBulkPayment(true)} disabled={filtered.length === 0}
            title="Definir a forma de pagamento de várias transações de uma vez" className="flex-1 sm:flex-none">
            <Wallet size={16} /> Forma em lote
          </Button>
          <Button variant="secondary" onClick={() => setShowImport(true)} className="flex-1 sm:flex-none">
            <Upload size={16} /> Importar
          </Button>
          <Button onClick={() => setShowAdd(true)} className="flex-1 sm:flex-none">
            <Plus size={16} /> Nova Transação
          </Button>
        </div>
      </div>

      {/* Filters */}
      <div className="rounded-2xl p-3 sm:p-4 space-y-3" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
        {/* Search */}
        <div className="flex items-center gap-2 rounded-xl px-3 py-2.5"
          style={{ background: "var(--secondary)", border: "1px solid var(--border)" }}>
          <Search size={15} className="shrink-0" style={{ color: "var(--muted-foreground)" }} />
          <input
            style={{ background: "transparent", outline: "none", color: "var(--foreground)", width: "100%", fontSize: "0.875rem" }}
            placeholder="Buscar transações..."
            value={search}
            onChange={e => { setSearch(e.target.value); setPage(1); }}
          />
        </div>
        {/* Filter selects */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <Select value={filterType} onValueChange={(value) => { setFilterType(value as "all" | "income" | "expense"); setPage(1); }}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos os tipos</SelectItem>
              <SelectItem value="income">Receitas</SelectItem>
              <SelectItem value="expense">Despesas</SelectItem>
            </SelectContent>
          </Select>
          <Select value={filterCategory} onValueChange={(value) => { setFilterCategory(value); setPage(1); }}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas as categorias</SelectItem>
              {categories.map(c => <SelectItem key={c.id} value={c.id}>{c.icon} {c.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={filterMonth} onValueChange={(value) => { setFilterMonth(value); setPage(1); }}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos os meses</SelectItem>
              {months.map(m => (
                <SelectItem key={m} value={m}>{getMonthName(m)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={filterPayment} onValueChange={(value) => { setFilterPayment(value as "all" | PaymentMethodKey); setPage(1); }}>
            <SelectTrigger className="w-full" aria-label="Filtrar por forma de pagamento"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas as formas</SelectItem>
              {PAYMENT_METHODS.map(m => <SelectItem key={m.id} value={m.id}>{m.icon} {m.label}</SelectItem>)}
              <SelectItem value={UNSPECIFIED_PAYMENT_METHOD}>{UNSPECIFIED_PAYMENT_METHOD_INFO.label}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {/* Intervalo de datas livre — combina com o filtro de mês acima, útil
            pra auditar um período específico (ex: entre dois pagamentos) em
            vez de só um mês inteiro do calendário. */}
        <div className="grid grid-cols-2 sm:grid-cols-[1fr_1fr_auto] gap-2 items-end">
          <div className="space-y-1.5">
            <Label htmlFor="tx-date-from" className="text-xs" style={{ color: "var(--muted-foreground)" }}>De</Label>
            <Input id="tx-date-from" type="date" value={dateFrom}
              onChange={e => { setDateFrom(e.target.value); setPage(1); }} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="tx-date-to" className="text-xs" style={{ color: "var(--muted-foreground)" }}>Até</Label>
            <Input id="tx-date-to" type="date" value={dateTo}
              onChange={e => { setDateTo(e.target.value); setPage(1); }} />
          </div>
          {hasCustomFilters && (
            <Button type="button" variant="ghost" size="sm" onClick={clearFilters} className="col-span-2 sm:col-span-1">
              <X size={14} /> Limpar filtros
            </Button>
          )}
        </div>
        {/* Fica aqui em cima (não lá embaixo, perto da paginação) de propósito
            — com a lista podendo crescer bastante, um controle lá embaixo
            exigiria rolar a tela toda vez que quisesse mudar de novo. */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 pt-2.5" style={{ borderTop: "1px solid var(--border)" }}>
          {/* Só aparece pra quem já usa "dividir entre categorias" — em vez de
              uma linha por parte (poluindo a lista), o padrão junta tudo numa
              linha só que dá pra expandir. */}
          {hasSplitTransactions ? (
            <div className="flex items-center gap-2 min-w-0 max-w-full">
              <span className="shrink-0" style={{ color: "var(--muted-foreground)", fontSize: "0.78rem" }}>Divisões:</span>
              <div className="inline-flex items-center rounded-full p-[3px] min-w-0 max-w-full overflow-x-auto" style={{ background: "var(--secondary)" }}>
                {SPLIT_DISPLAY_MODE_OPTIONS.map(opt => (
                  <button key={opt.value} type="button" title={opt.title}
                    onClick={() => { setSplitDisplayMode(opt.value); setPage(1); }}
                    aria-pressed={splitDisplayMode === opt.value}
                    className="px-2 sm:px-3 py-1 rounded-full text-xs font-medium whitespace-nowrap transition-all duration-150"
                    style={{
                      background: splitDisplayMode === opt.value ? "var(--card)" : "transparent",
                      color: splitDisplayMode === opt.value ? "var(--foreground)" : "var(--muted-foreground)",
                      boxShadow: splitDisplayMode === opt.value ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
                    }}>
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          ) : <div />}
          <div className="flex items-center gap-2">
            <span style={{ color: "var(--muted-foreground)", fontSize: "0.78rem" }}>Mostrar</span>
            <Select value={String(pageSize)} onValueChange={(value) => { setPageSize(value === "all" ? "all" : Number(value) as PageSize); setPage(1); }}>
              <SelectTrigger className="h-7 w-[76px] text-xs px-2.5"><SelectValue /></SelectTrigger>
              <SelectContent>
                {PAGE_SIZE_OPTIONS.map(size => <SelectItem key={size} value={String(size)}>{size}</SelectItem>)}
                <SelectItem value="all">Todas</SelectItem>
              </SelectContent>
            </Select>
            <span style={{ color: "var(--muted-foreground)", fontSize: "0.78rem" }}>por página</span>
          </div>
        </div>
      </div>

      {/* Transactions — cards on mobile, table on desktop */}
      <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}
        className="rounded-2xl overflow-hidden" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>

        {/* Mobile card list */}
        <div className="block sm:hidden">
          {pagedRows.length === 0 ? (
            transactions.length === 0 ? (
              <EmptyState icon="📭" title="Nenhuma transação ainda" subtitle="Adicione a primeira pra começar a acompanhar suas finanças" />
            ) : (
              <EmptyState icon="🔍" title="Nenhuma transação encontrada" subtitle="Tente ajustar a busca ou os filtros" />
            )
          ) : (
            <div className="divide-y" style={{ borderColor: "var(--border)" }}>
              {pagedRows.map(row => row.kind === "tx"
                ? renderMobileTxCard(row.tx)
                : renderMobileSplitGroup(row.groupId, row.parts))}
            </div>
          )}
        </div>

        {/* Desktop table */}
        <div className="hidden sm:block overflow-x-auto">
          <table style={{ width: "100%", borderCollapse: "collapse", minWidth: "640px" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid var(--border)" }}>
                {TABLE_COLUMNS.map(col => (
                  <th key={col.label} style={{ padding: "13px 16px", textAlign: "left", color: "var(--muted-foreground)", fontSize: "0.78rem", fontWeight: 500, whiteSpace: "nowrap" }}>
                    {col.key ? (
                      <button type="button" onClick={() => toggleSort(col.key!)}
                        className="flex items-center gap-1 transition-colors hover:text-[var(--foreground)]"
                        style={{ background: "none", border: "none", padding: 0, font: "inherit", color: "inherit", cursor: "pointer" }}>
                        {col.label}
                        {sortBy === col.key && (sortDir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
                      </button>
                    ) : col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <AnimatePresence>
                {pagedRows.map((row, i) => row.kind === "tx"
                  ? renderDesktopTxRow(row.tx, i)
                  : renderDesktopSplitGroup(row.groupId, row.parts, i))}
              </AnimatePresence>
              {pagedRows.length === 0 && (
                <tr><td colSpan={6}>
                  {transactions.length === 0 ? (
                    <EmptyState icon="📭" title="Nenhuma transação ainda" subtitle="Adicione a primeira pra começar a acompanhar suas finanças" />
                  ) : (
                    <EmptyState icon="🔍" title="Nenhuma transação encontrada" subtitle="Tente ajustar a busca ou os filtros" />
                  )}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>

        {hasMoreRows && (
          <div ref={loadMoreRef} className="px-4 py-3 text-center" style={{ borderTop: "1px solid var(--border)", color: "var(--muted-foreground)", fontSize: "0.8rem" }}>
            Mostrando {pagedRows.length} de {rows.length} — role pra carregar mais
          </div>
        )}

        {/* Pagination — o seletor de "quantos por página" fica lá em cima,
            junto dos filtros; aqui só o indicador e os números de página. */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between px-4 py-3" style={{ borderTop: "1px solid var(--border)" }}>
            <span style={{ color: "var(--muted-foreground)", fontSize: "0.8rem" }}>Página {page} de {totalPages}</span>
            <div className="flex gap-1 flex-wrap items-center">
              {pageWindow(page, totalPages).map((p, i) => p === "gap" ? (
                <span key={`gap-${i}`} className="w-6 text-center" style={{ color: "var(--muted-foreground)" }}>…</span>
              ) : (
                <button key={p} onClick={() => setPage(p)}
                  aria-label={`Ir para página ${p}`} aria-current={page === p ? "page" : undefined}
                  className="min-w-8 h-8 px-1.5 rounded-lg text-sm font-medium transition-colors"
                  style={{ background: page === p ? "var(--primary)" : "var(--secondary)", color: page === p ? "#fff" : "var(--muted-foreground)" }}>
                  {p}
                </button>
              ))}
            </div>
          </div>
        )}
      </motion.div>

      <ImportTransactionsModal open={showImport} onClose={() => setShowImport(false)} />

      <Modal open={showAdd} onClose={() => setShowAdd(false)} title="Nova Transação">
        <TransactionForm onAdd={addTransaction} onUpdate={updateTransaction} onAddRecurring={addRecurringTransaction} onAddSplit={addSplitTransaction} onClose={() => setShowAdd(false)} />
      </Modal>

      <Modal open={editingTx !== null} onClose={() => setEditingTx(null)} title="Editar Transação">
        {editingTx && (
          <TransactionForm initial={editingTx} onAdd={addTransaction} onUpdate={updateTransaction} onAddRecurring={addRecurringTransaction} onAddSplit={addSplitTransaction} onClose={() => setEditingTx(null)} />
        )}
      </Modal>

      <Modal open={showBulkPayment} onClose={() => setShowBulkPayment(false)} title="Forma de pagamento em lote">
        {showBulkPayment && (
          <BulkPaymentMethodForm transactions={filtered} onApply={setPaymentMethodBulk} cards={cards} onApplyCard={setCardBulk} onClose={() => setShowBulkPayment(false)} />
        )}
      </Modal>

      <Modal open={editingGroup !== null} onClose={() => setEditingGroup(null)} title="Editar Compra Dividida">
        {editingGroup && (
          <EditSplitGroupForm initial={editingGroup} onSave={updateSplitGroup} onClose={() => setEditingGroup(null)} />
        )}
      </Modal>

      <Modal open={refundingTx !== null} onClose={() => setRefundingTx(null)} title="Registrar estorno">
        {refundingTx && (
          <RefundForm
            transaction={refundingTx}
            onConfirm={async (amount, date) => {
              await refundTransaction(refundingTx.id, amount, date);
              toast.success(amount >= refundingTx.amount - 0.005 ? "Compra estornada e removida." : "Estorno registrado.");
              setRefundingTx(null);
            }}
            onClose={() => setRefundingTx(null)}
          />
        )}
      </Modal>

      <Modal open={duplicatingTx !== null} onClose={() => setDuplicatingTx(null)} title="Duplicar Transação">
        {duplicatingTx && (
          <TransactionForm
            prefill={{ ...duplicatingTx, date: getTodayDateInput() }}
            onAdd={addTransaction}
            onUpdate={updateTransaction}
            onAddRecurring={addRecurringTransaction}
            onAddSplit={addSplitTransaction}
            onClose={() => setDuplicatingTx(null)}
          />
        )}
      </Modal>

      <ConfirmDeleteDialog
        open={cancelingRecurringId !== null}
        onClose={() => setCancelingRecurringId(null)}
        onConfirm={() => cancelRecurringTransaction(cancelingRecurringId!)}
        title="Cancelar recorrência?"
        description="As transações já lançadas continuam existindo — só paramos de gerar as próximas."
        successMessage="Recorrência cancelada."
        errorLog="Erro ao cancelar transação recorrente:"
        icon="🔁"
        confirmLabel="Cancelar recorrência"
        confirmingLabel="Cancelando..."
      />

      <ConfirmDeleteDialog
        open={deletingId !== null}
        onClose={() => setDeletingId(null)}
        onConfirm={async () => requestDeleteTransaction(deletingId!, "Transação excluída")}
        title="Excluir transação?"
        description="Você tem alguns segundos pra desfazer depois de confirmar."
        errorLog="Erro ao excluir transação:"
      />

      <ConfirmDeleteDialog
        open={deletingGroup !== null}
        onClose={() => setDeletingGroup(null)}
        onConfirm={() => deleteSplitGroup(deletingGroup!.groupId)}
        title="Excluir compra dividida?"
        description={`Isso apaga as ${deletingGroup?.partsCount ?? 0} partes de "${deletingGroup?.description}" de uma vez — sem "desfazer" depois, diferente de uma transação avulsa.`}
        successMessage="Compra dividida excluída."
        errorLog="Erro ao excluir compra dividida:"
      />
    </div>
  );
}
