import { describe, expect, it } from "vitest";
import { monthlyContribution } from "./goals";

describe("monthlyContribution", () => {
  it("prazo menor que um mês: guarda o que falta inteiro, nunca mais", () => {
    expect(monthlyContribution(2500, 23)).toBe(2500);
    expect(monthlyContribution(2500, 1)).toBe(2500);
  });

  it("exatamente 30 dias: o que falta, em um mês", () => {
    expect(monthlyContribution(2500, 30)).toBe(2500);
  });

  it("divide o que falta pelos meses restantes", () => {
    expect(monthlyContribution(3000, 90)).toBe(1000);
  });

  it("meta batida ou prazo vencido: nada a guardar", () => {
    expect(monthlyContribution(0, 60)).toBe(0);
    expect(monthlyContribution(-100, 60)).toBe(0);
    expect(monthlyContribution(2500, 0)).toBe(0);
    expect(monthlyContribution(2500, -5)).toBe(0);
  });
});
