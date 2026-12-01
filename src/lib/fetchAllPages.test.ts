import { describe, expect, it } from "vitest";
import { fetchAllPages, PAGE_SIZE } from "./fetchAllPages";

type Row = { id: string };

/** Simula o `.range()` do Supabase sobre uma "tabela" em memória. */
function fakeTable(rows: Row[], opts: { failOnFrom?: number } = {}) {
  const calls: number[] = [];
  const fetchPage = async (from: number, to: number, withCount: boolean) => {
    calls.push(from);
    if (from === opts.failOnFrom) return { data: null, error: { message: "falhou" } };
    return { data: rows.slice(from, to + 1), error: null, count: withCount ? rows.length : null };
  };
  return { fetchPage, calls };
}

const rowsOf = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));

describe("fetchAllPages", () => {
  it.each([0, 1, 999, 1000, 1001, 3500])("traz todas as %i linhas, em ordem", async (n) => {
    const { fetchPage } = fakeTable(rowsOf(n));
    const { data, error } = await fetchAllPages(fetchPage);
    expect(error).toBeNull();
    expect(data.map((r) => r.id)).toEqual(rowsOf(n).map((r) => r.id));
  });

  it("uma consulta só quando cabe numa página", async () => {
    const { fetchPage, calls } = fakeTable(rowsOf(10));
    await fetchAllPages(fetchPage);
    expect(calls).toEqual([0]);
  });

  it("devolve erro (e nada de dado parcial) se uma página falhar", async () => {
    const { fetchPage } = fakeTable(rowsOf(3500), { failOnFrom: 2 * PAGE_SIZE });
    expect(await fetchAllPages(fetchPage)).toEqual({ data: [], error: { message: "falhou" } });
  });

  it("continua buscando se a tabela cresceu depois da contagem", async () => {
    const rows = rowsOf(1500);
    const fetchPage = async (from: number, to: number, withCount: boolean) => {
      // A contagem diz 1500, mas chegam mais 600 antes das outras páginas.
      if (!withCount && rows.length === 1500) rows.push(...rowsOf(2100).slice(1500));
      return { data: rows.slice(from, to + 1), error: null, count: withCount ? 1500 : null };
    };
    const { data } = await fetchAllPages(fetchPage);
    expect(data).toHaveLength(2100);
  });

  it("descarta linhas repetidas entre páginas", async () => {
    const rows = rowsOf(1200);
    const fetchPage = async (from: number, to: number, withCount: boolean) => {
      // Uma linha nova no topo empurra tudo uma posição: a 1ª da página 2 repete a última da 1.
      const source = withCount ? rows : [{ id: "nova" }, ...rows];
      return { data: source.slice(from, to + 1), error: null, count: withCount ? rows.length : null };
    };
    const { data } = await fetchAllPages(fetchPage);
    expect(new Set(data.map((r) => r.id)).size).toBe(data.length);
  });
});
