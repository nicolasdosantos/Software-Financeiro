import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../app/context/AuthContext";

export function ProtectedRoute() {
  const { session, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div style={{ color: "var(--foreground)", padding: 20 }}>
        Carregando...
      </div>
    );
  }

  if (!session) {
    // Guarda pra onde a pessoa ia (ex: o atalho "Nova despesa" abre
    // /lancar?tipo=despesa): depois do login ela volta pra lá, não pro Dashboard.
    return <Navigate to="/" replace state={{ from: location.pathname + location.search }} />;
  }

  return <Outlet />;
}
