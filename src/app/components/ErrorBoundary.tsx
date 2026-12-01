import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { isChunkLoadError, reloadOnceForNewVersion } from "../../lib/chunkReload";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Quando muda (ex: a rota atual), um erro mostrado é descartado e a tela
   * tenta renderizar de novo — trocar de página pelo menu sai da tela de erro. */
  resetKey?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Sem isso, um erro em qualquer componente desmonta a árvore inteira do
 * React e sobra só o fundo escuro do body: a "tela preta", sem nenhuma pista
 * do que houve nem jeito de sair dela além de recarregar na mão. Aqui o erro
 * vira uma mensagem com um botão de recarregar — e, quando é só o app
 * desatualizado depois de um deploy (ver lib/chunkReload), recarrega sozinho.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Erro capturado na tela:", error, info.componentStack);
    if (isChunkLoadError(error)) reloadOnceForNewVersion();
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const outdated = isChunkLoadError(error);
    return (
      <div role="alert" style={{
        minHeight: "100%", display: "flex", alignItems: "center", justifyContent: "center",
        padding: "24px", background: "var(--background)",
      }}>
        <div style={{
          maxWidth: 420, width: "100%", textAlign: "center", padding: "28px 24px", borderRadius: 20,
          background: "var(--card)", border: "1px solid var(--border)",
        }}>
          <div aria-hidden="true" style={{ fontSize: "2rem", marginBottom: 8 }}>{outdated ? "🔄" : "⚠️"}</div>
          <h1 style={{ fontSize: "1.1rem", fontWeight: 700, color: "var(--foreground)", margin: "0 0 8px" }}>
            {outdated ? "Tem uma versão nova do Nexo" : "Algo deu errado nesta tela"}
          </h1>
          <p style={{ fontSize: "0.875rem", color: "var(--muted-foreground)", margin: "0 0 20px" }}>
            {outdated
              ? "Recarregue a página para carregar a versão atualizada. Seus dados estão salvos."
              : "Seus dados estão salvos. Recarregue a página; se continuar, tente outra tela pelo menu."}
          </p>
          <button type="button" onClick={() => window.location.reload()} style={{
            padding: "10px 20px", borderRadius: 12, border: "none", cursor: "pointer", fontWeight: 600,
            fontSize: "0.875rem", background: "var(--primary)", color: "#fff",
          }}>
            Recarregar a página
          </button>
        </div>
      </div>
    );
  }
}
