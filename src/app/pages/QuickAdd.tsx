import { useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CheckCircle2, ChevronDown, ChevronUp, LayoutDashboard } from "lucide-react";
import { toast } from "sonner";
import { useFinance, formatCurrency } from "../context/FinanceContext";
import type { TransactionType } from "../context/FinanceContext";
import { useAuth } from "../context/AuthContext";
import { parseAmount } from "../../lib/importParsers";
import { loadLastPaymentMethod, saveLastPaymentMethod } from "../../lib/paymentMethods";
import type { PaymentMethod } from "../../lib/paymentMethods";
import { formatInvoiceMonth, getInvoiceMonthForDate } from "../../lib/cards";
import { localDateInput, quickAddType, rankCategoriesByUse } from "../../lib/quickAdd";
import { PaymentMethodPicker } from "../components/shared/PaymentMethodPicker";

/** Quantas categorias aparecem antes do "Ver todas". */
const TOP_CATEGORIES = 8;

const labelStyle = { color: "var(--muted-foreground)", fontSize: "0.78rem", fontWeight: 500 } as const;

/**
 * Lançamento rápido — a tela que os atalhos do app instalado abrem ("Nova
 * despesa" / "Nova receita", segurando o ícone no Android; ver o manifest em
 * vite.config.ts). Feita pra lançar em segundos pelo celular: valor com o
 * teclado numérico já aberto, categorias mais usadas primeiro, a última forma
 * de pagamento já escolhida. Fica fora do MainLayout de propósito (sem menu,
 * sem navbar) e não muda nenhuma tela existente: grava pelo mesmo
 * addTransaction do formulário de Transações.
 */
