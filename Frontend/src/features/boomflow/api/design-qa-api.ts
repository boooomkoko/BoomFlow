import { save } from "@tauri-apps/plugin-dialog";

import { bindApiMethod, bindSubscriptionMethod } from "@/features/boomflow/api/transport";
import type {
  DesignQaClearOverlayPayload,
  DesignQaClearOverlayResult,
  DesignQaContext,
  DesignQaExportReportPayload,
  DesignQaExportReportResult,
  DesignQaFixDanglingPayload,
  DesignQaFixDanglingResult,
  DesignQaFocusPayload,
  DesignQaFocusResult,
  DesignQaProgressEvent,
  DesignQaRefDesLinksPayload,
  DesignQaRefDesLinksResult,
  DesignQaReport,
  DesignQaRestoreViewResult,
  DesignQaRunPayload,
  DesignQaWaiversPayload,
  DesignQaWaiversSnapshot
} from "@/features/boomflow/generated";

export const designQaApi = {
  designQaGetContext: bindApiMethod<[], DesignQaContext>("designQaGetContext", {
    command: "design_qa_get_context"
  }),
  designQaRun: bindApiMethod<[DesignQaRunPayload], DesignQaReport>("designQaRun", {
    command: "design_qa_run",
    argKey: "payload"
  }),
  designQaCancel: bindApiMethod<[], boolean>("designQaCancel", {
    command: "design_qa_cancel"
  }),
  designQaFocusItem: bindApiMethod<[DesignQaFocusPayload], DesignQaFocusResult>(
    "designQaFocusItem",
    {
      command: "design_qa_focus_item",
      argKey: "payload"
    }
  ),
  designQaRestoreView: bindApiMethod<[], DesignQaRestoreViewResult>("designQaRestoreView", {
    command: "design_qa_restore_view"
  }),
  designQaToggleRefDesLinks: bindApiMethod<[DesignQaRefDesLinksPayload], DesignQaRefDesLinksResult>(
    "designQaToggleRefDesLinks",
    {
      command: "design_qa_toggle_refdes_links",
      argKey: "payload"
    }
  ),
  designQaClearOverlay: bindApiMethod<[DesignQaClearOverlayPayload], DesignQaClearOverlayResult>(
    "designQaClearOverlay",
    {
      command: "design_qa_clear_overlay",
      argKey: "payload"
    }
  ),
  designQaFixDangling: bindApiMethod<[DesignQaFixDanglingPayload], DesignQaFixDanglingResult>(
    "designQaFixDangling",
    {
      command: "design_qa_fix_dangling",
      argKey: "payload"
    }
  ),
  designQaLoadWaivers: bindApiMethod<[string], DesignQaWaiversSnapshot>("designQaLoadWaivers", {
    command: "design_qa_load_waivers",
    argKey: "designName"
  }),
  designQaSaveWaivers: bindApiMethod<[DesignQaWaiversPayload], DesignQaWaiversSnapshot>(
    "designQaSaveWaivers",
    {
      command: "design_qa_save_waivers",
      argKey: "payload"
    }
  ),
  designQaExportReport: bindApiMethod<[DesignQaExportReportPayload], DesignQaExportReportResult>(
    "designQaExportReport",
    {
      command: "design_qa_export_report",
      argKey: "payload"
    }
  ),
  onDesignQaProgress: bindSubscriptionMethod<DesignQaProgressEvent>(
    "onDesignQaProgress",
    "design-qa-progress"
  ),
  pickDesignQaReportPath: async (
    defaultFileName: string,
    format: "html" | "markdown",
    filterLabel?: string
  ): Promise<string | null> => {
    const selected = await save({
      defaultPath: defaultFileName,
      filters:
        format === "html"
          ? [{ name: filterLabel || "HTML Report", extensions: ["html", "htm"] }]
          : [{ name: filterLabel || "Markdown Report", extensions: ["md"] }]
    });
    return typeof selected === "string" ? selected : null;
  }
};
