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
import { PdfStatementError, readPdfRows } from "../../lib/pdfReader";
import { detectStatementProfile, reconciliationGap } from "../../lib/statementProfiles";
import type { StatementBalances } from "../../lib/statementProfiles";
import {
  buildImportMemory, buildImportRows, findNewDuplicates, importFingerprints, isRowDuplicate, merchantKey, offsetOptionsFor,
  planImport, refundOptions, reimbursementOptions, reimbursementTargetKey, suggestInvoiceTarget,
} from "../../lib/importSuggestions";
import type { ImportPlan, ImportRow, SuggestionSource } from "../../lib/importSuggestions";
import { ConfirmDeleteDialog } from "./shared/ConfirmDeleteDialog";
import { Modal } from "./shared/Modal";
import { Button } from "./ui/button";
import { Label } from "./ui/label";
import { Input } from "./ui/input";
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
 * Importa um extrato de banco/cartão (PDF, XLSX, CSV ou OFX) e transforma em
 * transações reais, em vez de exigir digitar uma por uma. OFX é lido
 * automaticamente; layouts de banco conhecidos (ver statementProfiles, ex:
 * o .xlsx e o PDF do Banco do Brasil) também, e ainda conferem o saldo inicial e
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
    addTransactionsBulk, addInvoicePayment, updateTransaction, deleteTransaction,
    fetchTransactionsInRange, fetchTransactionsByImportRefs, fetchInvoicePayments, fetchHandledRefs, addHandledRefs,
    ownAccountNames, addOwnAccountNames,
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
  /** Plano esperando o usuário confirmar a exclusão de compras já gravadas
   * (estorno total). */
  const [pendingPlan, setPendingPlan] = useState<ImportPlan | null>(null);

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

  /** O que já está gravado e pode colidir com o extrato: o período dele e
   * tudo que já leva alguma das impressões digitais (de qualquer data). */
  async function fetchExisting(parsed: ParsedTransaction[], fingerprints: string[]): Promise<Transaction[]> {
    const [from, to] = dateRange(parsed);
    const [inRange, byRefs] = await Promise.all([fetchTransactionsInRange(from, to), fetchTransactionsByImportRefs(fingerprints)]);
    const byId = new Map([...inRange, ...byRefs].map(t => [t.id, t]));
    return [...byId.values()];
  }

  async function buildPreview(parsed: ParsedTransaction[]) {
    setLoadingPreview(true);
    try {
      const fingerprints = importFingerprints(parsed);
      const [existing, handledRefs] = await Promise.all([fetchExisting(parsed, fingerprints), fetchHandledRefs(fingerprints)]);
      setPreviewRows(buildImportRows(parsed, {
        handledRefs,
        ownAccountNames,
        categories,
        memory: buildImportMemory(transactions),
        existing,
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

    const isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
    if (isPdf || /\.xlsx$/i.test(file.name)) {
      let rows: string[][];
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        rows = isPdf ? await readPdfRows(bytes) : readXlsxRows(bytes);
      } catch (err) {
        if (isPdf && !(err instanceof PdfStatementError)) console.error(err);
        toast.error(err instanceof Error ? err.message : "Não consegui ler esse arquivo.");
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

  function updateRow(id: string, patch: Partial<ImportRow>) {
    setPreviewRows(prev => prev.map(r => r.id === id ? { ...r, ...patch } : r));
  }
  function toggleInclude(id: string) {
    setPreviewRows(prev => prev.map(r => r.id === id ? { ...r, include: !r.include } : r));
  }
  /** Linhas do mesmo estabelecimento (pelo nome do banco), mesmo tipo. */
  function sameMerchant(a: ImportRow, b: ImportRow): boolean {
    const key = merchantKey(a.bankDescription);
    return a.id !== b.id && a.type === b.type && key !== "" && merchantKey(b.bankDescription) === key;
  }
  // Escolher a categoria de uma linha aplica a mesma escolha às outras
  // linhas do mesmo estabelecimento que ainda estão com a sugestão automática
  // (3 compras no "Uni Acai" = 1 clique, não 3). Linhas já escolhidas à mão
  // não são tocadas.
  function updateCategory(id: string, categoryId: string) {
    setPreviewRows(prev => {
      const target = prev.find(r => r.id === id);
      if (!target) return prev;
      return prev.map(r => r.id === id || (r.categorySource !== null && sameMerchant(target, r))
        ? { ...r, categoryId, categorySource: null }
        : r);
    });
  }
  function updateName(id: string, description: string) {
    updateRow(id, { description, nameSource: "user" });
  }
  // Ao sair do campo, o nome vale também pras outras linhas do mesmo lugar
  // que o usuário ainda não renomeou (as 4 do "Manoel Marcos" de uma vez).
  // Nome apagado volta pro do banco.
  function commitName(id: string) {
    setPreviewRows(prev => {
      const target = prev.find(r => r.id === id);
      if (!target) return prev;
      const description = target.description.trim().slice(0, 120) || target.bankDescription;
      return prev.map(r => {
        if (r.id === id) return { ...r, description };
        if (r.nameSource !== "user" && sameMerchant(target, r)) return { ...r, description, nameSource: "user" };
        return r;
      });
    });
  }
  function updatePaymentMethod(id: string, value: string) {
    updateRow(id, { paymentMethod: isPaymentMethod(value) ? value : null });
  }
  // Extrato de cartão de crédito inteiro, por exemplo: tudo é crédito, não
  // faz sentido trocar linha por linha. Só vale pras transações comuns.
  function setPaymentMethodForAll(value: string) {
    const paymentMethod = isPaymentMethod(value) ? value : null;
    setPreviewRows(prev => prev.map(r => r.kind === "transaction" ? { ...r, paymentMethod } : r));
  }
  /** O que a linha vira: despesa, receita, reembolso (só receitas) ou
   * pagamento de fatura (só o que parece pagamento de fatura, com cartão). */
  function kindOptions(row: ImportRow): { value: string; label: string }[] {
    const options = [{ value: "expense", label: "Despesa" }, { value: "income", label: "Receita" }];
    if (row.type === "income" || row.kind === "reimbursement" || row.kind === "refund") {
      options.push({ value: "reimbursement", label: "Reembolso" }, { value: "refund", label: "Estorno" });
    }
    if (row.looksLikeInvoicePayment && cards.length > 0) options.push({ value: "invoicePayment", label: "Fatura" });
    options.push({ value: "transfer", label: "Transferência" });
    return options;
  }
  function kindValue(row: ImportRow): string {
    return row.kind === "transaction" ? row.type : row.kind;
  }
  function updateKind(id: string, value: string) {
    const row = previewRows.find(r => r.id === id);
    if (!row) return;
    if (value === "transfer") {
      updateRow(id, { kind: "transfer" });
    } else if (value === "invoicePayment") {
      const invoiceTarget = row.invoiceTarget ?? suggestInvoiceTarget(row.amount, row.date, cards, transactions, invoicePayments);
      updateRow(id, { kind: "invoicePayment", invoiceTarget });
    } else if (value === "refund") {
      const candidate = { ...row, type: "income" as const, kind: "refund" as const };
      const reimbursementTarget = refundOptions(candidate, previewRows, transactions)[0]?.target ?? null;
      updateRow(id, { kind: "refund", type: "income", reimbursementTarget });
    } else if (value === "reimbursement") {
      // Reembolso é sempre dinheiro que entrou.
      const reimbursementTarget = row.reimbursementTarget ?? reimbursementOptions({ ...row, type: "income" }, previewRows, transactions)[0]?.target ?? null;
      updateRow(id, { kind: "reimbursement", type: "income", reimbursementTarget });
    } else if (value === "income" || value === "expense") {
      updateRow(id, { kind: "transaction", type: value });
    }
  }
  function updateReimbursementTarget(id: string, key: string) {
    const row = previewRows.find(r => r.id === id);
    if (!row) return;
    const option = offsetOptionsFor(row, previewRows, transactions).find(o => reimbursementTargetKey(o.target) === key);
    if (option) updateRow(id, { reimbursementTarget: option.target });
  }
  function updateInvoiceCard(id: string, cardId: string) {
    const row = previewRows.find(r => r.id === id);
    if (!row?.invoiceTarget) return;
    updateRow(id, { invoiceTarget: { ...row.invoiceTarget, cardId } });
  }
  function updateInvoiceMonth(id: string, invoiceMonth: string) {
    const row = previewRows.find(r => r.id === id);
    if (!row?.invoiceTarget) return;
    updateRow(id, { invoiceTarget: { ...row.invoiceTarget, invoiceMonth } });
  }

  const includedRows = previewRows.filter(r => r.include);
  const includedPayments = includedRows.filter(r => r.kind === "invoicePayment");
  const duplicateCount = previewRows.filter(r => isRowDuplicate(r, invoicePayments)).length;
  const futureCount = previewRows.filter(r => r.isFuture).length;
  const invoicePaymentCount = previewRows.filter(r => r.looksLikeInvoicePayment).length;
  const rememberedCount = previewRows.filter(r => r.nameSource === "history").length;
  const autoCategorizedCount = previewRows.filter(r => r.kind === "transaction" && (r.categorySource === "history" || r.categorySource === "keyword")).length;
  const hasCreditRows = cards.length > 0 && includedRows.some(r => r.kind === "transaction" && r.paymentMethod === "credit" && r.type === "expense");
  const balanceGap = statementInfo?.balanceGap ?? null;

  async function handleImport() {
    if (importLockRef.current) return;
    if (includedRows.length === 0) {
      toast.error("Selecione pelo menos uma transação pra importar.");
      return;
    }
    // Valida tudo antes de gravar qualquer coisa.
    const plan = planImport(previewRows, {
      categories,
      ownAccountNames,
      transactions,
      creditCard: cards.find(c => c.id === creditCardId) ?? null,
      invoiceMonthFor: (date, card) => getInvoiceMonthForDate(date, card.closingDay, card.dueDay),
    });
    if ("error" in plan) {
      toast.error(plan.error);
      return;
    }
    // Estorno total de compra já gravada exclui a compra: pede confirmação.
    if (plan.deletes.length > 0) {
      setPendingPlan(plan);
      return;
    }
    await runImport(plan);
  }

  async function runImport(plan: ImportPlan) {
    if (importLockRef.current) return;
    importLockRef.current = true;
    setImporting(true);
    try {
      // Re-checa contra o banco: algo pode ter sido lançado enquanto o
      // usuário revisava a prévia (outra aba, outro aparelho).
      let freshExisting: Transaction[];
      let freshPayments: typeof invoicePayments;
      let freshHandled: Set<string>;
      try {
        const fingerprints = previewRows.map(r => r.fingerprint);
        [freshExisting, freshPayments, freshHandled] = await Promise.all([
          fetchExisting(previewRows, fingerprints),
          fetchInvoicePayments(),
          fetchHandledRefs(fingerprints),
        ]);
      } catch {
        toast.error("Não consegui conferir duplicatas agora. Verifique a conexão e tente de novo.");
        return;
      }
      const newDuplicates = findNewDuplicates(previewRows, freshExisting, invoicePayments, freshPayments, freshHandled);
      if (newDuplicates.length > 0) {
        setPreviewRows(prev => prev.map(r => newDuplicates.includes(r.id) ? { ...r, include: false, duplicateTransaction: true } : r));
        toast.warning(`${newDuplicates.length} lançamento${newDuplicates.length === 1 ? " foi gravado" : "s foram gravados"} enquanto você revisava — desmarquei pra não duplicar. Confira e importe de novo.`);
        return;
      }

      // Cada etapa, ao dar certo, tira da prévia o que gravou — se uma etapa
      // seguinte falhar, tentar de novo não duplica o que já entrou.
      // 1) transações novas (com os reembolsos de linhas deste extrato
      //    abatidos): um insert só, tudo ou nada.
      if (plan.inserts.length > 0) {
        await addTransactionsBulk(plan.inserts.map(i => i.transaction));
        const done = new Set([...plan.inserts.map(i => i.rowId), ...plan.reimbursementRowIds]);
        setPreviewRows(prev => prev.filter(r => !done.has(r.id)));
      }

      // 2) reembolsos abatidos de transações já gravadas.
      // Só as linhas de reembolso/estorno (não a compra anulada junto).
      const offsetRowIds = new Set(previewRows.filter(r => r.kind === "reimbursement" || r.kind === "refund").map(r => r.id));
      let reimbursedDone = plan.reimbursementRowIds.filter(id => offsetRowIds.has(id)).length;
      for (const update of plan.updates) {
        try {
          await updateTransaction(update.transaction);
        } catch {
          toast.error("Parte da importação foi gravada, mas um reembolso falhou. O que falta continua na lista pra tentar de novo.");
          return;
        }
        reimbursedDone += update.rowIds.length;
        setPreviewRows(prev => prev.filter(r => !update.rowIds.includes(r.id)));
      }

      // 3) estornos totais de compras já gravadas: a compra sai.
      for (const removal of plan.deletes) {
        try {
          await deleteTransaction(removal.transaction.id);
        } catch {
          toast.error("Parte da importação foi gravada, mas a exclusão de uma compra estornada falhou. O que falta continua na lista pra tentar de novo.");
          return;
        }
        reimbursedDone += removal.rowIds.length;
        setPreviewRows(prev => prev.filter(r => !removal.rowIds.includes(r.id)));
      }
      // ...e as linhas do extrato que ela e o estorno representavam ficam
      // marcadas, pra reimportar não trazer de volta.
      if (plan.handledRefs.length > 0) {
        const remembered = await addHandledRefs(plan.handledRefs).catch(() => false);
        if (!remembered) {
          toast.warning("Estorno aplicado, mas sem a migração mais recente do supabase/schema.sql ele pode voltar se você reimportar o mesmo extrato.");
        }
      }

      // 4) transferências entre contas próprias: só ficam marcadas como
      //    tratadas (não são gasto nem ganho); o nome aprendido passa a ser
      //    reconhecido sozinho nos próximos extratos.
      if (plan.transferRefs.length > 0) {
        const remembered = await addHandledRefs(plan.transferRefs, "transfer").catch(() => false);
        if (!remembered) {
          toast.warning("Transferências não gravadas como tratadas: rode a migração mais recente do supabase/schema.sql, senão elas voltam se você reimportar o mesmo extrato.");
        }
        setPreviewRows(prev => prev.filter(r => !plan.transferRowIds.includes(r.id)));
      }
      if (plan.newOwnAccountNames.length > 0) {
        await addOwnAccountNames(plan.newOwnAccountNames).catch(() => {
          toast.warning("Não consegui lembrar o nome da sua outra conta — da próxima vez marque a transferência de novo.");
        });
      }

      // 5) pagamentos de fatura.
      let paymentsDone = 0;
      for (const r of includedPayments) {
        if (!r.invoiceTarget) continue;
        try {
          await addInvoicePayment({ cardId: r.invoiceTarget.cardId, invoiceMonth: r.invoiceTarget.invoiceMonth, amount: r.amount, paidAt: r.date, notes: "Importado do extrato" });
        } catch {
          toast.error("Parte da importação foi gravada, mas um pagamento de fatura falhou. O que falta continua na lista pra tentar de novo.");
          return;
        }
        paymentsDone += 1;
        setPreviewRows(prev => prev.filter(p => p.id !== r.id));
      }

      const parts = [];
      if (plan.inserts.length > 0) parts.push(`${plan.inserts.length} transaç${plan.inserts.length === 1 ? "ão" : "ões"}`);
      if (reimbursedDone > 0) parts.push(`${reimbursedDone} reembolso${reimbursedDone === 1 ? "" : "s"}/estorno${reimbursedDone === 1 ? "" : "s"} aplicado${reimbursedDone === 1 ? "" : "s"}`);
      if (plan.transferRowIds.length > 0) parts.push(`${plan.transferRowIds.length} transferência${plan.transferRowIds.length === 1 ? "" : "s"} entre suas contas (não contam como gasto)`);
      if (paymentsDone > 0) parts.push(`${paymentsDone} pagamento${paymentsDone === 1 ? "" : "s"} de fatura`);
      toast.success(`Importado: ${parts.join(", ")}.`);
      reset();
      onClose();
    } catch (err) {
      // addTransactionsBulk já mostrou o toast de erro; nada foi gravado nessa etapa.
      console.error("Erro ao importar transações:", err);
    } finally {
      importLockRef.current = false;
      setImporting(false);
    }
  }

  return (
    <Modal open={open} onClose={handleClose} title="Importar Extrato" maxWidth={step === "preview" ? 1000 : 720}>
      {step === "upload" && (
        <div className="space-y-4">
          <p style={{ color: "var(--muted-foreground)", fontSize: "0.85rem" }}>
            Importe um extrato exportado do seu banco ou cartão (PDF, XLSX, CSV ou OFX) em vez de digitar cada transação uma por uma.
          </p>
          <label
            className="flex flex-col items-center justify-center gap-2 rounded-xl p-8 cursor-pointer"
            style={{ border: "1px dashed var(--border)", background: "var(--secondary)" }}
          >
            <Upload size={22} style={{ color: "var(--muted-foreground)" }} />
            <span style={{ color: "var(--foreground)", fontSize: "0.875rem", fontWeight: 500 }}>
              {loadingPreview ? "Conferindo com suas transações..." : "Escolher arquivo (.pdf, .xlsx, .csv ou .ofx)"}
            </span>
            <input ref={fileInputRef} type="file" accept=".pdf,.xlsx,.csv,.ofx,application/pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" disabled={loadingPreview} onChange={handleFileChange} />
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
            {rememberedCount > 0 && <> {rememberedCount} com o nome que você deu antes.</>}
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
              {duplicateCount} parece{duplicateCount === 1 ? "" : "m"} já estar lançada{duplicateCount === 1 ? "" : "s"} (já importada de um extrato antes, ou lançada à mão com o mesmo tipo, valor e data) — vi{duplicateCount === 1 ? "eio" : "eram"} desmarcada{duplicateCount === 1 ? "" : "s"}. Marque se não for duplicata de verdade.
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
              Dá pra renomear cada linha — o nome e a categoria ficam lembrados pros próximos extratos. Pix de amigo pagando a parte dele? Mude o tipo pra "Reembolso". Pix pra outra conta sua? "Transferência".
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
              {previewRows.map(row => {
                const isPayment = row.kind === "invoicePayment";
                const isReimbursement = row.kind === "reimbursement" || row.kind === "refund";
                const isTransfer = row.kind === "transfer";
                const reimbursedHere = previewRows
                  .filter(r => r.include && (r.kind === "reimbursement" || r.kind === "refund") && r.reimbursementTarget?.kind === "row" && r.reimbursementTarget.rowId === row.id)
                  .reduce((sum, r) => sum + r.amount, 0);
                const flags = [
                  reimbursedHere > 0 && (reimbursedHere >= row.amount - 0.005
                    ? "estornada por inteiro — compra e estorno não serão gravados"
                    : `abatido ${formatCurrency(reimbursedHere)} → fica ${formatCurrency(row.amount - reimbursedHere)}`),
                  row.looksLikeRefund && row.kind === "transaction" && "parece estorno, mas não achei a compra — mude o tipo pra Estorno e escolha",
                  isTransfer && row.transferSource === "name" && "conta sua (nome lembrado)",
                  row.postedDate && `no banco em ${toLocalDate(row.postedDate).toLocaleDateString("pt-BR")}`,
                  row.description !== row.bankDescription && `no extrato: ${row.bankDescription}`,
                  row.nameSource === "history" && "nome lembrado",
                  isRowDuplicate(row, invoicePayments) && "possível duplicata",
                  row.isFuture && "data futura",
                ].filter(Boolean);
                const amountColor = isPayment || isReimbursement || isTransfer ? "var(--foreground)" : row.type === "income" ? "var(--success)" : "var(--red)";
                const kindColor = isTransfer
                  ? { background: "var(--secondary)", color: "var(--muted-foreground)" }
                  : isPayment || isReimbursement
                  ? { background: "rgba(99,102,241,0.15)", color: "var(--primary)" }
                  : row.type === "income"
                    ? { background: "rgba(16,217,164,0.15)", color: "var(--success)" }
                    : { background: "rgba(239,68,68,0.15)", color: "var(--red)" };
                return (
                  <div key={row.id} className="flex flex-wrap sm:flex-nowrap items-center gap-2 p-2.5" style={{ opacity: row.include ? 1 : 0.55 }}>
                    <Checkbox checked={row.include} onCheckedChange={() => toggleInclude(row.id)} aria-label={`Incluir "${row.description}" na importação`} />
                    <div className="flex-1 min-w-0 basis-full sm:basis-auto">
                      <Input
                        value={row.description}
                        onChange={(e) => updateName(row.id, e.target.value)}
                        onBlur={() => commitName(row.id)}
                        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                        maxLength={120}
                        aria-label={`Nome de "${row.bankDescription}"`}
                        title={row.rawText ?? row.bankDescription}
                        className="h-7 px-2"
                        style={{ fontSize: "0.8rem" }}
                      />
                      <p className="truncate mt-0.5" style={{ fontSize: "0.7rem", color: "var(--muted-foreground)" }}>
                        {toLocalDate(row.date).toLocaleDateString("pt-BR")}
                        {flags.map(f => ` · ${f}`)}
                        {row.kind === "transaction" && row.categorySource && SOURCE_LABEL[row.categorySource] && (
                          <span title="Categoria escolhida automaticamente — confira">
                            {" · "}<Sparkles size={10} style={{ display: "inline", verticalAlign: "-1px" }} /> {SOURCE_LABEL[row.categorySource]}
                          </span>
                        )}
                      </p>
                    </div>
                    <Select value={kindValue(row)} onValueChange={(v) => updateKind(row.id, v)}>
                      <SelectTrigger className="w-28 shrink-0 text-xs" size="sm" aria-label={`Tipo de "${row.description}"`} style={kindColor}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {kindOptions(row).map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    {isPayment && row.invoiceTarget ? (
                      <>
                        <Select value={row.invoiceTarget.cardId} onValueChange={(v) => updateInvoiceCard(row.id, v)}>
                          <SelectTrigger className="w-36 shrink-0" size="sm" aria-label={`Cartão de "${row.description}"`}><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {cards.map(c => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        <Select value={row.invoiceTarget.invoiceMonth} onValueChange={(v) => updateInvoiceMonth(row.id, v)}>
                          <SelectTrigger className="w-32 shrink-0" size="sm" aria-label={`Fatura paga por "${row.description}"`}><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {[...new Set([...invoiceOptions(row.date), row.invoiceTarget.invoiceMonth])].sort().map(m => (
                              <SelectItem key={m} value={m}>Fatura {formatInvoiceMonth(m)}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </>
                    ) : isTransfer ? (
                      <span className="shrink-0" style={{ width: 272, fontSize: "0.72rem", color: "var(--muted-foreground)" }}>
                        Entre suas contas — não conta como gasto nem receita.
                      </span>
                    ) : isReimbursement ? (
                      <ReimbursementSelect
                        row={row}
                        options={offsetOptionsFor(row, previewRows, transactions)}
                        onChange={(key) => updateReimbursementTarget(row.id, key)}
                      />
                    ) : (
                      <>
                        <Select value={row.categoryId} onValueChange={(v) => updateCategory(row.id, v)}>
                          <SelectTrigger className="w-36 shrink-0" size="sm" aria-label={`Categoria de "${row.description}"`}><SelectValue placeholder="Categoria" /></SelectTrigger>
                          <SelectContent>
                            {categories.map(c => <SelectItem key={c.id} value={c.id}>{c.icon} {c.name}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        <Select value={row.paymentMethod ?? NONE} onValueChange={(v) => updatePaymentMethod(row.id, v)}>
                          <SelectTrigger className="w-32 shrink-0" size="sm" aria-label={`Forma de pagamento de "${row.description}"`}><SelectValue /></SelectTrigger>
                          <SelectContent>
                            {PAYMENT_METHODS.map(m => <SelectItem key={m.id} value={m.id}>{m.icon} {m.shortLabel}</SelectItem>)}
                            <SelectItem value={NONE}>— Não inf.</SelectItem>
                          </SelectContent>
                        </Select>
                      </>
                    )}
                    <span className="shrink-0" style={{ fontFamily: "var(--font-mono)", fontSize: "0.8rem", fontWeight: 600, width: 84, textAlign: "right", color: amountColor }}>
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
      <ConfirmDeleteDialog
        open={pendingPlan !== null}
        onClose={() => setPendingPlan(null)}
        onConfirm={async () => {
          const plan = pendingPlan;
          setPendingPlan(null);
          if (plan) await runImport(plan);
        }}
        title="Excluir compras estornadas?"
        description={`Estorno total: ${pendingPlan?.deletes.map(d => `"${d.transaction.description}" (${formatCurrency(d.transaction.amount)})`).join(", ")} ${pendingPlan?.deletes.length === 1 ? "será excluída" : "serão excluídas"}, junto com o estorno. Não dá pra desfazer.`}
        errorLog="Erro ao importar com estorno total:"
        icon="↩️"
        confirmLabel="Excluir e importar"
        confirmingLabel="Importando..."
      />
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

/** Escolha da despesa que um reembolso abate, com o valor que vai sobrar. */
function ReimbursementSelect({ row, options, onChange }: {
  row: ImportRow;
  options: ReturnType<typeof reimbursementOptions>;
  onChange: (key: string) => void;
}) {
  if (options.length === 0) {
    return (
      <span className="shrink-0" style={{ width: 272, fontSize: "0.72rem", color: "var(--warning)" }}>
        {row.kind === "refund" ? "Nenhuma compra desse valor ou maior nos últimos 120 dias." : "Nenhuma despesa maior que esse valor nos últimos 60 dias."}
      </span>
    );
  }
  return (
    <Select value={row.reimbursementTarget ? reimbursementTargetKey(row.reimbursementTarget) : undefined} onValueChange={onChange}>
      <SelectTrigger className="shrink-0" style={{ width: 272 }} size="sm" aria-label={`Despesa abatida por "${row.description}"`}>
        <SelectValue placeholder={row.kind === "refund" ? "Estorno de qual compra?" : "De qual despesa?"} />
      </SelectTrigger>
      <SelectContent>
        {options.map(o => (
          <SelectItem key={reimbursementTargetKey(o.target)} value={reimbursementTargetKey(o.target)}>
            {o.description} · {toLocalDate(o.date).toLocaleDateString("pt-BR")} · {formatCurrency(o.amount)}
            {o.amount - row.amount < 0.005 ? " → anula a compra" : ` → fica ${formatCurrency(o.amount - row.amount)}`}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
