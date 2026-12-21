import { bindApiMethod } from "@/features/boomflow/api/transport";
import type {
  SchDesignDocument,
  SchDiffComparePayload,
  SchDiffLoadPayload,
  SchDiffResult,
  SchDiffScanDirsPayload,
  SchDiffScanDirsResult
} from "@/features/boomflow/generated";

export const schDiffApi = {
  schDiffScanDirs: bindApiMethod<[SchDiffScanDirsPayload], SchDiffScanDirsResult>(
    "schDiffScanDirs",
    {
      command: "sch_diff_scan_dirs",
      argKey: "payload",
      useFallback: true,
      fallbackValue: { items: [] }
    }
  ),
  schDiffLoadDesign: bindApiMethod<[SchDiffLoadPayload], SchDesignDocument>("schDiffLoadDesign", {
    command: "sch_diff_load_design",
    argKey: "payload"
  }),
  schDiffCompare: bindApiMethod<[SchDiffComparePayload], SchDiffResult>("schDiffCompare", {
    command: "sch_diff_compare",
    argKey: "payload"
  }),
  schDiffClearCache: bindApiMethod<[], number>("schDiffClearCache", {
    command: "sch_diff_clear_cache",
    useFallback: true,
    fallbackValue: 0
  })
};
