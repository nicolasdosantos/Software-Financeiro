import { PAYMENT_METHODS } from "../../../lib/paymentMethods";
import type { PaymentMethod } from "../../../lib/paymentMethods";

interface PaymentMethodPickerProps {
  value: PaymentMethod | null;
  onChange: (method: PaymentMethod | null) => void;
  /** id do rótulo externo (<Label id=...>), pra leitores de tela anunciarem
   * o grupo como "Forma de pagamento". */
  labelledBy?: string;
}

/**
 * Chips de forma de pagamento (Pix, Crédito, Débito...). Um chip por forma em
 * vez de um <Select>: são poucas opções, e ver todas de uma vez é mais
 * rápido no celular do que abrir uma lista. Clicar no chip já selecionado
 * desmarca — volta pra "não informado" (null), que é um estado válido.
 */
export function PaymentMethodPicker({ value, onChange, labelledBy }: PaymentMethodPickerProps) {
  return (
    <div role="group" aria-labelledby={labelledBy} className="flex flex-wrap gap-2">
      {PAYMENT_METHODS.map((method) => {
        const selected = value === method.id;
        return (
          <button
            key={method.id}
            type="button"
            onClick={() => onChange(selected ? null : method.id)}
            aria-pressed={selected}
            title={selected ? `${method.label} (clique de novo para desmarcar)` : method.label}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm transition-colors"
            style={{
              border: `1px solid ${selected ? method.color : "var(--border)"}`,
              // 40 (hex) = ~25% de opacidade — forte o bastante pra ler como
              // "selecionado" também no tema escuro, sem brigar com o texto.
              background: selected ? `${method.color}40` : "transparent",
              boxShadow: selected ? `0 0 0 1px ${method.color}` : "none",
              color: selected ? "var(--foreground)" : "var(--muted-foreground)",
              fontWeight: selected ? 500 : 400,
            }}
          >
            <span aria-hidden="true">{method.icon}</span>
            {method.shortLabel}
          </button>
        );
      })}
    </div>
  );
}
