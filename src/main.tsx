
  import { createRoot } from "react-dom/client";
  import { MotionConfig } from "motion/react";
  import App from "./app/App.tsx";
import { ErrorBoundary } from "./app/components/ErrorBoundary";
import { reloadOnceForNewVersion } from "./lib/chunkReload";
  import "./styles/index.css";

  // O Vite avisa por esse evento quando falha ao pré-carregar um arquivo de
// uma tela (versão antiga do app depois de um deploy). Recarregar uma vez
// pega a versão nova; preventDefault impede o erro de seguir adiante.
window.addEventListener("vite:preloadError", (event) => {
  if (reloadOnceForNewVersion()) event.preventDefault();
});

createRoot(document.getElementById("root")!).render(
    // reducedMotion="user" respeita o prefers-reduced-motion do sistema
    // operacional automaticamente em todas as animações do Motion no app,
    // sem precisar tocar em cada componente individualmente.
    <MotionConfig reducedMotion="user">
      {/* Última rede de proteção: um erro fora das rotas (nos providers,
          por exemplo) também vira a tela de erro, não tela preta. */}
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </MotionConfig>
  );
