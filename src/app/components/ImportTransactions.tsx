import { useRef, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
import { toast } from "sonner";
import { Upload, AlertTriangle, CheckCircle2, Sparkles, CreditCard } from "lucide-react";
import { useFinance, formatCurrency, toLocalDate, getTodayDateInput } from "../context/FinanceContext";
import type { Transaction } from "../context/FinanceContext";
import { parseOfx, parseCsv, guessColumnMapping, buildTransactionsFromCsv } from "../../lib/importParsers";
import type { ParsedTransaction, CsvColumnMapping, ParsedCsv } from "../../lib/importParsers";
import { isPaymentMethod, PAYMENT_METHODS } from "../../lib/paymentMethods";
import { formatInvoiceMonth, getInvoiceMonthForDate } from "../../lib/cards";
import { readXlsxRows } from "../../lib/xlsxReader";
import { detectStatementProfile, reconciliationGap } from "../../lib/statementProfiles";
import type { StatementBalances } from "../../lib/statementProfiles";
import {
  buildCategoryHistory, buildImportRows, findNewDuplicates, isRowDuplicate, merchantKey, suggestInvoiceTarget,
} from "../../lib/importSuggestions";
import type { ImportRow, SuggestionSource } from "../../lib/importSuggestions";
import { Modal } from "./shared/Modal";
import { Button } from "./ui/button";
import { Label } from "./ui/label";
import { Checkbox } from "./ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

interface ImportTransactionsModalProps {
  open: boolean;
  onClose: () => void;
}

type Step = "upload" | "mapping" | "preview";

/** Valor do <Select> para "nenhum" — o Select não aceita string vazia como
 * valor de item. */
const NONE = "none";

/** Extrato de um mês tem poucos KB; acima disso é arquivo errado (ou
 * malicioso) e nem vale ler pra memória. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const SOURCE_LABEL: Record<SuggestionSource, string | null> = {
  history: "pelo seu histórico",
  keyword: "sugerida",
  fallback: null,
};

/** O que se sabe do extrato como um todo (quando o layout é reconhecido). */
interface StatementInfo {
  bankName: string;
  balances: StatementBalances | null;
  /** Calculado sobre o que foi LIDO do arquivo, não sobre a prévia editada
   * (trocar o tipo de uma linha na prévia não é erro de leitura). */
  balanceGap: number | null;
}

const MAPPING_FIELDS: { key: keyof CsvColumnMapping; label: string }[] = [
  { key: "dateCol", label: "Data" },
  { key: "descCol", label: "Descrição" },
  { key: "amountCol", label: "Valor" },
];

/** Menor e maior data do extrato (contando a data de lançamento no banco),
 * pra buscar no banco só as transações do período. */
function dateRange(parsed: ParsedTransaction[]): [string, string] {
  const dates = parsed.flatMap(p => (p.postedDate ? [p.date, p.postedDate] : [p.date])).sort();
  return [dates[0], dates[dates.length - 1]];
}

/** Três faturas em volta da data do pagamento — as opções que fazem sentido
 * pra um pagamento (a anterior atrasada, a do mês, a próxima adiantada). */
function invoiceOptions(paidAt: string): string[] {
  const [y, m] = paidAt.split("-").map(Number);
  return [-1, 0, 1].map(d => {
    const date = new Date(y, m - 1 + d, 1);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  });
}

/**
 * Importa um extrato de banco/cartão (XLSX, CSV ou OFX) e transforma em
 * transações reais, em vez de exigir digitar uma por uma. OFX é lido
 * automaticamente; layouts de banco conhecidos (ver statementProfiles, ex:
 * o .xlsx do Banco do Brasil) também, e ainda conferem o saldo inicial e
 * final do extrato. CSV/XLSX de layout desconhecido pede pra confirmar qual
 * coluna é qual (com um palpite já preenchido).
 *
 * Antes de gravar, mostra uma prévia (regras em buildImportRows): categoria
 * sugerida pelo histórico/palavra-chave, forma de pagamento, duplicatas e
 * lançamentos futuros desmarcados, pagamento de fatura de cartão virando
 * pagamento da fatura (não despesa). Duplicatas são checadas contra o banco
 * — na prévia e de novo na hora de gravar.
 */
export function ImportTransactionsModal({ open, onClose }: ImportTransactionsModalProps) {
  const {
    categories, transactions, cards, invoicePayments,
    addTransactionsBulk, addInvoicePayment, fetchTransactionsInRange, fetchInvoicePayments,
  } = useFinance();
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Trava síncrona contra clique duplo em "Importar": o estado `importing`
  // só desabilita o botão depois do próximo render.
  const importLockRef = useRef(false);
  const [step, setStep] = useState<Step>("upload");
  const [fileName, setFileName] = useState("");
  const [csvData, setCsvData] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<CsvColumnMapping>({ dateCol: -1, descCol: -1, amountCol: -1 });
  const [previewRows, setPreviewRows] = useState<ImportRow[]>([]);
  const [statementInfo, setStatementInfo] = useState<StatementInfo | null>(null);
  /** Cartão das linhas no crédito (extrato de fatura); "" = sem cartão. */
  const [creditCardId, setCreditCardId] = useState("");
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [importing, setImporting] = useState(false);

  function reset() {
    setStep("upload");
    setFileName("");
    setCsvData(null);
    setMapping({ dateCol: -1, descCol: -1, amountCol: -1 });
    setPreviewRows([]);
    setStatementInfo(null);
    setCreditCardId("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function handleClose() {
    if (importing) return;
    reset();
    onClose();
  }

  async function buildPreview(parsed: ParsedTransaction[]) {
    setLoadingPreview(true);
    try {
      const [from, to] = dateRange(parsed);
      const existingInRange = await fetchTransactionsInRange(from, to);
      setPreviewRows(buildImportRows(parsed, {
        categories,
        history: buildCategoryHistory(transactions),
        existingInRange,
        transactions,
        cards,
        invoicePayments,
        today: getTodayDateInput(),
      }));
      setCreditCardId(cards.length === 1 ? cards[0].id : "");
      setStep("preview");
    } catch {
      // Sem conferir duplicata não dá pra importar com segurança.
      toast.error("Não consegui conferir suas transações já lançadas. Verifique a conexão e tente de novo.");
    } finally {
      setLoadingPreview(false);
    }
  }

  /** Planilha (CSV ou XLSX) já em linhas: layout conhecido vai direto pra
   * prévia; desconhecido pede o mapeamento de colunas. */
  async function handleTable(table: ParsedCsv) {
    const profile = detectStatementProfile(table.headers);
    if (profile) {
      const { transactions: parsed, balances } = profile.parse(table.rows);
      if (parsed.length === 0) {
        toast.error("Não encontrei nenhuma transação nesse extrato.");
        return;
      }
      setStatementInfo({
        bankName: profile.bankName,
        balances,
        balanceGap: balances ? reconciliationGap(parsed, balances) : null,
      });
      await buildPreview(parsed);
      return;
    }
    setCsvData(table);
    setMapping(guessColumnMapping(table.headers));
    setStep("mapping");
  }

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Libera o input já: escolher o MESMO arquivo de novo (depois de um erro)
    // precisa disparar onChange outra vez.
    e.target.value = "";
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      toast.error("Arquivo grande demais pra ser um extrato (máximo 5 MB).");
      return;
    }
    setFileName(file.name);

    if (/\.xlsx$/i.test(file.name)) {
      let rows: string[][];
      try {
        rows = readXlsxRows(new Uint8Array(await file.arrayBuffer()));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Não consegui ler essa planilha.");
        return;
      }
      const [headers = [], ...dataRows] = rows;
      if (headers.length === 0) {
        toast.error("A planilha está vazia.");
        return;
      }
      await handleTable({ headers, rows: dataRows });
      return;
    }
    if (/\.xls$/i.test(file.name)) {
      toast.error("Formato .xls antigo não é suportado — exporte como .xlsx, .csv ou .ofx.");
      return;
    }

    const content = await file.text();
    const looksLikeOfx = /\.ofx$/i.test(file.name) || content.includes("<STMTTRN>");

    if (looksLikeOfx) {
      const parsed = parseOfx(content);
      if (parsed.length === 0) {
        toast.error("Não encontrei nenhuma transação nesse arquivo OFX.");
        return;
      }
      await buildPreview(parsed);
    } else {
      const parsed = parseCsv(content);
      if (parsed.headers.length === 0) {
        toast.error("Não consegui ler esse arquivo como CSV.");
        return;
      }
      await handleTable(parsed);
    }
  }

  async function confirmMapping() {
    if (!csvData) return;
    if (mapping.dateCol < 0 || mapping.amountCol < 0) {
      toast.error("Escolha pelo menos a coluna de data e a de valor.");
      return;
    }
    const parsed = buildTransactionsFromCsv(csvData.rows, mapping);
    if (parsed.length === 0) {
      toast.error("Nenhuma linha válida encontrada com esse mapeamento de colunas.");
      return;
    }
    await buildPreview(parsed);
  }

  function updateRow(index: number, patch: Partial<ImportRow>) {
    setPreviewRows(prev => prev.map((r, i) => i === index ? { ...r, ...patch } : r));
  }
  function toggleInclude(index: number) {
    setPreviewRows(prev => prev.map((r, i) => i === index ? { ...r, include: !r.include } : r));
  }
  // Escolher a categoria de uma linha aplica a mesma escolha às outras
  // linhas do mesmo estabelecimento que ainda estão com a sugestão automática
  // (3 compras no "Uni Acai" = 1 clique, não 3). Linhas já escolhidas à mão
  // não são tocadas.
  function updateCategory(index: number, categoryId: string) {
    setPreviewRows(prev => {
      const target = prev[index];
      const key = merchantKey(target.description);
      return prev.map((r, i) => {
        if (i === index) return { ...r, categoryId, categorySource: null };
        if (r.categorySource !== null && r.type === target.type && key && merchantKey(r.description) === key) {
          return { ...r, categoryId, categorySource: null };
        }
        return r;
      });
    });
  }
  function updatePaymentMethod(index: number, value: string) {
    updateRow(index, { paymentMethod: isPaymentMethod(value) ? value : null });
  }
  // Extrato de cartão de crédito inteiro, por exemplo: tudo é crédito, não
  // faz sentido trocar linha por linha. Pagamentos de fatura ficam de fora.
  function setPaymentMethodForAll(value: string) {
    const paymentMethod = isPaymentMethod(value) ? value : null;
    setPreviewRows(prev => prev.map(r => r.kind === "invoicePayment" ? r : { ...r, paymentMethod }));
  }
  // Pagamento de fatura alterna entre "pagamento da fatura" e "despesa";
  // o resto entre receita e despesa.
  function toggleKindOrType(index: number) {
    const row = previewRows[index];
    if (row.looksLikeInvoicePayment && cards.length > 0) {
      if (row.kind === "invoicePayment") {
        updateRow(index, { kind: "transaction" });
      } else {
        const invoiceTarget = row.invoiceTarget ?? suggestInvoiceTarget(row.amount, row.date, cards, transactions, invoicePayments);
        updateRow(index, { kind: "invoicePayment", invoiceTarget });
      }
      return;
    }
    updateRow(index, { type: row.type === "income" ? "expense" : "income" });
  }
  function updateInvoiceCard(index: number, cardId: string) {
    const row = previewRows[index];
    if (!row.invoiceTarget) return;
    updateRow(index, { invoiceTarget: { ...row.invoiceTarget, cardId } });
  }
  function updateInvoiceMonth(index: number, invoiceMonth: string) {
    const row = previewRows[index];
    if (!row.invoiceTarget) return;
    updateRow(index, { invoiceTarget: { ...row.invoiceTarget, invoiceMonth } });
  }

  const includedRows = previewRows.filter(r => r.include);
  const includedPayments = includedRows.filter(r => r.kind === "invoicePayment");
  const includedTransactions = includedRows.filter(r => r.kind === "transaction");
  const duplicateCount = previewRows.filter(r => isRowDuplicate(r, invoicePayments)).length;
  const futureCount = previewRows.filter(r => r.isFuture).length;
  const invoicePaymentCount = previewRows.filter(r => r.looksLikeInvoicePayment).length;
  const autoCategorizedCount = previewRows.filter(r => r.kind === "transaction" && (r.categorySource === "history" || r.categorySource === "keyword")).length;
  const hasCreditRows = cards.length > 0 && includedTransactions.some(r => r.paymentMethod === "credit" && r.type === "expense");
  const balanceGap = statementInfo?.balanceGap ?? null;

  function toTransaction(r: ImportRow): Omit<Transaction, "id"> {
    const card = r.paymentMethod === "credit" ? cards.find(c => c.id === creditCardId) : undefined;
    return {
      type: r.type,
      amount: r.amount,
      description: r.description,
      category: r.categoryId,
      date: r.date,
      ...(r.paymentMethod ? { payment_method: r.paymentMethod } : {}),
      ...(card ? { card_id: card.id, invoice_month: getInvoiceMonthForDate(r.date, card.closingDay, card.dueDay) } : {}),
    };
  }

  async function handleImport() {
    if (importLockRef.current) return;
    if (includedRows.length === 0) {
      toast.error("Selecione pelo menos uma transação pra importar.");
      return;
    }
    if (includedTransactions.some(r => !categories.some(c => c.id === r.categoryId))) {
      toast.error("Há linhas sem categoria válida — escolha uma categoria pra elas.");
      return;
    }

    importLockRef.current = true;
    setImporting(true);
    try {
      // Re-checa contra o banco: algo pode ter sido lançado enquanto o
      // usuário revisava a prévia (outra aba, outro aparelho).
      let freshExisting: Transaction[];
      let freshPayments: typeof invoicePayments;
      try {
        const [from, to] = dateRange(previewRows);
        [freshExisting, freshPayments] = await Promise.all([fetchTransactionsInRange(from, to), fetchInvoicePayments()]);
      } catch {
        toast.error("Não consegui conferir duplicatas agora. Verifique a conexão e tente de novo.");
        return;
      }
      const newDuplicates = findNewDuplicates(previewRows, freshExisting, invoicePayments, freshPayments);
      if (newDuplicates.length > 0) {
        setPreviewRows(prev => prev.map((r, i) => newDuplicates.includes(i)
          ? { ...r, include: false, duplicateTransaction: r.kind === "transaction" ? true : r.duplicateTransaction }
          : r));
        toast.warning(`${newDuplicates.length} transaç${newDuplicates.length === 1 ? "ão foi lançada" : "ões foram lançadas"} enquanto você revisava — desmarquei pra não duplicar. Confira e importe de novo.`);
        return;
      }

      // Transações vão num insert só (tudo ou nada). Depois de gravadas,
      // saem da prévia na hora — se um pagamento de fatura falhar em
      // seguida, tentar de novo não duplica o que já entrou.
      if (includedTransactions.length > 0) {
        await addTransactionsBulk(includedTransactions.map(toTransaction));
        setPreviewRows(prev => prev.filter(r => !(r.include && r.kind === "transaction")));
      }

      let paymentsDone = 0;
      for (const r of includedPayments) {
        if (!r.invoiceTarget) continue;
        try {
          await addInvoicePayment({ cardId: r.invoiceTarget.cardId, invoiceMonth: r.invoiceTarget.invoiceMonth, amount: r.amount, paidAt: r.date, notes: "Importado do extrato" });
        } catch {
          toast.error(`${includedTransactions.length} transações e ${paymentsDone} pagamento(s) de fatura importados; o resto falhou. Os que faltam continuam na lista pra tentar de novo.`);
          return;
        }
        paymentsDone += 1;
        setPreviewRows(prev => prev.filter(p => p !== r));
      }

      const parts = [];
      if (includedTransactions.length > 0) parts.push(`${includedTransactions.length} transaç${includedTransactions.length === 1 ? "ão" : "ões"}`);
      if (paymentsDone > 0) parts.push(`${paymentsDone} pagamento${paymentsDone === 1 ? "" : "s"} de fatura`);
      toast.success(`Importado: ${parts.join(" e ")}.`);
      reset();
      onClose();
    } catch (err) {
      // addTransactionsBulk já mostrou o toast de erro; nada foi gravado.
      console.error("Erro ao importar transações:", err);
    } finally {
      importLockRef.current = false;
      setImporting(false);
    }
  }

  return (
    <Modal open={open} onClose={handleClose} title="Importar Extrato" maxWidth={720}>
      {step === "upload" && (
        <div className="space-y-4">
          <p style={{ color: "var(--muted-foreground)", fontSize: "0.85rem" }}>
            Importe um extrato exportado do seu banco ou cartão (XLSX, CSV ou OFX) em vez de digitar cada transação uma por uma.
          </p>
          <label
            className="flex flex-col items-center justify-center gap-2 rounded-xl p-8 cursor-pointer"
            style={{ border: "1px dashed var(--border)", background: "var(--secondary)" }}
          >
            <Upload size={22} style={{ color: "var(--muted-foreground)" }} />
            <span style={{ color: "var(--foreground)", fontSize: "0.875rem", fontWeight: 500 }}>
              {loadingPreview ? "Conferindo com suas transações..." : "Escolher arquivo (.xlsx, .csv ou .ofx)"}
            </span>
            <input ref={fileInputRef} type="file" accept=".xlsx,.csv,.ofx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" disabled={loadingPreview} onChange={handleFileChange} />
          </label>
          <div className="flex justify-end">
            <Button type="button" variant="secondary" onClick={handleClose}>Cancelar</Button>
          </div>
        </div>
      )}

      {step === "mapping" && csvData && (
        <div className="space-y-4">
          <p style={{ color: "var(--muted-foreground)", fontSize: "0.85rem" }}>
            "{fileName}" — confirme qual coluna é qual antes de importar. Já tentamos adivinhar pelo nome do cabeçalho.
          </p>
          <div className="grid grid-cols-1 gap-3">
            {MAPPING_FIELDS.map(({ key, label }) => (
              <div key={key} className="space-y-1.5">
                <Label>{label}</Label>
                <Select value={mapping[key] >= 0 ? String(mapping[key]) : undefined} onValueChange={(v) => setMapping(m => ({ ...m, [key]: Number(v) }))}>
                  <SelectTrigger className="w-full"><SelectValue placeholder="Selecione a coluna" /></SelectTrigger>
                  <SelectContent>
                    {csvData.headers.map((h, i) => <SelectItem key={i} value={String(i)}>{h || `Coluna ${i + 1}`}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            ))}
          </div>
          <div className="rounded-xl overflow-x-auto" style={{ border: "1px solid var(--border)" }}>
            <table style={{ width: "100%", fontSize: "0.75rem" }}>
              <thead>
                <tr style={{ borderBottom: "1px solid var(--border)" }}>
                  {csvData.headers.map((h, i) => (
                    <th key={i} style={{ padding: "6px 10px", textAlign: "left", color: "var(--muted-foreground)", whiteSpace: "nowrap" }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {csvData.rows.slice(0, 3).map((row, i) => (
                  <tr key={i}>
                    {row.map((cell, j) => (
                      <td key={j} style={{ padding: "6px 10px", color: "var(--foreground)", whiteSpace: "nowrap" }}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex justify-between">
            <Button type="button" variant="secondary" onClick={reset}>Voltar</Button>
            <Button type="button" onClick={confirmMapping} disabled={loadingPreview}>{loadingPreview ? "Conferindo..." : "Continuar"}</Button>
          </div>
        </div>
      )}

      {step === "preview" && (
        <div className="space-y-3">
          <p style={{ color: "var(--muted-foreground)", fontSize: "0.85rem" }}>
            {statementInfo && <>Extrato do {statementInfo.bankName} reconhecido. </>}
            {previewRows.length} lançamentos encontrados — {includedRows.length} selecionado{includedRows.length === 1 ? "" : "s"} pra importar.
            {autoCategorizedCount > 0 && <> {autoCategorizedCount} já vieram categorizados.</>}
          </p>
          {balanceGap !== null && statementInfo?.balances && (
            balanceGap === 0 ? (
              <Notice tone="success">
                Extrato confere: saldo inicial de {formatCurrency(statementInfo.balances.opening)} + movimentações = saldo final de {formatCurrency(statementInfo.balances.closing)}. Nada ficou de fora.
              </Notice>
            ) : (
              <Notice tone="warning">
                As transações lidas não fecham com o saldo do extrato (diferença de {formatCurrency(Math.abs(balanceGap))}). Alguma linha pode não ter sido reconhecida — confira com o extrato do banco.
              </Notice>
            )
          )}
          {duplicateCount > 0 && (
            <Notice tone="warning">
              {duplicateCount} parece{duplicateCount === 1 ? "" : "m"} já estar lançada{duplicateCount === 1 ? "" : "s"} (mesmo tipo e valor, na data da compra ou do lançamento) — vi{duplicateCount === 1 ? "eio" : "eram"} desmarcada{duplicateCount === 1 ? "" : "s"}. Marque se não for duplicata de verdade.
            </Notice>
          )}
          {futureCount > 0 && (
            <Notice tone="warning">
              {futureCount} lançamento{futureCount === 1 ? "" : "s"} com data futura (agendado{futureCount === 1 ? "" : "s"}) vi{futureCount === 1 ? "eio" : "eram"} desmarcado{futureCount === 1 ? "" : "s"} — pode não acontecer. Importe depois que for efetivado.
            </Notice>
          )}
          {invoicePaymentCount > 0 && (
            <Notice tone="info">
              {cards.length > 0
                ? <>Pagamento de fatura de cartão entra como pagamento da fatura, não como gasto — as compras já estão no cartão, senão o mesmo dinheiro contaria duas vezes. Confira o cartão e a fatura de cada um.</>
                : <>Encontrei pagamento de fatura de cartão. Como você não tem cartão cadastrado, ele entra como despesa comum. Se você lança as compras do cartão uma por uma, cadastre o cartão em Cartões antes, pra não contar o gasto duas vezes.</>}
            </Notice>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span style={{ color: "var(--muted-foreground)", fontSize: "0.78rem" }}>
              Categoria e forma de pagamento sugeridas — confira antes de importar.
            </span>
            <Select value="" onValueChange={setPaymentMethodForAll}>
              <SelectTrigger className="w-48" size="sm" aria-label="Definir a forma de pagamento de todas as linhas">
                <SelectValue placeholder="Pagamento de todas..." />
              </SelectTrigger>
              <SelectContent>
                {PAYMENT_METHODS.map(m => <SelectItem key={m.id} value={m.id}>{m.icon} {m.label}</SelectItem>)}
                <SelectItem value={NONE}>— Não informado</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {hasCreditRows && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5" style={{ color: "var(--muted-foreground)", fontSize: "0.78rem" }}>
                <CreditCard size={13} /> Compras no crédito vão para a fatura do cartão:
              </span>
              <Select value={creditCardId || NONE} onValueChange={(v) => setCreditCardId(v === NONE ? "" : v)}>
                <SelectTrigger className="w-48" size="sm" aria-label="Cartão das compras no crédito"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {cards.map(c => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                  <SelectItem value={NONE}>— Nenhum cartão</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="rounded-xl overflow-y-auto" style={{ border: "1px solid var(--border)", maxHeight: 360 }}>
            <div className="divide-y" style={{ borderColor: "var(--border)" }}>
              {previewRows.map((row, i) => {
                const isPayment = row.kind === "invoicePayment";
                const flags = [
                  row.postedDate && `no banco em ${toLocalDate(row.postedDate).toLocaleDateString("pt-BR")}`,
                  isRowDuplicate(row, invoicePayments) && "possível duplicata",
                  row.isFuture && "data futura",
                ].filter(Boolean);
                return (
                  <div key={i} className="flex flex-wrap sm:flex-nowrap items-center gap-2 p-2.5" style={{ opacity: row.include ? 1 : 0.55 }}>
                    <Checkbox checked={row.include} onCheckedChange={() => toggleInclude(i)} aria-label={`Incluir "${row.description}" na importação`} />
                    <div className="flex-1 min-w-0 basis-full sm:basis-auto">
                      <p className="truncate" style={{ fontSize: "0.8rem", color: "var(--foreground)" }} title={row.rawText ?? row.description}>{row.description}</p>
                      <p style={{ fontSize: "0.7rem", color: "var(--muted-foreground)" }}>
                        {toLocalDate(row.date).toLocaleDateString("pt-BR")}
                        {flags.map(f => ` · ${f}`)}
                        {!isPayment && row.categorySource && SOURCE_LABEL[row.categorySource] && (
                          <span title="Categoria escolhida automaticamente — confira">
                            {" · "}<Sparkles size={10} style={{ display: "inline", verticalAlign: "-1px" }} /> {SOURCE_LABEL[row.categorySource]}
                          </span>
                        )}
                      </p>
                    </div>
                    <button type="button" onClick={() => toggleKindOrType(i)}
                      aria-label={`Mudar tipo de "${row.description}"`}
                      title={row.looksLikeInvoicePayment && cards.length > 0 ? "Alternar entre pagamento de fatura e despesa" : "Alternar entre receita e despesa"}
                      className="px-2 py-1 rounded-lg text-xs shrink-0"
                      style={{
                        background: isPayment ? "rgba(99,102,241,0.15)" : row.type === "income" ? "rgba(16,217,164,0.15)" : "rgba(239,68,68,0.15)",
                        color: isPayment ? "var(--primary)" : row.type === "income" ? "var(--success)" : "var(--red)",
                      }}>
                      {isPayment ? "Fatura" : row.type === "income" ? "Receita" : "Despesa"}
                    </button>
                    {isPayment && row.invoiceTarget ? (
                      <>
                        <Select value={row.invoiceTarget.cardId} onValueChange={(v) => updateInvoiceCard(i, v)}>
                          <SelectTrigger className="w-36 shrink-0" size="sm" aria-label={`Cartão de "${row.description}"`}><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {cards.map(c => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        <Select value={row.invoiceTarget.invoiceMonth} onValueChange={(v) => updateInvoiceMonth(i, v)}>
                          <SelectTrigger className="w-32 shrink-0" size="sm" aria-label={`Fatura paga por "${row.description}"`}><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {[...new Set([...invoiceOptions(row.date), row.invoiceTarget.invoiceMonth])].sort().map(m => (
                              <SelectItem key={m} value={m}>Fatura {formatInvoiceMonth(m)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </>
                    ) : (
                      <>
                        <Select value={row.categoryId} onValueChange={(v) => updateCategory(i, v)}>
                          <SelectTrigger className="w-36 shrink-0" size="sm" aria-label={`Categoria de "${row.description}"`}><SelectValue placeholder="Categoria" /></SelectTrigger>
                          <SelectContent>
                            {categories.map(c => <SelectItem key={c.id} value={c.id}>{c.icon} {c.name}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        <Select value={row.paymentMethod ?? NONE} onValueChange={(v) => updatePaymentMethod(i, v)}>
                          <SelectTrigger className="w-32 shrink-0" size="sm" aria-label={`Forma de pagamento de "${row.description}"`}><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {PAYMENT_METHODS.map(m => <SelectItem key={m.id} value={m.id}>{m.icon} {m.shortLabel}</SelectItem>)}
                            <SelectItem value={NONE}>— Não inf.</SelectItem>
                          </SelectContent>
                        </Select>
                      </>
                    )}
                    <span className="shrink-0" style={{ fontFamily: "var(--font-mono)", fontSize: "0.8rem", fontWeight: 600, width: 84, textAlign: "right", color: isPayment ? "var(--foreground)" : row.type === "income" ? "var(--success)" : "var(--red)" }}>
                      {formatCurrency(row.amount)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
          <div className="flex justify-between pt-1">
            <Button type="button" variant="secondary" onClick={reset} disabled={importing}>Cancelar</Button>
            <Button type="button" onClick={handleImport} disabled={importing || includedRows.length === 0}>
              {importing ? "Importando..." : `Importar ${includedRows.length}`}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

const NOTICE_TONES = {
  success: { bg: "rgba(16,217,164,0.1)", border: "rgba(16,217,164,0.3)", color: "var(--success)", Icon: CheckCircle2 },
  warning: { bg: "rgba(245,158,11,0.1)", border: "rgba(245,158,11,0.3)", color: "var(--warning)", Icon: AlertTriangle },
  info: { bg: "rgba(99,102,241,0.1)", border: "rgba(99,102,241,0.3)", color: "var(--foreground)", Icon: CreditCard },
};

function Notice({ tone, children }: { tone: keyof typeof NOTICE_TONES; children: ReactNode }) {
  const { bg, border, color, Icon } = NOTICE_TONES[tone];
  return (
    <div className="flex items-start gap-2 rounded-xl p-3" style={{ background: bg, border: `1px solid ${border}` }}>
      <Icon size={15} style={{ color, flexShrink: 0, marginTop: 2 }} />
      <p style={{ color, fontSize: "0.78rem" }}>{children}</p>
    </div>
  );
}