export function QuickAdd() {
  const { categories, transactions, cards, addTransaction, loading } = useFinance();
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const type: TransactionType = quickAddType(searchParams.get("tipo"));

  const amountRef = useRef<HTMLInputElement>(null);
  const [amountText, setAmountText] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [showAllCategories, setShowAllCategories] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | null>(() => loadLastPaymentMethod(user?.id));
  const [cardId, setCardId] = useState(() => cards[0]?.id ?? "");
  const [description, setDescription] = useState("");
  const [date, setDate] = useState(() => localDateInput(0));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<{ type: TransactionType; amount: number; label: string } | null>(null);

  const ranked = useMemo(() => rankCategoriesByUse(categories, transactions, type), [categories, transactions, type]);
  const visibleCategories = showAllCategories ? ranked : ranked.slice(0, TOP_CATEGORIES);
  // Sem categoria escolhida, vale a mais usada — um toque a menos no caso comum.
  const effectiveCategoryId = categoryId || ranked[0]?.id || "";

  const card = paymentMethod === "credit" ? cards.find((c) => c.id === cardId) ?? cards[0] ?? null : null;
  const invoiceMonth = card ? getInvoiceMonthForDate(date, card.closingDay, card.dueDay) : null;

  const isIncome = type === "income";
  const accent = isIncome ? "var(--success)" : "var(--red)";

  function switchType(next: TransactionType) {
    setSearchParams({ tipo: next === "income" ? "receita" : "despesa" }, { replace: true });
    setCategoryId("");
    setShowAllCategories(false);
  }

  function resetForAnother() {
    setSaved(null);
    setAmountText("");
    setDescription("");
    setCategoryId("");
    setShowAllCategories(false);
    setDate(localDateInput(0));
    // Espera a tela de "salvo" sair antes de focar o campo de novo.
    setTimeout(() => amountRef.current?.focus(), 0);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    const amount = parseAmount(amountText);
    if (Number.isNaN(amount) || amount <= 0) {
      toast.error("Digite um valor maior que zero.");
      amountRef.current?.focus();
      return;
    }
    const category = categories.find((c) => c.id === effectiveCategoryId);
    if (!category) {
      toast.error("Escolha uma categoria.");
      return;
    }

    setSaving(true);
    try {
      const label = description.trim() || category.name;
      await addTransaction({
        type,
        amount: Math.abs(amount),
        // Descrição é obrigatória no banco: sem uma digitada, vai o nome da
        // categoria ("Alimentação"), que é o que a pessoa leria na lista.
        description: label,
        category: category.id,
        date,
        notes: "",
        ...(paymentMethod ? { payment_method: paymentMethod } : {}),
        ...(card && invoiceMonth ? { card_id: card.id, invoice_month: invoiceMonth } : {}),
      });
      saveLastPaymentMethod(user?.id, paymentMethod);
      setSaved({ type, amount: Math.abs(amount), label });
    } catch (err) {
      // addTransaction já mostrou o toast de erro.
      console.error("Erro no lançamento rápido:", err);
    } finally {
      setSaving(false);
    }
  }

  const page = (children: React.ReactNode) => (
    <div style={{ minHeight: "100vh", background: "var(--background)", display: "flex", justifyContent: "center" }}>
      <div style={{ width: "100%", maxWidth: 480, minWidth: 0, padding: "16px 16px 24px", boxSizing: "border-box" }}>{children}</div>
    </div>
  );

  if (loading) {
    return page(<p style={{ color: "var(--muted-foreground)", textAlign: "center", marginTop: 80 }}>Carregando...</p>);
  }

  if (saved) {
    return page(
      <div style={{ textAlign: "center", marginTop: 72 }}>
        <CheckCircle2 size={56} style={{ color: saved.type === "income" ? "var(--success)" : "var(--red)", margin: "0 auto" }} />
        <h1 style={{ color: "var(--foreground)", fontSize: "1.25rem", fontWeight: 700, marginTop: 16 }}>
          {saved.type === "income" ? "Receita salva" : "Despesa salva"}
        </h1>
        <p style={{ color: "var(--muted-foreground)", marginTop: 4 }}>
          {saved.label} · <span style={{ fontFamily: "var(--font-mono)" }}>{formatCurrency(saved.amount)}</span>
        </p>
        <div style={{ display: "grid", gap: 12, marginTop: 32 }}>
          <button type="button" onClick={resetForAnother} style={primaryButton(saved.type === "income" ? "var(--success)" : "var(--primary)")}>
            {saved.type === "income" ? "Lançar outra receita" : "Lançar outra despesa"}
          </button>
          <Link to="/dashboard" style={secondaryButton}>
            <LayoutDashboard size={16} /> Abrir o Nexo
          </Link>
        </div>
      </div>,
    );
  }

  return page(
    // minmax(0, 1fr) em todo grid de uma coluna: sem isso a coluna cresce até
    // a largura "natural" do conteúdo mais largo (o campo de valor, com fonte
    // grande, tem ~20 caracteres de largura intrínseca) e a página passava da
    // tela do celular — no S24 ela abria parecendo com zoom.
    <form onSubmit={handleSubmit} style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 20 }}>
      {/* Despesa / Receita + saída pro app */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
        <div style={{ flex: 1, minWidth: 0, display: "flex", borderRadius: 12, overflow: "hidden", border: "1px solid var(--border)" }}>
          {(["expense", "income"] as const).map((t) => (
            <button key={t} type="button" onClick={() => switchType(t)} aria-pressed={type === t}
              style={{
                flex: 1, padding: "10px 0", fontSize: "0.9rem", fontWeight: 600, border: "none", cursor: "pointer",
                background: type === t ? (t === "income" ? "rgba(16,217,164,0.15)" : "rgba(239,68,68,0.15)") : "transparent",
                color: type === t ? (t === "income" ? "var(--success)" : "var(--red)") : "var(--muted-foreground)",
              }}>
              {t === "income" ? "Receita" : "Despesa"}
            </button>
          ))}
        </div>
        <Link to="/dashboard" aria-label="Abrir o Nexo" title="Abrir o Nexo"
          style={{ padding: 10, borderRadius: 12, border: "1px solid var(--border)", color: "var(--muted-foreground)", display: "flex" }}>
          <LayoutDashboard size={18} />
        </Link>
      </div>

      {/* Valor */}
      <label style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 6 }}>
        <span style={labelStyle}>Valor</span>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8, borderBottom: `2px solid ${accent}`, paddingBottom: 6 }}>
          <span style={{ color: accent, fontSize: "1.5rem", fontWeight: 700 }}>R$</span>
          <input ref={amountRef} autoFocus inputMode="decimal" enterKeyHint="done" placeholder="0,00" value={amountText} size={1}
            onChange={(e) => setAmountText(e.target.value.replace(/[^\d.,]/g, ""))}
            aria-label="Valor em reais"
            style={{
              flex: 1, minWidth: 0, width: "100%", background: "transparent", border: "none", outline: "none",
              color: "var(--foreground)", fontSize: "2.25rem", fontWeight: 700, fontFamily: "var(--font-mono)",
            }} />
        </div>
      </label>

      {/* Categoria */}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 8 }}>
        <span style={labelStyle}>Categoria</span>
        <div role="radiogroup" aria-label="Categoria" style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8 }}>
          {visibleCategories.map((c) => {
            const selected = c.id === effectiveCategoryId;
            return (
              <button key={c.id} type="button" role="radio" aria-checked={selected} onClick={() => setCategoryId(c.id)}
                style={{
                  display: "grid", justifyItems: "center", gap: 4, padding: "10px 4px", borderRadius: 12, cursor: "pointer",
                  border: `1px solid ${selected ? c.color : "var(--border)"}`,
                  background: selected ? `${c.color}26` : "var(--card)",
                  boxShadow: selected ? `0 0 0 1px ${c.color}` : "none",
                }}>
                <span aria-hidden="true" style={{ fontSize: "1.25rem" }}>{c.icon}</span>
                <span style={{ fontSize: "0.66rem", color: "var(--foreground)", lineHeight: 1.15, textAlign: "center", hyphens: "auto", overflowWrap: "anywhere", maxWidth: "100%" }}>{c.name}</span>
              </button>
            );
          })}
        </div>
        {ranked.length > TOP_CATEGORIES && (
          <button type="button" onClick={() => setShowAllCategories((v) => !v)}
            style={{ justifySelf: "center", display: "flex", alignItems: "center", gap: 4, background: "none", border: "none", color: "var(--primary)", fontSize: "0.8rem", cursor: "pointer", padding: 4 }}>
            {showAllCategories ? <><ChevronUp size={14} /> Ver menos</> : <><ChevronDown size={14} /> Ver todas ({ranked.length})</>}
          </button>
        )}
      </div>

      {/* Forma de pagamento (+ cartão) */}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 8 }}>
        <span id="qa-payment-label" style={labelStyle}>Forma de pagamento</span>
        <PaymentMethodPicker value={paymentMethod} onChange={setPaymentMethod} labelledBy="qa-payment-label" />
        {paymentMethod === "credit" && cards.length > 1 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {cards.map((c) => (
              <button key={c.id} type="button" onClick={() => setCardId(c.id)} aria-pressed={card?.id === c.id}
                style={{
                  padding: "6px 12px", borderRadius: 999, fontSize: "0.8rem", cursor: "pointer",
                  border: `1px solid ${card?.id === c.id ? c.color : "var(--border)"}`,
                  background: card?.id === c.id ? `${c.color}33` : "transparent", color: "var(--foreground)",
                }}>
                💳 {c.name}
              </button>
            ))}
          </div>
        )}
        {card && invoiceMonth && (
          <span style={{ color: "var(--muted-foreground)", fontSize: "0.75rem" }}>
            {card.name} · entra na fatura de {formatInvoiceMonth(invoiceMonth)}
          </span>
        )}
      </div>

      {/* Descrição + data */}
      <label style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 6 }}>
        <span style={labelStyle}>Descrição <span style={{ fontWeight: 400 }}>(opcional)</span></span>
        <input value={description} onChange={(e) => setDescription(e.target.value)} enterKeyHint="done"
          placeholder={isIncome ? "Ex: salário, Pix do pai" : "Ex: almoço, gasolina"}
          style={{ width: "100%", minWidth: 0, boxSizing: "border-box", padding: "12px 14px", borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontSize: "1rem", outline: "none" }} />
      </label>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 8 }}>
        <span style={labelStyle}>Data</span>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {[{ label: "Hoje", days: 0 }, { label: "Ontem", days: 1 }].map(({ label, days }) => {
            const value = localDateInput(days);
            const selected = date === value;
            return (
              <button key={label} type="button" onClick={() => setDate(value)} aria-pressed={selected}
                style={{
                  padding: "8px 14px", borderRadius: 999, fontSize: "0.85rem", cursor: "pointer",
                  border: `1px solid ${selected ? "var(--primary)" : "var(--border)"}`,
                  background: selected ? "rgba(var(--primary-rgb),0.15)" : "transparent",
                  color: selected ? "var(--foreground)" : "var(--muted-foreground)",
                }}>
                {label}
              </button>
            );
          })}
          <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Outra data"
            style={{ flex: 1, minWidth: 0, width: "100%", boxSizing: "border-box", padding: "7px 10px", borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontSize: "1rem" }} />
        </div>
      </div>

      <button type="submit" disabled={saving} style={{ ...primaryButton(isIncome ? "var(--success)" : "var(--primary)"), opacity: saving ? 0.7 : 1 }}>
        {saving ? "Salvando..." : isIncome ? "Salvar receita" : "Salvar despesa"}
      </button>
    </form>,
  );
}

function primaryButton(background: string) {
  return {
    width: "100%", padding: "15px 0", borderRadius: 14, border: "none", cursor: "pointer",
    background, color: "#fff", fontSize: "1rem", fontWeight: 700,
  } as const;
}

const secondaryButton = {
  display: "flex", alignItems: "center", justifyContent: "center", gap: 8, width: "100%", padding: "14px 0",
  borderRadius: 14, border: "1px solid var(--border)", color: "var(--foreground)", fontSize: "0.95rem", fontWeight: 600,
  textDecoration: "none",
} as const;
