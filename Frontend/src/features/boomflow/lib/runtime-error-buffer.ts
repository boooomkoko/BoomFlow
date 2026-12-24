const MAX_CAPTURED_ERRORS = 50;
const capturedErrors: string[] = [];
let installed = false;

function formatReason(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.stack || `${reason.name}: ${reason.message}`;
  }
  if (typeof reason === "string") {
    return reason;
  }
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

function recordError(kind: string, detail: string) {
  const ts = new Date().toISOString();
  capturedErrors.push(`[${ts}] [${kind}] ${detail}`);
  if (capturedErrors.length > MAX_CAPTURED_ERRORS) {
    capturedErrors.splice(0, capturedErrors.length - MAX_CAPTURED_ERRORS);
  }
}

export function installGlobalRuntimeErrorCapture() {
  if (installed || typeof window === "undefined") {
    return;
  }
  installed = true;
  window.addEventListener("error", (event) => {
    const loc = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : "";
    const msg = event.error ? formatReason(event.error) : String(event.message || "Unknown error");
    recordError("window.error", `${msg}${loc}`);
  });
  window.addEventListener("unhandledrejection", (event) => {
    recordError("unhandledrejection", formatReason(event.reason));
  });
}

export function getCapturedRuntimeErrors(): string[] {
  return [...capturedErrors];
}
