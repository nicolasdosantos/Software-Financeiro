/**
 * Quanto guardar por mês pra bater a meta no prazo. Com menos de um mês
 * pela frente, "por mês" não existe: o aporte é o que falta inteiro —
 * dividir pela fração do mês inflaria o valor (R$ 2.500 em 23 dias virava
 * R$ 3.260/mês, mais do que faltava).
 */
export function monthlyContribution(remaining: number, daysLeft: number): number {
  if (remaining <= 0 || daysLeft <= 0) return 0;
  return remaining / Math.max(1, daysLeft / 30);
}
