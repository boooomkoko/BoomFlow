// Off-main-thread RS-274X / Excellon parser worker.
// Keeps 30+ large artwork files from freezing the WebUI during import.
import { parseGerber } from "./gerber-parser.js";
import { parseExcellon, isExcellon } from "./excellon-parser.js";

self.onmessage = (e) => {
  const { id, name, text } = e.data;
  try {
    const doc = isExcellon(text, name) ? parseExcellon(text, name) : parseGerber(text, name);
    self.postMessage({ id, name, ok: true, doc });
  } catch (err) {
    self.postMessage({ id, name, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
