import React from "react";
import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router-dom";

import "@/i18n";
import { StyleProvider } from "@/components/style-provider";
import { ThemeProvider } from "@/components/theme-provider";
import { GlobalTooltipBridge } from "@/components/ui/global-tooltip-bridge";
import { Toaster } from "@/components/ui/sonner";
import { CaptureHoverCardWindow } from "@/features/boomflow/components/capture-hover-card-window";
import { installGlobalRuntimeErrorCapture } from "@/features/boomflow/lib/runtime-error-buffer";
import App from "./App";
import "./index.css";

installGlobalRuntimeErrorCapture();
document.addEventListener("contextmenu", (e) => e.preventDefault());

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element #root not found.");
}

const isHoverCardWindow =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("window") === "capture-hover-card";

createRoot(rootElement).render(
  <React.StrictMode>
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
      storageKey="theme"
    >
      <StyleProvider>
        {isHoverCardWindow ? (
          <CaptureHoverCardWindow />
        ) : (
          <>
            <HashRouter>
              <App />
            </HashRouter>
            <Toaster
              position="top-center"
              closeButton
              offset={{ top: 68 }}
              mobileOffset={{ top: 68, left: 16, right: 16 }}
            />
          </>
        )}
        <GlobalTooltipBridge />
      </StyleProvider>
    </ThemeProvider>
  </React.StrictMode>
);
