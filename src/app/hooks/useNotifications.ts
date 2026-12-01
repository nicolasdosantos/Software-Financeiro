import { useMemo } from "react";
import { useAuth } from "../context/AuthContext";
import {
  useFinance,
  getCategorySpend,
  getMonthTotals,
  getMonthName,
  formatCurrency,
  getBudgetLimit,
  getBudgetCategoryIds,
} from "../context/FinanceContext";
import { formatInvoiceMonth, listInvoiceMonths, summarizeInvoice } from "../../lib/cards";

/** Avisa de fatura a vencer com esta antecedência (em dias). */
const INVOICE_DUE_WARNING_DAYS = 5;

export type NotificationKind = "budgetAlert" | "goalUpdate" | "weeklyReport" | "monthlyBalance" | "invoiceDue";

export interface AppNotification {
  /** Estável enquanto a condição que gerou a notificação não mudar — é o que
   * permite "já vi essa" persistir (ver useDismissedNotifications) e o que
   * faz uma nova notificação aparecer sozinha quando o mês/semana vira ou o
   * gasto sobe de faixa, sem precisar de nenhum backend agendando nada. */
  id: string;
  title: string;
  description: string;
  kind: NotificationKind;
}

interface NotificationPrefs {
  budgetAlert: boolean;
  weeklyReport: boolean;
  goalUpdate: boolean;
  monthlyBalance: boolean;
}

const DEFAULT_PREFS: NotificationPrefs = {
  budgetAlert: true,
  weeklyReport: true,
  goalUpdate: false,
  monthlyBalance: true,
};

function formatDate(date: Date): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

/** Segunda-feira da semana de `date` (base da janela "relatório semanal"). */
function mondayOf(date: Date): Date {
  const d = new Date(date);
  const day = d.getDay(); // 0 = domingo ... 6 = sábado
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
}

/**
 * Notificações reais, calculadas a partir dos dados financeiros já
 * carregados — nada aqui é enviado por e-mail/push (o app não tem esse tipo
 * de infraestrutura), mas o conteúdo é genuíno: reflete o que está
 * acontecendo nas transações, orçamentos e metas do usuário agora, e some
 * sozinho quando a condição deixa de valer.
 */
export function useNotifications(): AppNotification[] {
  const { user } = useAuth();
  const { transactions, categories, goals, budgets, currentMonth, loading, cards, invoicePayments } = useFinance();

  const prefs: NotificationPrefs = {
    ...DEFAULT_PREFS,
    ...(user?.user_metadata?.notifications as Partial<NotificationPrefs> | undefined),
  };

  return useMemo(() => {
    if (loading) return [];
    const list: AppNotification[] = [];

    // Fatura de cartão vencida ou vencendo nos próximos dias, ainda não paga.
    // Sempre ligado (não tem preferência própria): esquecer uma fatura custa
    // juros de rotativo, é o aviso mais caro de perder.
    const invoiceToday = formatDate(new Date());
    const warnUntil = new Date();
    warnUntil.setDate(warnUntil.getDate() + INVOICE_DUE_WARNING_DAYS);
    const warnUntilStr = formatDate(warnUntil);
    for (const card of cards) {
      for (const month of listInvoiceMonths(card, transactions, invoicePayments, invoiceToday)) {
        const inv = summarizeInvoice(card, month, transactions, invoicePayments, invoiceToday);
        if (inv.remaining <= 0.005 || inv.status === "paid") continue;
        const overdue = inv.status === "overdue";
        if (!overdue && (inv.period.dueDate > warnUntilStr || invoiceToday < inv.period.closingDate)) continue;
        const [, dm, dd] = inv.period.dueDate.split("-");
        list.push({
          // O status no id faz o aviso de "vence em breve" dispensado não
          // esconder o de "venceu" depois.
          id: `invoice-${card.id}-${month}-${overdue ? "overdue" : "due"}`,
          title: overdue
            ? `Fatura do ${card.name} vencida`
            : `Fatura do ${card.name} vence ${inv.period.dueDate === invoiceToday ? "hoje" : `em ${dd}/${dm}`}`,
          description: `Fatura de ${formatInvoiceMonth(month)}: falta pagar ${formatCurrency(inv.remaining)}.`,
          kind: "invoiceDue",
        });
      }
    }

    if (prefs.budgetAlert) {
      // Uma linha por categoria, não por registro de budgets — a tabela pode
      // ter mais de uma linha por categoria agora (limite padrão + override
      // de um mês específico), e getBudgetLimit já resolve qual vale em
      // currentMonth, então iterar budgets direto geraria alerta duplicado.
      for (const categoryId of getBudgetCategoryIds(budgets)) {
        const limit = getBudgetLimit(budgets, categoryId, currentMonth);
        if (limit <= 0) continue;
        const spend = getCategorySpend(transactions, categoryId, currentMonth);
        const ratio = spend / limit;
        if (ratio < 0.8) continue;

        const categoryName = categories.find((c) => c.id === categoryId)?.name ?? "categoria";
        const over = ratio >= 1;
        list.push({
          // A faixa (near/over) entra no id de propósito: dispensar o aviso
          // de "perto do limite" não silencia o de "estourou" quando o gasto
          // continuar subindo depois — e o mês novo reseta os dois.
          id: `budget-${categoryId}-${currentMonth}-${over ? "over" : "near"}`,
          title: over ? `Limite de ${categoryName} estourado` : `${categoryName} perto do limite`,
          description: `Já foram ${formatCurrency(spend)} de ${formatCurrency(limit)} (${Math.round(ratio * 100)}%) neste mês.`,
          kind: "budgetAlert",
        });
      }
    }

    if (prefs.goalUpdate) {
      for (const goal of goals) {
        if (goal.target <= 0 || goal.current < goal.target) continue;
        list.push({
          id: `goal-${goal.id}`,
          title: "Meta atingida! 🎉",
          description: `Você alcançou a meta "${goal.title}" (${formatCurrency(goal.target)}).`,
          kind: "goalUpdate",
        });
      }
    }

    if (prefs.monthlyBalance) {
      const totals = getMonthTotals(transactions, currentMonth);
      list.push({
        id: `monthly-${currentMonth}`,
        title: `Balanço de ${getMonthName(currentMonth)}`,
        description: `Receitas ${formatCurrency(totals.income)} · Despesas ${formatCurrency(totals.expense)} · Saldo ${formatCurrency(totals.balance)}.`,
        kind: "monthlyBalance",
      });
    }

    if (prefs.weeklyReport) {
      const today = new Date();
      const weekStart = mondayOf(today);
      const weekStartStr = formatDate(weekStart);
      const todayStr = formatDate(today);
      const weekTransactions = transactions.filter((t) => t.date >= weekStartStr && t.date <= todayStr);
      const income = weekTransactions.filter((t) => t.type === "income").reduce((sum, t) => sum + t.amount, 0);
      const expense = weekTransactions.filter((t) => t.type === "expense").reduce((sum, t) => sum + t.amount, 0);

      list.push({
        id: `week-${weekStartStr}`,
        title: "Resumo da semana",
        description: `Desde segunda: receitas ${formatCurrency(income)} · despesas ${formatCurrency(expense)}.`,
        kind: "weeklyReport",
      });
    }

    return list;
  }, [loading, prefs.budgetAlert, prefs.goalUpdate, prefs.monthlyBalance, prefs.weeklyReport, budgets, transactions, categories, goals, currentMonth, cards, invoicePayments]);
}
