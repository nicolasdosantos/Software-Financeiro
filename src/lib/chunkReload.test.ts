import { describe, expect, it, vi } from "vitest";
import { isChunkLoadError, reloadOnceForNewVersion } from "./chunkReload";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    getItem: (key: string) => (key in data ? data[key] : null),
    setItem: (key: string, value: string) => { data[key] = value; },
    data,
  };
}

describe("isChunkLoadError", () => {
  it("reconhece as mensagens de falha de import dinâmico de cada navegador", () => {
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://x/assets/Dashboard-abc.js"))).toBe(true);
    expect(isChunkLoadError(new TypeError("error loading dynamically imported module"))).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("Unable to preload CSS for /assets/Charts-123.css"))).toBe(true);
    expect(isChunkLoadError({ name: "ChunkLoadError", message: "Loading chunk 12 failed" })).toBe(true);
  });

  it("não confunde com outros erros", () => {
    expect(isChunkLoadError(new Error("Cannot read properties of undefined (reading 'map')"))).toBe(false);
    expect(isChunkLoadError(new DOMException("Failed to execute 'removeChild' on 'Node'", "NotFoundError"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError("Failed to fetch dynamically imported module")).toBe(false);
  });
});

describe("reloadOnceForNewVersion", () => {
  it("recarrega na primeira vez e grava quando foi", () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(reloadOnceForNewVersion({ storage, reload, now: () => 1_000_000 })).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    expect(storage.data["nexo-chunk-reload-at"]).toBe("1000000");
  });

  it("não recarrega de novo logo em seguida (evita loop)", () => {
    const storage = memoryStorage({ "nexo-chunk-reload-at": "1000000" });
    const reload = vi.fn();
    expect(reloadOnceForNewVersion({ storage, reload, now: () => 1_005_000 })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("volta a poder recarregar depois do intervalo (um deploy novo mais tarde)", () => {
    const storage = memoryStorage({ "nexo-chunk-reload-at": "1000000" });
    const reload = vi.fn();
    expect(reloadOnceForNewVersion({ storage, reload, now: () => 1_011_000 })).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("não recarrega sozinho se o sessionStorage não funciona", () => {
    const reload = vi.fn();
    const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => {} };
    expect(reloadOnceForNewVersion({ storage: broken, reload, now: () => 1 })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
