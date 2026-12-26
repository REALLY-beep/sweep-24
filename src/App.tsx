import { lazy, Suspense, useEffect } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { isTelegramMiniApp } from "./lib/telegram";
import { ConsoleLayout } from "./pages/console/ConsoleLayout";
import { FeedView } from "./pages/console/FeedView";
import { WatchlistsView } from "./pages/console/WatchlistsView";
import { CoverageView } from "./pages/console/CoverageView";
import { SettingsView } from "./pages/console/SettingsView";
import { ManualView } from "./pages/console/ManualView";
import { AdminPage } from "./pages/AdminPage";

const LandingPage = lazy(async () => ({ default: (await import("./pages/LandingPage")).LandingPage }));

function ScrollManager() {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    if (hash) {
      const el = document.getElementById(hash.slice(1));
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
  }, [pathname, hash]);
  return null;
}

export default function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<div className="statebox" role="status">Загрузка SWEEP…</div>}>
        <ScrollManager />
        <Routes>
          <Route path="/" element={isTelegramMiniApp() ? <Navigate to="/console" replace /> : <LandingPage />} />
          <Route path="/console" element={<ConsoleLayout />}>
            <Route index element={<FeedView />} />
            <Route path="watchlists" element={<WatchlistsView />} />
            <Route path="coverage" element={<CoverageView />} />
            <Route path="settings" element={<SettingsView />} />
            <Route path="manual" element={<ManualView />} />
          </Route>
          <Route path="/admin" element={<AdminPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
