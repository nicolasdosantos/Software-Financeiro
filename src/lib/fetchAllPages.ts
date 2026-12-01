/**
 * O Supabase (PostgREST) devolve no máximo 1000 linhas por consulta, sem
 * erro nem aviso — o resto simplesmente não vem. Tudo que pode passar disso
 * (transações, com o tempo) precisa ser buscado em páginas.
 */
export const PAGE_SIZE = 1000;

/** Quantas páginas buscar ao mesmo tempo: rápido sem disparar dezenas de
 * requisições de uma vez. */
const CONCURRENCY = 4;

interface PageResult<T, E> {
  data: T[] | null;
  error: E | null;
  count?: number | null;
}

/**
 * Busca todas as linhas de uma consulta, página por página. `fetchPage`
 * recebe o intervalo (inclusivo, como o `.range()` do Supabase) e se deve
 * pedir a contagem total — só a primeira pede, pra saber quantas páginas
 * faltam e buscar o resto em paralelo.
 *
 * A consulta PRECISA ter ordenação estável e única (ex: data + id), senão
 * linhas empatadas podem repetir ou sumir entre páginas.
 *
 * Se linhas forem criadas durante a busca, a última página vem cheia: aí
 * continua buscando até uma página incompleta. Linhas repetidas (deslocadas
 * entre páginas por inserção/remoção no meio) são descartadas pelo `id`.
 */
export async function fetchAllPages<T extends { id: string }, E>(
  fetchPage: (from: number, to: number, withCount: boolean) => PromiseLike<PageResult<T, E>>,
): Promise<{ data: T[]; error: E | null }> {
  const first = await fetchPage(0, PAGE_SIZE - 1, true);
  if (first.error) return { data: [], error: first.error };
  const pages: T[][] = [first.data ?? []];
  if (pages[0].length < PAGE_SIZE) return { data: pages[0], error: null };

  const total = first.count ?? PAGE_SIZE;
  const starts: number[] = [];
  for (let from = PAGE_SIZE; from < total; from += PAGE_SIZE) starts.push(from);

  for (let i = 0; i < starts.length; i += CONCURRENCY) {
    const batch = starts.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map((from) => fetchPage(from, from + PAGE_SIZE - 1, false)));
    for (const result of results) {
      if (result.error) return { data: [], error: result.error };
      pages.push(result.data ?? []);
    }
  }

  // Cresceu durante a busca (ou a contagem não veio): segue até uma página incompleta.
  let next = PAGE_SIZE * pages.length;
  while (pages[pages.length - 1].length === PAGE_SIZE) {
    const result = await fetchPage(next, next + PAGE_SIZE - 1, false);
    if (result.error) return { data: [], error: result.error };
    pages.push(result.data ?? []);
    next += PAGE_SIZE;
  }

  const seen = new Set<string>();
  const data: T[] = [];
  for (const row of pages.flat()) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    data.push(row);
  }
  return { data, error: null };
}
