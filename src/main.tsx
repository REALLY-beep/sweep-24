import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/archivo";
import "@fontsource-variable/doto/full.css";
import "@fontsource-variable/golos-text";
import "@fontsource-variable/jetbrains-mono";
import "./styles/index.css";
import { initTheme } from "./lib/theme";
import App from "./App";
import { initTelegram } from "./lib/telegram";

initTheme();

void initTelegram().then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
});
