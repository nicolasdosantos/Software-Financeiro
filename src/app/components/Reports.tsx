import { useState } from "react";
import { motion } from "motion/react";
import { Download, CheckCircle } from "lucide-react";
import { toast } from "sonner";
import { useFinance, formatCurrency, getMonthName, getMonthTotals, toLocalDate, getDistinctMonths, sumExpensesByCategory } from "../context/FinanceContext";
import { transactionsInMonth } from "../../lib/financeIndex";
import { getPaymentMethodInfo } from "../../lib/paymentMethods";
import { Skeleton } from "./ui/skeleton";

function ReportsSkeleton() {
  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-3.5 w-52" />
        </div>
        <Skeleton className="h-10 w-32 rounded-xl" />
      </div>
      <div className="rounded-2xl p-4 sm:p-5" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
        <Skeleton className="h-4 w-36 mb-4" />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="p-3 sm:p-4 rounded-xl flex items-center gap-3" style={{ background: "var(--secondary)", border: "1px solid var(--border)" }}>
              <Skeleton className="w-10 h-10 rounded-xl shrink-0" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-3 w-40" />
              </div>
              <Skeleton className="w-9 h-9 rounded-xl shrink-0" />
            </div>
          ))}
        </div>
      </div>
      <div className="rounded-2xl p-4 sm:p-5" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
        <Skeleton className="h-4 w-40 mb-4" />
        {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-4 w-full mb-2" />)}
      </div>
    </div>
  );
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
};

