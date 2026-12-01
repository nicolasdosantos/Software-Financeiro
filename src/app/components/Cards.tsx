import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { motion } from "motion/react";
import { Plus, Edit2, Trash2, ChevronLeft, ChevronRight, CreditCard, CheckCircle2, AlertTriangle, CalendarClock, Wallet } from "lucide-react";
import { toast } from "sonner";
import { useFinance, formatCurrency, getTodayDateInput, toLocalDate } from "../context/FinanceContext";
import {
  formatInvoiceMonth, getCardUsedLimit, getCurrentInvoiceMonth, getInvoiceMonthForDate,
  getInvoicePeriod, getUnpaidClosedInvoices, INVOICE_STATUS_LABEL, listInvoiceMonths, summarizeInvoice,
} from "../../lib/cards";
import type { Card, InvoiceStatus, InvoiceSummary } from "../../lib/cards";
import { useOpenAddFromNav } from "../hooks/useOpenAddFromNav";
import { Modal } from "./shared/Modal";
import { ConfirmDeleteDialog } from "./shared/ConfirmDeleteDialog";
import { EmptyState } from "./shared/EmptyState";
import { ColorPicker } from "./shared/ColorPicker";
import { Skeleton } from "./ui/skeleton";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

const CARD_COLORS = ["#8b5cf6", "#cc092f", "#820ad1", "#f97316", "#204bca", "#10b981", "#0f172a", "#ec4899"];

const STATUS_STYLE: Record<InvoiceStatus, { color: string; bg: string }> = {
  future: { color: "var(--muted-foreground)", bg: "var(--secondary)" },
  open: { color: "var(--primary)", bg: "rgba(var(--primary-rgb),0.14)" },
  closed: { color: "var(--warning)", bg: "rgba(245,158,11,0.14)" },
  paid: { color: "var(--success)", bg: "rgba(16,217,164,0.14)" },
  overdue: { color: "var(--red)", bg: "rgba(239,68,68,0.14)" },
  empty: { color: "var(--muted-foreground)", bg: "var(--secondary)" },
};

function formatDay(date: string): string {
  return toLocalDate(date).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
}

function StatusBadge({ status }: { status: InvoiceStatus }) {
  const style = STATUS_STYLE[status];
  return (
    <span className="px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap" style={{ color: style.color, background: style.bg }}>
      {INVOICE_STATUS_LABEL[status]}
    </span>
  );
}

