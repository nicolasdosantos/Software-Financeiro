/**
 * Recarregamento automático quando o navegador tenta abrir um pedaço do app
 * que não existe mais no servidor.
 *
 * Por que acontece: cada tela é um arquivo próprio (code-splitting, ver
 * App.tsx) com um hash no nome. A cada deploy os nomes mudam e os arquivos
 * antigos somem. Uma aba que ficou aberta (ou servida pelo cache do PWA) com
 * a versão anterior tenta buscar o nome antigo ao trocar de tela, recebe 404
 * e o import dinâmico falha. Recarregar pega o index.html novo, que aponta
 * pros arquivos novos — então a correção é só recarregar uma vez.
 *
 * Uma vez só: se recarregar não resolver (servidor fora do ar, sem
 * internet), recarregar de novo viraria um loop infinito. A trava fica no
 * sessionStorage (por aba) com um intervalo mínimo entre recargas.
 */

const RELOAD_KEY = "nexo-chunk-reload-at";
/** Não recarrega de novo se a última recarga por esse motivo foi há menos que isso. */
const MIN_INTERVAL_MS = 10_000;

/** Mensagens dos navegadores pra "não consegui baixar um módulo do app". */
const CHUNK_ERROR_PATTERNS = [
  /Failed to fetch dynamically imported module/i, // Chrome / Edge
  /error loading dynamically imported module/i, // Firefox
  /Importing a module script failed/i, // Safari
  /Unable to preload CSS/i, // Vite, CSS de uma tela
  /Loading (CSS )?chunk [\w-]+ failed/i,
];

export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name === "ChunkLoadError") return true;
  return typeof message === "string" && CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

interface ReloadDeps {
  storage: Pick<Storage, "getItem" | "setItem">;
  reload: () => void;
  now: () => number;
}

function defaultDeps(): ReloadDeps {
  return {
    storage: window.sessionStorage,
    reload: () => window.location.reload(),
    now: () => Date.now(),
  };
}

/**
 * Recarrega a página pra buscar a versão nova do app — no máximo uma vez a
 * cada MIN_INTERVAL_MS por aba. Devolve true se recarregou (quem chamou deve
 * só esperar), false se a trava impediu (aí o erro segue pra tela de erro).
 */
export function reloadOnceForNewVersion(deps: ReloadDeps = defaultDeps()): boolean {
  let last: number;
  try {
    last = Number(deps.storage.getItem(RELOAD_KEY)) || 0;
  } catch {
    // sessionStorage indisponível: sem trava não dá pra garantir que não vira
    // loop, então não recarrega sozinho — a tela de erro oferece o botão.
    return false;
  }
  const now = deps.now();
  if (now - last < MIN_INTERVAL_MS) return false;
  try {
    deps.storage.setItem(RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  deps.reload();
  return true;
}
