import React from "react";
import ReactDOM from "react-dom/client";

// Bundled HUD fonts (offline, served from 'self' so they satisfy the app CSP).
// Orbitron = display (--disp), Share Tech Mono = mono (--mono), Inter = body (--body).
import "@fontsource/orbitron/400.css";
import "@fontsource/orbitron/500.css";
import "@fontsource/orbitron/600.css";
import "@fontsource/orbitron/700.css";
import "@fontsource/orbitron/800.css";
import "@fontsource/orbitron/900.css";
import "@fontsource/inter/300.css";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/share-tech-mono/400.css";

import App from "./App";
import Overlay from "./Overlay";
import BrowserPanel from "./components/BrowserPanel";
import ControlOverlay from "./components/ControlOverlay";
import ErrorBoundary from "./components/ErrorBoundary";
import { isMobileViewport } from "./utils/isMobileViewport";
import { initCore } from "./brain/core";
import "./index.css";
import "./hud/chat.css";
import "./ui.css";
import "./jarvis-interface.css";
import "./launch.css";
import { usesLocalAssistant } from "./utils/assistantRuntime";

// Both windows load the same page. Detect which one we are by reading the
// Tauri-injected window label. Falls back to "main" in browser dev mode.
// In a plain browser you can force the floating overlay with ?overlay (handy for
// previewing/iterating on the pod without the Tauri runtime).
const params = new URLSearchParams(window.location.search);
const forceOverlay = params.has("overlay");
const forceBrowserPanel = params.has("browser-panel");
const forceControlOverlay = params.has("control-overlay");

// ANDROID FORK: a phone has ONE screen. The desktop-only pill / browser-panel /
// control-overlay windows don't exist on mobile, but Tauri-mobile's single WebView
// can report one of their labels (not "main"), which would route us to the wrong
// component. So on a touch / narrow viewport we always render the main HUD.
const windowLabel = isMobileViewport()
  ? "main"
  : forceControlOverlay
    ? "control-overlay"
    : forceBrowserPanel
      ? "browser-panel"
      : forceOverlay
        ? "overlay"
        : (window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main");

if (windowLabel === "main" && usesLocalAssistant()) {
  document.documentElement.classList.add("jarvis-local-ui");
}

const root =
  windowLabel === "overlay" ? (
    <Overlay />
  ) : windowLabel === "browser-panel" ? (
    <BrowserPanel />
  ) : windowLabel === "control-overlay" ? (
    <ControlOverlay />
  ) : (
    <App />
  );

const launch = document.getElementById("terox-launch");
const showLaunch =
  launch && windowLabel === "main" && isMobileViewport() &&
  !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const launchStarted = performance.now();
if (showLaunch) launch.hidden = false;

// The entry module owns the one-time launch animation and isn't a refresh boundary.
// eslint-disable-next-line react-refresh/only-export-components
function MainWindow() {
  React.useEffect(() => {
    if (!showLaunch) return;
    const fade = window.setTimeout(() => {
      launch.classList.add("terox-launch-finished");
    }, Math.max(0, 920 - (performance.now() - launchStarted)));
    return () => window.clearTimeout(fade);
  }, []);
  return <ErrorBoundary>{root}</ErrorBoundary>;
}

// The brain's decisions run in the Rust core (WebAssembly, src/brain/core.ts), which
// has to be loaded before anything renders and calls into it. Should it ever fail, the
// app still renders and each brain call reports the failure.
initCore()
  .catch((err) => console.error("[jarvis-core] failed to load", err))
  .finally(() => {
    ReactDOM.createRoot(document.getElementById("root")).render(
      <React.StrictMode>
        <MainWindow />
      </React.StrictMode>,
    );
  });