function CardsSkeleton() {
  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-3.5 w-56" />
        </div>
        <Skeleton className="h-10 w-36 rounded-xl" />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {Array.from({ length: 2 }, (_, i) => <Skeleton key={i} className="h-44 rounded-2xl" />)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Formulário de cartão
// ---------------------------------------------------------------------------

interface CardFormProps {
  initial?: Card;
  onSave: (card: Omit<Card, "id">) => Promise<void>;
  onClose: () => void;
}

function CardForm({ initial, onSave, onClose }: CardFormProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [color, setColor] = useState(initial?.color ?? CARD_COLORS[0]);
  const [limit, setLimit] = useState(initial?.limit != null ? String(initial.limit) : "");
  const [closingDay, setClosingDay] = useState(initial ? String(initial.closingDay) : "");
  const [dueDay, setDueDay] = useState(initial ? String(initial.dueDay) : "");
  const [submitting, setSubmitting] = useState(false);

  const closing = parseInt(closingDay, 10);
  const due = parseInt(dueDay, 10);
  const daysValid = closing >= 1 && closing <= 31 && due >= 1 && due <= 31;

  // Prévia com datas reais, pra pessoa conferir se entendeu o fechamento
  // certo (é o campo que mais gera dúvida em apps desse tipo).
  const preview = useMemo(() => {
    if (!daysValid) return null;
    const today = getTodayDateInput();
    const month = getInvoiceMonthForDate(today, closing, due);
    const period = getInvoicePeriod(month, closing, due);
    return { month, period };
  }, [daysValid, closing, due]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    if (!name.trim()) {
      toast.error("Dê um nome ao cartão (ex: Nubank, Bradesco).");
      return;
    }
    if (!daysValid) {
      toast.error("Informe dias de fechamento e vencimento entre 1 e 31.");
      return;
    }
    const parsedLimit = limit.trim() ? parseFloat(limit) : null;
    if (parsedLimit !== null && (Number.isNaN(parsedLimit) || parsedLimit < 0)) {
      toast.error("Informe um limite válido, ou deixe em branco.");
      return;
    }

    setSubmitting(true);
    try {
      await onSave({ name: name.trim(), color, limit: parsedLimit, closingDay: closing, dueDay: due });
      toast.success(initial ? "Cartão atualizado!" : "Cartão cadastrado!");
      onClose();
    } catch (err) {
      console.error("Erro ao salvar cartão:", err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="card-name">Nome do cartão</Label>
        <Input id="card-name" value={name} onChange={e => setName(e.target.value)} placeholder="Ex: Bradesco Visa, Nubank" required />
      </div>
      <div className="space-y-1.5">
        <Label>Cor</Label>
        <ColorPicker value={color} presets={CARD_COLORS} onChange={setColor} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="card-closing">Dia do fechamento</Label>
          <Input id="card-closing" type="number" min="1" max="31" step="1" value={closingDay}
            onChange={e => setClosingDay(e.target.value)} placeholder="Ex: 27" required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="card-due">Dia do vencimento</Label>
          <Input id="card-due" type="number" min="1" max="31" step="1" value={dueDay}
            onChange={e => setDueDay(e.target.value)} placeholder="Ex: 10" required />
        </div>
      </div>
      {preview && (
        <p className="rounded-xl p-3" style={{ background: "var(--secondary)", color: "var(--muted-foreground)", fontSize: "0.78rem" }}>
          Compras até <strong style={{ color: "var(--foreground)" }}>{formatDay(addDays(preview.period.closingDate, -1))}</strong> entram
          na fatura de <strong style={{ color: "var(--foreground)" }}>{formatInvoiceMonth(preview.month)}</strong>, que
          vence em <strong style={{ color: "var(--foreground)" }}>{formatDay(preview.period.dueDate)}</strong>. A partir do dia{" "}
          {closing} (o melhor dia de compra), já vão para a fatura seguinte.
        </p>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="card-limit">Limite <span style={{ fontWeight: 400, color: "var(--muted-foreground)" }}>(opcional)</span></Label>
        <Input id="card-limit" type="number" min="0" step="0.01" value={limit} onChange={e => setLimit(e.target.value)} placeholder="Ex: 4050,00" />
      </div>
      <div className="flex gap-3 pt-1">
        <Button type="button" variant="secondary" onClick={onClose} disabled={submitting} className="flex-1">Cancelar</Button>
        <Button type="submit" disabled={submitting} className="flex-1">{submitting ? "Salvando..." : initial ? "Salvar" : "Cadastrar"}</Button>
      </div>
    </form>
  );
}

function addDays(date: string, days: number): string {
  const d = toLocalDate(date);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Pagamento de fatura
// ---------------------------------------------------------------------------

interface PaymentFormProps {
  card: Card;
  invoice: InvoiceSummary;
  onSave: (p: { cardId: string; invoiceMonth: string; amount: number; paidAt: string; notes?: string }) => Promise<void>;
  onClose: () => void;
}

function PaymentForm({ card, invoice, onSave, onClose }: PaymentFormProps) {
  const [amount, setAmount] = useState(invoice.remaining > 0 ? invoice.remaining.toFixed(2) : "");
  const [paidAt, setPaidAt] = useState(getTodayDateInput());
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    const value = parseFloat(amount);
    if (Number.isNaN(value) || value <= 0) {
      toast.error("Informe um valor maior que zero.");
      return;
    }
    setSubmitting(true);
    try {
      await onSave({ cardId: card.id, invoiceMonth: invoice.invoiceMonth, amount: value, paidAt, notes: notes.trim() || undefined });
      toast.success(value + 0.005 >= invoice.remaining ? "Fatura paga!" : "Pagamento parcial registrado.");
      onClose();
    } catch (err) {
      console.error("Erro ao registrar pagamento:", err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <p style={{ color: "var(--muted-foreground)", fontSize: "0.85rem" }}>
        Fatura de <strong style={{ color: "var(--foreground)" }}>{formatInvoiceMonth(invoice.invoiceMonth)}</strong> do {card.name} —
        falta pagar <strong style={{ color: "var(--foreground)" }}>{formatCurrency(invoice.remaining)}</strong>.
      </p>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="pay-amount">Valor pago (R$)</Label>
          <Input id="pay-amount" type="number" min="0" step="0.01" value={amount} onChange={e => setAmount(e.target.value)} required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="pay-date">Data do pagamento</Label>
          <Input id="pay-date" type="date" value={paidAt} onChange={e => setPaidAt(e.target.value)} required />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="pay-notes">Observação <span style={{ fontWeight: 400, color: "var(--muted-foreground)" }}>(opcional)</span></Label>
        <Input id="pay-notes" value={notes} onChange={e => setNotes(e.target.value)} placeholder="Ex: Pix antecipado pelo Nubank" />
      </div>
      <p className="rounded-xl p-3" style={{ background: "var(--secondary)", color: "var(--muted-foreground)", fontSize: "0.75rem" }}>
        O pagamento da fatura não entra como despesa: as compras já foram contadas uma por uma. Ele só marca a fatura como paga e libera o limite.
      </p>
      <div className="flex gap-3 pt-1">
        <Button type="button" variant="secondary" onClick={onClose} disabled={submitting} className="flex-1">Cancelar</Button>
        <Button type="submit" disabled={submitting} className="flex-1">{submitting ? "Salvando..." : "Registrar pagamento"}</Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

export function Cards() {
  const {
    cards, invoicePayments, transactions, categories, loading,
    addCard, updateCard, deleteCard, addInvoicePayment, deleteInvoicePayment,
  } = useFinance();
  const today = getTodayDateInput();

  const [showAdd, setShowAdd] = useState(false);
  useOpenAddFromNav(setShowAdd);
  const [editingCard, setEditingCard] = useState<Card | null>(null);
  const [deletingCard, setDeletingCard] = useState<Card | null>(null);
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [selectedInvoice, setSelectedInvoice] = useState<string | null>(null);
  const [paying, setPaying] = useState<{ card: Card; invoice: InvoiceSummary } | null>(null);
  const [deletingPaymentId, setDeletingPaymentId] = useState<string | null>(null);

  const selectedCard = cards.find(c => c.id === selectedCardId) ?? cards[0] ?? null;

  const invoiceMonths = useMemo(
    () => selectedCard ? listInvoiceMonths(selectedCard, transactions, invoicePayments, today) : [],
    [selectedCard, transactions, invoicePayments, today],
  );

  // Ao trocar de cartão, abre na fatura que mais importa: a mais antiga ainda
  // por pagar (fechada/vencida); se não tiver nenhuma, a fatura aberta atual.
  useEffect(() => {
    if (!selectedCard) return;
    const unpaid = getUnpaidClosedInvoices(selectedCard, transactions, invoicePayments, today);
    setSelectedInvoice(unpaid[0]?.invoiceMonth ?? getCurrentInvoiceMonth(today, selectedCard.closingDay, selectedCard.dueDay));
    // Só ao trocar de cartão — não a cada pagamento/transação nova.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCard?.id]);

  if (loading) return <CardsSkeleton />;

  const invoiceMonth = selectedInvoice && selectedCard ? selectedInvoice : null;
  const invoice = selectedCard && invoiceMonth
    ? summarizeInvoice(selectedCard, invoiceMonth, transactions, invoicePayments, today)
    : null;
  const monthIndex = invoiceMonth ? invoiceMonths.indexOf(invoiceMonth) : -1;

  // Navega também pra meses sem movimento entre/depois dos listados (ex:
  // olhar a próxima fatura vazia), não só os que têm compras.
  function shiftInvoice(delta: number) {
    if (!invoiceMonth) return;
    const [y, m] = invoiceMonth.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    setSelectedInvoice(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }

  const allUnpaid = cards.flatMap(card =>
    getUnpaidClosedInvoices(card, transactions, invoicePayments, today).map(inv => ({ card, inv })));

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 style={{ fontSize: "clamp(1.2rem,4vw,1.5rem)", fontWeight: 700, color: "var(--foreground)" }}>Cartões</h1>
          <p style={{ color: "var(--muted-foreground)", fontSize: "0.875rem" }}>Faturas, gastos e pagamentos de cada cartão de crédito</p>
        </div>
        <Button onClick={() => setShowAdd(true)} className="w-full sm:w-auto"><Plus size={16} /> Novo Cartão</Button>
      </div>

      {cards.length === 0 ? (
        <div className="rounded-2xl" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
          <EmptyState icon="💳" title="Nenhum cartão cadastrado"
            subtitle="Cadastre seu cartão com o dia de fechamento e de vencimento para acompanhar cada fatura" />
        </div>
      ) : (
        <>
          {/* Faturas a pagar */}
          {allUnpaid.length > 0 && (
            <div className="rounded-2xl p-3 sm:p-4 space-y-2" style={{ background: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.3)" }}>
              {allUnpaid.map(({ card, inv }) => (
                <div key={card.id + inv.invoiceMonth} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-2" style={{ fontSize: "0.85rem", color: "var(--foreground)" }}>
                    <AlertTriangle size={15} style={{ color: inv.status === "overdue" ? "var(--red)" : "var(--warning)" }} />
                    Fatura de {formatInvoiceMonth(inv.invoiceMonth)} do <strong>{card.name}</strong>
                    {inv.status === "overdue" ? " venceu em " : " vence em "}{formatDay(inv.period.dueDate)}:
                    <strong style={{ fontFamily: "var(--font-mono)" }}>{formatCurrency(inv.remaining)}</strong>
                  </span>
                  <Button size="sm" onClick={() => { setSelectedCardId(card.id); setSelectedInvoice(inv.invoiceMonth); setPaying({ card, invoice: inv }); }}>
                    <CheckCircle2 size={14} /> Pagar
                  </Button>
                </div>
              ))}
            </div>
          )}

          {/* Cartões */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {cards.map((card, i) => {
              const current = summarizeInvoice(card, getCurrentInvoiceMonth(today, card.closingDay, card.dueDay), transactions, invoicePayments, today);
              const used = getCardUsedLimit(card, transactions, invoicePayments);
              const usedPct = card.limit ? Math.min(100, (used / card.limit) * 100) : 0;
              const selected = selectedCard?.id === card.id;
              return (
                <motion.button key={card.id} type="button" onClick={() => setSelectedCardId(card.id)}
                  initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}
                  aria-pressed={selected}
                  className="text-left rounded-2xl p-4 sm:p-5 relative overflow-hidden transition-transform hover:-translate-y-0.5"
                  style={{
                    background: `linear-gradient(135deg, ${card.color} 0%, ${card.color}b3 55%, ${card.color}66 100%)`,
                    color: "#fff",
                    boxShadow: selected ? `0 0 0 2px var(--background), 0 0 0 4px ${card.color}` : "0 4px 14px rgba(0,0,0,0.18)",
                  }}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate" style={{ fontWeight: 700, fontSize: "1.05rem" }}>{card.name}</p>
                      <p style={{ opacity: 0.85, fontSize: "0.72rem" }}>Fecha dia {card.closingDay} · vence dia {card.dueDay}</p>
                    </div>
                    <CreditCard size={22} style={{ opacity: 0.9 }} />
                  </div>
                  <div className="mt-5">
                    <p style={{ opacity: 0.85, fontSize: "0.72rem" }}>
                      Fatura atual ({formatInvoiceMonth(current.invoiceMonth)}) · vence {formatDay(current.period.dueDate)}
                    </p>
                    <p style={{ fontWeight: 800, fontSize: "1.45rem", fontFamily: "var(--font-mono)" }}>{formatCurrency(current.total)}</p>
                  </div>
                  {card.limit ? (
                    <div className="mt-3">
                      <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: "rgba(255,255,255,0.25)" }}>
                        <div className="h-full rounded-full" style={{ width: `${usedPct}%`, background: "#fff" }} />
                      </div>
                      <p className="mt-1" style={{ opacity: 0.9, fontSize: "0.7rem" }}>
                        Limite usado {formatCurrency(used)} de {formatCurrency(card.limit)} · disponível {formatCurrency(Math.max(0, card.limit - used))}
                      </p>
                    </div>
                  ) : (
                    <p className="mt-3" style={{ opacity: 0.9, fontSize: "0.7rem" }}>Em aberto no cartão: {formatCurrency(used)}</p>
                  )}
                </motion.button>
              );
            })}
          </div>

          {/* Detalhe da fatura */}
          {selectedCard && invoice && (
            <motion.div key={selectedCard.id} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}
              className="rounded-2xl p-4 sm:p-5 space-y-4" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-3 h-3 rounded-full shrink-0" style={{ background: selectedCard.color }} />
                  <h3 className="truncate" style={{ color: "var(--foreground)", fontWeight: 600 }}>{selectedCard.name}</h3>
                  <button type="button" onClick={() => setEditingCard(selectedCard)} aria-label={`Editar cartão ${selectedCard.name}`}
                    className="p-1.5 rounded-lg hover:bg-[var(--secondary)]" style={{ color: "var(--muted-foreground)" }}><Edit2 size={14} /></button>
                  <button type="button" onClick={() => setDeletingCard(selectedCard)} aria-label={`Excluir cartão ${selectedCard.name}`}
                    className="p-1.5 rounded-lg hover:bg-red-500/10" style={{ color: "var(--muted-foreground)" }}><Trash2 size={14} /></button>
                </div>
                {/* Navegação entre faturas */}
                <div className="flex items-center gap-1 rounded-xl p-1" style={{ background: "var(--secondary)" }}>
                  <button type="button" onClick={() => shiftInvoice(-1)} aria-label="Fatura anterior"
                    className="p-1.5 rounded-lg hover:bg-[var(--card)]" style={{ color: "var(--muted-foreground)" }}><ChevronLeft size={16} /></button>
                  <span className="px-2 text-sm font-medium whitespace-nowrap" style={{ color: "var(--foreground)", minWidth: 120, textAlign: "center" }}>
                    Fatura de {formatInvoiceMonth(invoice.invoiceMonth)}
                  </span>
                  <button type="button" onClick={() => shiftInvoice(1)} aria-label="Próxima fatura"
                    className="p-1.5 rounded-lg hover:bg-[var(--card)]" style={{ color: "var(--muted-foreground)" }}><ChevronRight size={16} /></button>
                </div>
              </div>

              {/* Resumo */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3">
                <div className="rounded-xl p-3" style={{ background: "var(--secondary)" }}>
                  <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>Status</p>
                  <div className="mt-1"><StatusBadge status={invoice.status} /></div>
                </div>
                <div className="rounded-xl p-3" style={{ background: "var(--secondary)" }}>
                  <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>Total da fatura</p>
                  <p style={{ color: "var(--foreground)", fontWeight: 700, fontFamily: "var(--font-mono)" }}>{formatCurrency(invoice.total)}</p>
                </div>
                <div className="rounded-xl p-3" style={{ background: "var(--secondary)" }}>
                  <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>Pago</p>
                  <p style={{ color: "var(--success)", fontWeight: 700, fontFamily: "var(--font-mono)" }}>{formatCurrency(invoice.paid)}</p>
                </div>
                <div className="rounded-xl p-3" style={{ background: "var(--secondary)" }}>
                  <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>Falta pagar</p>
                  <p style={{ color: invoice.remaining > 0 ? "var(--red)" : "var(--foreground)", fontWeight: 700, fontFamily: "var(--font-mono)" }}>
                    {formatCurrency(invoice.remaining)}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-1.5" style={{ color: "var(--muted-foreground)", fontSize: "0.8rem" }}>
                  <CalendarClock size={14} />
                  Compras de {formatDay(invoice.period.startDate)} a {formatDay(addDays(invoice.period.closingDate, -1))} ·{" "}
                  {today < invoice.period.closingDate ? "fecha" : "fechou"} em {formatDay(invoice.period.closingDate)} ·{" "}
                  {today <= invoice.period.dueDate ? "vence" : "venceu"} em {formatDay(invoice.period.dueDate)}
                </p>
                {invoice.remaining > 0 && (
                  <Button size="sm" onClick={() => setPaying({ card: selectedCard, invoice })}><Wallet size={14} /> Registrar pagamento</Button>
                )}
              </div>

              {/* Pagamentos */}
              {invoice.payments.length > 0 && (
                <div className="space-y-1.5">
                  <p style={{ color: "var(--foreground)", fontWeight: 600, fontSize: "0.85rem" }}>Pagamentos</p>
                  {invoice.payments.map(p => (
                    <div key={p.id} className="flex items-center justify-between gap-2 rounded-xl px-3 py-2" style={{ background: "rgba(16,217,164,0.08)" }}>
                      <span style={{ fontSize: "0.82rem", color: "var(--foreground)" }}>
                        <CheckCircle2 size={13} className="inline mr-1.5" style={{ color: "var(--success)" }} />
                        {toLocalDate(p.paidAt).toLocaleDateString("pt-BR")}{p.notes ? ` · ${p.notes}` : ""}
                      </span>
                      <span className="flex items-center gap-2">
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: "0.82rem", color: "var(--success)" }}>{formatCurrency(p.amount)}</span>
                        <button type="button" onClick={() => setDeletingPaymentId(p.id)} aria-label="Excluir pagamento"
                          className="p-1 rounded-lg hover:bg-red-500/10" style={{ color: "var(--muted-foreground)" }}><Trash2 size={13} /></button>
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Gastos da fatura */}
              <div className="space-y-1">
                <p style={{ color: "var(--foreground)", fontWeight: 600, fontSize: "0.85rem" }}>
                  Gastos da fatura <span style={{ color: "var(--muted-foreground)", fontWeight: 400 }}>({invoice.transactions.length})</span>
                </p>
                {invoice.transactions.length === 0 ? (
                  <EmptyState icon="🧾" title="Nenhuma compra nesta fatura"
                    subtitle={monthIndex === -1 ? "Use as setas para ver outras faturas" : "As compras no crédito com este cartão aparecem aqui"} compact />
                ) : (
                  <div className="divide-y" style={{ borderColor: "var(--border)" }}>
                    {invoice.transactions.map(tx => {
                      const cat = categories.find(c => c.id === tx.category);
                      const isCredit = tx.type === "income";
                      return (
                        <div key={tx.id} className="flex items-center justify-between gap-3 py-2.5">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style={{ background: cat ? `${cat.color}20` : "var(--secondary)" }}>
                              <span style={{ fontSize: "13px" }}>{cat?.icon || "💳"}</span>
                            </div>
                            <div className="min-w-0">
                              <p className="truncate" style={{ fontSize: "0.85rem", fontWeight: 500, color: "var(--foreground)" }}>{tx.description}</p>
                              <p style={{ fontSize: "0.7rem", color: "var(--muted-foreground)" }}>
                                {cat?.name} · {toLocalDate(tx.date).toLocaleDateString("pt-BR")}{isCredit ? " · estorno" : ""}
                              </p>
                            </div>
                          </div>
                          <span className="shrink-0" style={{ fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: "0.85rem", color: isCredit ? "var(--success)" : "var(--red)" }}>
                            {isCredit ? "+" : "-"}{formatCurrency(tx.amount)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </motion.div>
          )}
        </>
      )}

      <Modal open={showAdd} onClose={() => setShowAdd(false)} title="Novo Cartão">
        {showAdd && <CardForm onSave={addCard} onClose={() => setShowAdd(false)} />}
      </Modal>

      <Modal open={editingCard !== null} onClose={() => setEditingCard(null)} title="Editar Cartão">
        {editingCard && (
          <CardForm initial={editingCard} onSave={(c) => updateCard({ ...c, id: editingCard.id })} onClose={() => setEditingCard(null)} />
        )}
      </Modal>

      <Modal open={paying !== null} onClose={() => setPaying(null)} title="Registrar pagamento da fatura">
        {paying && (
          <PaymentForm card={paying.card} invoice={paying.invoice} onSave={addInvoicePayment} onClose={() => setPaying(null)} />
        )}
      </Modal>

      <ConfirmDeleteDialog
        open={deletingCard !== null}
        onClose={() => setDeletingCard(null)}
        onConfirm={async () => {
          if (!deletingCard) return;
          await deleteCard(deletingCard.id);
          setSelectedCardId(null);
        }}
        title="Excluir cartão?"
        description="As compras continuam nas suas transações (como crédito, sem cartão). Os pagamentos de fatura registrados deste cartão são apagados."
        successMessage="Cartão excluído."
        errorLog="Erro ao excluir cartão:"
        icon="💳"
      />

      <ConfirmDeleteDialog
        open={deletingPaymentId !== null}
        onClose={() => setDeletingPaymentId(null)}
        onConfirm={() => deleteInvoicePayment(deletingPaymentId!)}
        title="Excluir pagamento?"
        description="A fatura volta a mostrar esse valor como em aberto."
        successMessage="Pagamento excluído."
        errorLog="Erro ao excluir pagamento:"
        icon="🧾"
      />
    </div>
  );
}
