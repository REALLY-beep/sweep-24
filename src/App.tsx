import { useEffect } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { LandingPage } from "./pages/LandingPage";
import { ConsoleLayout } from "./pages/console/ConsoleLayout";
import { FeedView } from "./pages/console/FeedView";
import { WatchlistsView } from "./pages/console/WatchlistsView";
import { CoverageView } from "./pages/console/CoverageView";
import { SettingsView } from "./pages/console/SettingsView";
import { ManualView } from "./pages/console/ManualView";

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
      <ScrollManager />
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/console" element={<ConsoleLayout />}>
          <Route index element={<FeedView />} />
          <Route path="watchlists" element={<WatchlistsView />} />
          <Route path="coverage" element={<CoverageView />} />
          <Route path="settings" element={<SettingsView />} />
          <Route path="manual" element={<ManualView />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
