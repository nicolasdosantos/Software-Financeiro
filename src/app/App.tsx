import { Suspense, lazy } from "react";
import type { ComponentType, ReactNode } from "react";
import { BrowserRouter, Routes, Route, useLocation } from "react-router-dom";

import { AuthProvider } from "./context/AuthContext";
import { FinanceProvider } from "./context/FinanceContext";
import { AccentColorEffect } from "./components/AccentColorEffect";
import { ThemeEffect } from "./components/ThemeEffect";
import { ThemedToaster } from "./components/ThemedToaster";

import { ErrorBoundary } from "./components/ErrorBoundary";
import { isChunkLoadError, reloadOnceForNewVersion } from "../lib/chunkReload";

import MainLayout from "./layouts/MainLayout";

import { ProtectedRoute } from "../routes/ProtectedRoute";

// Code-splitting por rota: cada página vira seu próprio chunk, baixado só
// quando o usuário navega até ela, em vez de tudo (Recharts dos gráficos,
// o wizard de importação, etc.) entrar no bundle inicial. As páginas usam
// export nomeado (não default), daí o .then(m => ({ default: m.X })) —
// React.lazy() exige um módulo com export default.
//
// lazyPage = lazy + recarregar sozinho quando o arquivo da tela não existe
// mais no servidor (deploy novo com a aba ainda na versão antiga — ver
// lib/chunkReload). Enquanto recarrega, devolve uma promise que nunca
// resolve: o Suspense segue mostrando "Carregando..." em vez de piscar erro.
function lazyPage<T extends ComponentType>(load: () => Promise<{ default: T }>) {
  return lazy(() => load().catch((error: unknown) => {
    if (isChunkLoadError(error) && reloadOnceForNewVersion()) return new Promise<never>(() => {});
    throw error;
  }));
}

/** Erro numa tela vira mensagem com "Recarregar" (não tela preta); trocar de
 * página pelo menu (pathname novo) sai da tela de erro. */
function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const location = useLocation();
  return <ErrorBoundary resetKey={location.pathname}>{children}</ErrorBoundary>;
}

const Login = lazyPage(() => import("./pages/Login").then((m) => ({ default: m.Login })));
const Cadastro = lazyPage(() => import("./pages/Cadastro").then((m) => ({ default: m.Cadastro })));
const NotFound = lazyPage(() => import("./pages/NotFound").then((m) => ({ default: m.NotFound })));

const Dashboard = lazyPage(() => import("./components/Dashboard").then((m) => ({ default: m.Dashboard })));
const Transactions = lazyPage(() => import("./components/Transactions").then((m) => ({ default: m.Transactions })));
const Monthly = lazyPage(() => import("./components/Monthly").then((m) => ({ default: m.Monthly })));
const Categories = lazyPage(() => import("./components/Categories").then((m) => ({ default: m.Categories })));
const Charts = lazyPage(() => import("./components/Charts").then((m) => ({ default: m.Charts })));
const Goals = lazyPage(() => import("./components/Goals").then((m) => ({ default: m.Goals })));
const Planning = lazyPage(() => import("./components/Planning").then((m) => ({ default: m.Planning })));
const Cards = lazyPage(() => import("./components/Cards").then((m) => ({ default: m.Cards })));
const Investments = lazyPage(() => import("./components/Investments").then((m) => ({ default: m.Investments })));
const Profile = lazyPage(() => import("./components/Profile").then((m) => ({ default: m.Profile })));
const QuickAdd = lazyPage(() => import("./pages/QuickAdd").then((m) => ({ default: m.QuickAdd })));
const Reports = lazyPage(() => import("./components/Reports").then((m) => ({ default: m.Reports })));

function RouteFallback() {
  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--background)",
        color: "var(--muted-foreground)",
        fontSize: "0.875rem",
      }}
    >
      Carregando...
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <AccentColorEffect />
      <ThemeEffect />
      <FinanceProvider>
        <ThemedToaster />
        <BrowserRouter>
          <RouteErrorBoundary>
          <Suspense fallback={<RouteFallback />}>
            <Routes>

              {/* =========================
                  ROTAS PÚBLICAS
              ========================= */}
              <Route path="/" element={<Login />} />
              <Route path="/cadastro" element={<Cadastro />} />

              {/* =========================
                  ROTAS PROTEGIDAS
              ========================= */}
              <Route element={<ProtectedRoute />}>
                {/* Lançamento rápido: tela própria, sem menu (fora do
                    MainLayout), aberta pelos atalhos do app instalado. */}
                <Route path="/lancar" element={<QuickAdd />} />
                <Route element={<MainLayout />}>
                  <Route path="/home" element={<Dashboard />} />
                  <Route path="/dashboard" element={<Dashboard />} />
                  <Route path="/transacoes" element={<Transactions />} />
                  <Route path="/mensal" element={<Monthly />} />
                  <Route path="/categorias" element={<Categories />} />
                  <Route path="/graficos" element={<Charts />} />
                  <Route path="/metas" element={<Goals />} />
                  <Route path="/planejamento" element={<Planning />} />
                  <Route path="/cartoes" element={<Cards />} />
                  <Route path="/investimentos" element={<Investments />} />
                  <Route path="/perfil" element={<Profile />} />
                  <Route path="/relatorios" element={<Reports />} />
                </Route>
              </Route>

              <Route path="*" element={<NotFound />} />

            </Routes>
          </Suspense>
          </RouteErrorBoundary>
        </BrowserRouter>
      </FinanceProvider>
    </AuthProvider>
  );
}