function escapeHtml(value: string | number) {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

function normalizeFileName(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9-]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

function downloadFile(content: string, filename: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function buildHtmlReport(title: string, subtitle: string, sections: string) {
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { margin: 0; padding: 32px; background: #f6f8fc; color: #141828; font-family: Inter, Arial, sans-serif; }
    .page { max-width: 980px; margin: 0 auto; background: #fff; border: 1px solid #d9deea; border-radius: 12px; padding: 28px; }
    h1 { margin: 0; font-size: 28px; }
    h2 { margin: 28px 0 10px; font-size: 18px; }
    p { margin: 6px 0; color: #536078; }
    .summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-top: 22px; }
    .card { border: 1px solid #e3e7f0; border-radius: 10px; padding: 14px; }
    .label { font-size: 12px; color: #667085; }
    .value { margin-top: 4px; font-weight: 700; color: #101828; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { padding: 10px; border-bottom: 1px solid #edf0f6; text-align: left; }
    th { color: #667085; font-weight: 600; background: #f8fafc; }
    .income { color: #067647; font-weight: 700; }
    .expense { color: #b42318; font-weight: 700; }
    .muted { color: #667085; }
    @media print { body { background: #fff; padding: 0; } .page { border: 0; border-radius: 0; } }
  </style>
</head>
<body>
  <main class="page">
    <h1>${title}</h1>
    <p>${subtitle}</p>
    ${sections}
  </main>
</body>
</html>`;
}

export function Reports() {
  const { transactions, categories, goals, investments, currentMonth, loading } = useFinance();
  const [generating, setGenerating] = useState<string | null>(null);
  const [done, setDone] = useState<string[]>([]);

  if (loading) return <ReportsSkeleton />;

  const months = getDistinctMonths(transactions).reverse();
  const selectedMonth = months.includes(currentMonth) ? currentMonth : months[0] || currentMonth;

  function markDone(id: string) {
    setDone(prev => [...prev.filter(x => x !== id), id]);
    setTimeout(() => setDone(prev => prev.filter(x => x !== id)), 3000);
  }

  async function generate(id: string) {
    if (generating) return;
    setGenerating(id);

    try {
      await new Promise(resolve => setTimeout(resolve, 350));

      if (id === "full-excel") await downloadFullExcelReport();
      else if (id === "category-report") downloadCategoryReport(selectedMonth);
      else if (id === "goal-report") downloadGoalsReport();
      else if (id === "investment-report") downloadInvestmentsReport();
      else if (id === "annual-report") downloadAnnualReport();
      else if (id.startsWith("month-")) downloadMonthlyReport(id.replace("month-", ""));
      else downloadMonthlyReport(selectedMonth);

      markDone(id);
    } catch (err) {
      console.error("Erro ao gerar relatório:", err);
      toast.error("Não foi possível gerar o relatório. Tente novamente.");
    } finally {
      setGenerating(null);
    }
  }

  function getMonthStats(month: string) {
    const txs = [...transactionsInMonth(transactions, month)];
    const { income, expense, balance } = getMonthTotals(transactions, month);
    return { txs, count: txs.length, income, expense, balance };
  }

  function getCategoryName(id: string) {
    return categories.find(c => c.id === id)?.name || id;
  }

  function transactionRows(txs = transactions) {
    return txs
      .sort((a, b) => b.date.localeCompare(a.date))
      .map(tx => `
        <tr>
          <td>${toLocalDate(tx.date).toLocaleDateString("pt-BR")}</td>
          <td>${escapeHtml(tx.description)}</td>
          <td>${escapeHtml(getCategoryName(tx.category))}</td>
          <td>${escapeHtml(getPaymentMethodInfo(tx.payment_method).label)}</td>
          <td>${tx.type === "income" ? "Receita" : "Despesa"}</td>
          <td class="${tx.type === "income" ? "income" : "expense"}">${tx.type === "income" ? "+" : "-"}${formatCurrency(tx.amount)}</td>
        </tr>
      `).join("");
  }

  function summaryCards(stats: ReturnType<typeof getMonthStats>) {
    return `
      <div class="summary">
        <div class="card"><div class="label">Transações</div><div class="value">${stats.count}</div></div>
        <div class="card"><div class="label">Receitas</div><div class="value income">${formatCurrency(stats.income)}</div></div>
        <div class="card"><div class="label">Despesas</div><div class="value expense">${formatCurrency(stats.expense)}</div></div>
        <div class="card"><div class="label">Saldo</div><div class="value">${formatCurrency(stats.balance)}</div></div>
      </div>
    `;
  }

  function downloadMonthlyReport(month: string) {
    const stats = getMonthStats(month);
    const html = buildHtmlReport(
      `Extrato mensal - ${getMonthName(month)}`,
      `Gerado em ${new Date().toLocaleDateString("pt-BR")}. Abra este arquivo no navegador para imprimir ou salvar como PDF.`,
      `${summaryCards(stats)}
      <h2>Transações</h2>
      <table>
        <thead><tr><th>Data</th><th>Descrição</th><th>Categoria</th><th>Forma de pagamento</th><th>Tipo</th><th>Valor</th></tr></thead>
        <tbody>${transactionRows(stats.txs) || `<tr><td colspan="6" class="muted">Nenhuma transação no período.</td></tr>`}</tbody>
      </table>`
    );

    downloadFile(html, `extrato-${normalizeFileName(getMonthName(month))}.html`, "text/html;charset=utf-8");
  }

  // xlsx-js-style é uma dependência relativamente pesada e só é usada aqui
  // (exportação em Excel) — carregada sob demanda (só quando esse relatório
  // é gerado) em vez de entrar no bundle inicial de toda a tela de Relatórios.
  async function downloadFullExcelReport() {
    const XLSX = (await import("xlsx-js-style")).default;
    const workbook = XLSX.utils.book_new();

    const transactionsData = transactions.map(tx => ({
      Data: toLocalDate(tx.date).toLocaleDateString("pt-BR"),
      Descrição: tx.description,
      Categoria: getCategoryName(tx.category),
      "Forma de pagamento": getPaymentMethodInfo(tx.payment_method).label,
      Tipo: tx.type === "income" ? "Receita" : "Despesa",
      Valor: tx.type === "income" ? tx.amount : -tx.amount,
    }));

    const ws = XLSX.utils.json_to_sheet(transactionsData);

    const range = XLSX.utils.decode_range(ws["!ref"] || "A1");

    // Cabeçalho
    for (let C = range.s.c; C <= range.e.c; C++) {
      const cell = ws[XLSX.utils.encode_cell({ r: 0, c: C })];

      if (cell) {
        cell.s = {
          fill: {
            fgColor: { rgb: "204BCA" }
          },
          font: {
            color: { rgb: "FFFFFF" },
            bold: true,
            sz: 12
          },
          alignment: {
            horizontal: "center",
            vertical: "center"
          },
          border: {
            top: { style: "thin", color: { rgb: "CCCCCC" } },
            bottom: { style: "thin", color: { rgb: "CCCCCC" } },
            left: { style: "thin", color: { rgb: "CCCCCC" } },
            right: { style: "thin", color: { rgb: "CCCCCC" } },
          }
        };
      }
    }

    // Linhas
    for (let R = 1; R <= range.e.r; R++) {
      for (let C = 0; C <= range.e.c; C++) {

        const cell = ws[XLSX.utils.encode_cell({ r: R, c: C })];

        if (!cell) continue;

        cell.s = {
          border: {
            top: { style: "thin", color: { rgb: "E5E7EB" } },
            bottom: { style: "thin", color: { rgb: "E5E7EB" } },
            left: { style: "thin", color: { rgb: "E5E7EB" } },
            right: { style: "thin", color: { rgb: "E5E7EB" } },
          }
        };

        // Coluna Valor (a última — índice 5 desde que "Forma de pagamento" entrou)
        if (C === 5 && typeof cell.v === "number") {
          cell.s = {
            ...cell.s,
            font: {
              bold: true,
              color: {
                rgb: cell.v >= 0 ? "10D9A4" : "EF4444"
              }
            }
          };
        }
      }
    }

    // Tamanho das colunas
    ws["!cols"] = [
      { wch: 15 },
      { wch: 35 },
      { wch: 20 },
      { wch: 20 },
      { wch: 15 },
      { wch: 18 },
    ];

    XLSX.utils.book_append_sheet(
      workbook,
      ws,
      "Transações"
    );

    XLSX.writeFile(
      workbook,
      `relatorio-completo-${new Date().getFullYear()}.xlsx`
    );
  }

  function downloadCategoryReport(month: string) {
    const stats = getMonthStats(month);
    const categorySpend = sumExpensesByCategory(transactions, month);
    const totals = categories
      .map(cat => ({ name: cat.name, total: categorySpend[cat.id] || 0 }))
      .filter(item => item.total > 0)
      .sort((a, b) => b.total - a.total);

    const rows = totals.map(item => `
      <tr>
        <td>${escapeHtml(item.name)}</td>
        <td class="expense">${formatCurrency(item.total)}</td>
        <td>${stats.expense > 0 ? ((item.total / stats.expense) * 100).toFixed(1) : 0}%</td>
      </tr>
    `).join("");

    const html = buildHtmlReport(
      `Relatório por categoria - ${getMonthName(month)}`,
      "Distribuição das despesas por categoria.",
      `${summaryCards(stats)}
      <h2>Categorias</h2>
      <table>
        <thead><tr><th>Categoria</th><th>Total gasto</th><th>Participação</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="3" class="muted">Sem despesas no período.</td></tr>`}</tbody>
      </table>`
    );

    downloadFile(html, `categorias-${normalizeFileName(getMonthName(month))}.html`, "text/html;charset=utf-8");
  }

  function downloadGoalsReport() {
    const rows = goals.map(goal => {
      const pct = goal.target > 0 ? Math.min(100, (goal.current / goal.target) * 100) : 0;
      return `
        <tr>
          <td>${escapeHtml(goal.title)}</td>
          <td>${formatCurrency(goal.current)}</td>
          <td>${formatCurrency(goal.target)}</td>
          <td>${pct.toFixed(1)}%</td>
          <td>${toLocalDate(goal.deadline).toLocaleDateString("pt-BR")}</td>
        </tr>
      `;
    }).join("");

    const html = buildHtmlReport(
      "Relatório de metas",
      "Progresso de todas as metas financeiras.",
      `<h2>Metas</h2>
      <table>
        <thead><tr><th>Meta</th><th>Guardado</th><th>Alvo</th><th>Progresso</th><th>Prazo</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5" class="muted">Nenhuma meta cadastrada.</td></tr>`}</tbody>
      </table>`
    );

    downloadFile(html, "relatorio-metas.html", "text/html;charset=utf-8");
  }

  function downloadInvestmentsReport() {
    const totalInvested = investments.reduce((sum, item) => sum + item.invested, 0);
    const totalCurrent = investments.reduce((sum, item) => sum + item.currentValue, 0);
    const rows = investments.map(item => {
      const result = item.currentValue - item.invested;
      return `
        <tr>
          <td>${escapeHtml(item.name)}</td>
          <td>${escapeHtml(item.type)}</td>
          <td>${escapeHtml(item.institution || "-")}</td>
          <td>${formatCurrency(item.invested)}</td>
          <td>${formatCurrency(item.currentValue)}</td>
          <td class="${result >= 0 ? "income" : "expense"}">${formatCurrency(result)}</td>
        </tr>
      `;
    }).join("");

    const html = buildHtmlReport(
      "Relatório de investimentos",
      "Resumo do portfólio e rentabilidade.",
      `<div class="summary">
        <div class="card"><div class="label">Investido</div><div class="value">${formatCurrency(totalInvested)}</div></div>
        <div class="card"><div class="label">Valor atual</div><div class="value">${formatCurrency(totalCurrent)}</div></div>
        <div class="card"><div class="label">Resultado</div><div class="value">${formatCurrency(totalCurrent - totalInvested)}</div></div>
        <div class="card"><div class="label">Ativos</div><div class="value">${investments.length}</div></div>
      </div>
      <h2>Ativos</h2>
      <table>
        <thead><tr><th>Ativo</th><th>Tipo</th><th>Instituição</th><th>Investido</th><th>Atual</th><th>Resultado</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="6" class="muted">Nenhum investimento cadastrado.</td></tr>`}</tbody>
      </table>`
    );

    downloadFile(html, "relatorio-investimentos.html", "text/html;charset=utf-8");
  }

  function downloadAnnualReport() {
    const currentYear = selectedMonth.slice(0, 4);
    const yearMonths = months.filter(month => month.startsWith(currentYear));
    const monthStats = yearMonths.map(month => ({ month, stats: getMonthStats(month) }));

    const rows = monthStats.map(({ month, stats }) => `
        <tr>
          <td>${getMonthName(month)}</td>
          <td>${stats.count}</td>
          <td class="income">${formatCurrency(stats.income)}</td>
          <td class="expense">${formatCurrency(stats.expense)}</td>
          <td>${formatCurrency(stats.balance)}</td>
        </tr>
      `).join("");

    const totals = monthStats.reduce((acc, { stats }) => ({
      txs: [...acc.txs, ...stats.txs],
      count: acc.count + stats.count,
      income: acc.income + stats.income,
      expense: acc.expense + stats.expense,
      balance: acc.balance + stats.balance,
    }), { txs: [], count: 0, income: 0, expense: 0, balance: 0 } as ReturnType<typeof getMonthStats>);

    const html = buildHtmlReport(
      `Balanço anual ${currentYear}`,
      "Resumo consolidado das finanças no ano.",
      `${summaryCards(totals)}
      <h2>Meses</h2>
      <table>
        <thead><tr><th>Mês</th><th>Transações</th><th>Receitas</th><th>Despesas</th><th>Saldo</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5" class="muted">Sem movimentações no ano.</td></tr>`}</tbody>
      </table>`
    );

    downloadFile(html, `balanco-anual-${currentYear}.html`, "text/html;charset=utf-8");
  }

  const reportTypes = [
    { id: "monthly-pdf", icon: "📄", label: "Extrato Mensal", desc: `Relatório completo de ${getMonthName(selectedMonth)}`, format: "HTML", color: "#ef4444" },
    { id: "full-excel", icon: "📊", label: "Exportar para Excel", desc: "Relatório completo em Excel", format: "XLSX", color: "#10d9a4" },
    { id: "category-report", icon: "🏷️", label: "Relatório por Categoria", desc: "Análise detalhada de gastos por categoria", format: "HTML", color: "#8b5cf6" },
    { id: "goal-report", icon: "🎯", label: "Relatório de Metas", desc: "Progresso de todas as metas financeiras", format: "HTML", color: "#f59e0b" },
    { id: "investment-report", icon: "📈", label: "Relatório de Investimentos", desc: "Portfólio com rentabilidade e evolução", format: "HTML", color: "#204bca" },
    { id: "annual-report", icon: "🗓️", label: `Balanço Anual ${selectedMonth.slice(0, 4)}`, desc: "Resumo financeiro completo do ano", format: "HTML", color: "#ec4899" },
  ];

  return (
    <div className="space-y-4 sm:space-y-5">
      <div>
        <h1 style={{ color: "var(--foreground)", fontSize: "clamp(1.2rem,4vw,1.5rem)", fontWeight: 700 }}>Central de Relatórios</h1>
        <p style={{ color: "var(--muted-foreground)", fontSize: "0.875rem" }}>Gere e exporte relatórios financeiros detalhados</p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-4">
        {[
          { label: "Transações", value: transactions.length.toString(), icon: "💳" },
          { label: "Meses", value: months.length.toString(), icon: "📅" },
          { label: "Categorias", value: categories.length.toString(), icon: "🏷️" },
          { label: "Relatórios", value: reportTypes.length.toString(), icon: "📋" },
        ].map((card, i) => (
          <motion.div key={card.label} initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.07 }}
            className="rounded-2xl p-3 sm:p-4" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
            <div className="flex items-center gap-2 mb-1">
              <span style={{ fontSize: "1rem" }}>{card.icon}</span>
              <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>{card.label}</p>
            </div>
            <p style={{ color: "var(--foreground)", fontWeight: 700, fontSize: "clamp(1.2rem,4vw,1.5rem)" }}>{card.value}</p>
          </motion.div>
        ))}
      </div>

      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.28 }}
        className="rounded-2xl p-4 sm:p-5" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
        <h3 className="mb-4" style={{ color: "var(--foreground)", fontWeight: 600 }}>Gerar Relatórios</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {reportTypes.map(report => {
            const isGenerating = generating === report.id;
            const isDone = done.includes(report.id);
            return (
              <motion.div key={report.id} whileHover={{ y: -2 }}
                className="p-3 sm:p-4 rounded-xl flex items-center gap-3"
                style={{ background: "var(--secondary)", border: "1px solid var(--border)" }}>
                <div className="w-10 h-10 rounded-xl flex items-center justify-center text-xl shrink-0"
                  style={{ background: `${report.color}20` }}>
                  {report.icon}
                </div>
                <div className="flex-1 min-w-0">
                  <p style={{ color: "var(--foreground)", fontWeight: 500, fontSize: "0.875rem" }}>{report.label}</p>
                  <p className="hidden sm:block truncate" style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>{report.desc}</p>
                  <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded-full text-xs"
                    style={{ background: `${report.color}20`, color: report.color }}>{report.format}</span>
                </div>
                <button onClick={() => generate(report.id)} disabled={isGenerating || transactions.length === 0}
                  aria-label={isGenerating ? `Gerando ${report.label}...` : isDone ? `${report.label} baixado` : `Baixar ${report.label}`}
                  className="shrink-0 w-9 h-9 rounded-xl flex items-center justify-center transition-all disabled:opacity-40"
                  style={{ background: isDone ? "var(--success)" : `${report.color}20`, color: isDone ? "#fff" : report.color, border: `1px solid ${isDone ? "var(--success)" : report.color + "40"}` }}>
                  {isGenerating
                    ? <div className="w-4 h-4 rounded-full border-2 border-current border-t-transparent" style={{ animation: "spin 0.8s linear infinite" }} />
                    : isDone ? <CheckCircle size={16} /> : <Download size={16} />}
                </button>
              </motion.div>
            );
          })}
        </div>
      </motion.div>

      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.36 }}
        className="rounded-2xl overflow-hidden" style={{ background: "var(--card)", border: "1px solid var(--border)" }}>
        <div className="p-4 sm:p-5" style={{ borderBottom: "1px solid var(--border)" }}>
          <h3 style={{ color: "var(--foreground)", fontWeight: 600 }}>Histórico por Mês</h3>
        </div>

        <div className="block sm:hidden divide-y" style={{ borderColor: "var(--border)" }}>
          {months.map(m => {
            const stats = getMonthStats(m);
            const monthId = `month-${m}`;
            return (
              <div key={m} className="p-4 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p style={{ color: "var(--foreground)", fontWeight: 500, fontSize: "0.875rem" }}>{getMonthName(m)}</p>
                  <p style={{ color: "var(--muted-foreground)", fontSize: "0.72rem" }}>{stats.count} transações</p>
                  <p style={{ color: stats.balance >= 0 ? "var(--success)" : "var(--red)", fontFamily: "var(--font-mono)", fontSize: "0.85rem", fontWeight: 600, marginTop: "2px" }}>
                    {stats.balance >= 0 ? "+" : ""}{formatCurrency(stats.balance)}
                  </p>
                </div>
                <button onClick={() => generate(monthId)}
                  aria-label={`${done.includes(monthId) ? "Baixado" : "Exportar"} ${getMonthName(m)}`}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm shrink-0"
                  style={{ background: done.includes(monthId) ? "rgba(16,217,164,0.15)" : "rgba(var(--primary-rgb),0.15)", color: done.includes(monthId) ? "var(--success)" : "var(--primary)" }}>
                  {generating === monthId
                    ? <div className="w-3 h-3 rounded-full border-2 border-current border-t-transparent" style={{ animation: "spin 0.8s linear infinite" }} />
                    : done.includes(monthId) ? <CheckCircle size={13} /> : <Download size={13} />}
                  <span className="hidden xs:inline">{done.includes(monthId) ? "Baixado" : "Exportar"}</span>
                </button>
              </div>
            );
          })}
        </div>

        <div className="hidden sm:block overflow-x-auto">
          <table style={{ width: "100%", borderCollapse: "collapse", minWidth: "600px" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid var(--border)" }}>
                {["Mês", "Transações", "Receitas", "Despesas", "Saldo", "Ações"].map(h => (
                  <th key={h} style={{ padding: "12px 16px", textAlign: "left", color: "var(--muted-foreground)", fontSize: "0.78rem", fontWeight: 500 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {months.map(m => {
                const stats = getMonthStats(m);
                const monthId = `month-${m}`;
                return (
                  <tr key={m} className="hover:bg-[var(--secondary)]" style={{ borderBottom: "1px solid var(--border)" }}>
                    <td style={{ padding: "12px 16px" }}>
                      <span style={{ color: "var(--foreground)", fontWeight: 500, fontSize: "0.875rem" }}>{getMonthName(m)}</span>
                    </td>
                    <td style={{ padding: "12px 16px", color: "var(--muted-foreground)", fontSize: "0.8rem" }}>{stats.count}</td>
                    <td style={{ padding: "12px 16px", color: "var(--success)", fontFamily: "var(--font-mono)", fontSize: "0.85rem", fontWeight: 500 }}>+{formatCurrency(stats.income)}</td>
                    <td style={{ padding: "12px 16px", color: "var(--red)", fontFamily: "var(--font-mono)", fontSize: "0.85rem", fontWeight: 500 }}>-{formatCurrency(stats.expense)}</td>
                    <td style={{ padding: "12px 16px", fontFamily: "var(--font-mono)", fontSize: "0.85rem", fontWeight: 600, color: stats.balance >= 0 ? "var(--success)" : "var(--red)" }}>
                      {stats.balance >= 0 ? "+" : ""}{formatCurrency(stats.balance)}
                    </td>
                    <td style={{ padding: "12px 16px" }}>
                      <button onClick={() => generate(monthId)}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm"
                        style={{ background: done.includes(monthId) ? "rgba(16,217,164,0.15)" : "rgba(var(--primary-rgb),0.15)", color: done.includes(monthId) ? "var(--success)" : "var(--primary)" }}>
                        {generating === monthId
                          ? <div className="w-3 h-3 rounded-full border-2 border-current border-t-transparent" style={{ animation: "spin 0.8s linear infinite" }} />
                          : done.includes(monthId) ? <CheckCircle size={13} /> : <Download size={13} />}
                        {done.includes(monthId) ? "Baixado" : "Exportar"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </motion.div>

      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}
