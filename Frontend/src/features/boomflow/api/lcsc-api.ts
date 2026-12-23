import { EMPTY_CADENCE_ENV } from "@/features/boomflow/api/core-api";
import { bindApiMethod, bindSubscriptionMethod } from "@/features/boomflow/api/transport";
import type {
  AiRecognitionImage,
  AiRecognitionResult,
  CreateFootprintPayload,
  CreateFootprintResult,
  CreateSymbolPayload,
  CreateSymbolResult,
  ExternalComponentSearchPayload,
  LcscBatchFetchResult,
  LcscCadenceEnv,
  LcscComponentIr,
  LcscGeneratePayload,
  LcscGenerateResult,
  LcscModel3dMesh,
  LcscPlaceInCaptureResult,
  MergedExternalSearchResponse
} from "@/features/boomflow/types";

export const lcscApi = {
  createFootprint: bindApiMethod<[CreateFootprintPayload], CreateFootprintResult>(
    "createFootprint",
    { command: "create_footprint", argKey: "payload" }
  ),
  createSymbol: bindApiMethod<[CreateSymbolPayload], CreateSymbolResult>("createSymbol", {
    command: "create_symbol",
    argKey: "payload"
  }),
  searchExternal: bindApiMethod<[ExternalComponentSearchPayload], MergedExternalSearchResponse>(
    "searchExternal",
    { command: "search_external", argKey: "payload" }
  ),
  aiRecognize: bindApiMethod<
    [{ images?: AiRecognitionImage[]; imageBase64?: string; mimeType?: string }],
    AiRecognitionResult
  >("aiRecognize", { command: "ai_recognize", argKey: "payload" }),
  lcscFetchComponent: bindApiMethod<
    [{ lcscCode: string; forceRefresh?: boolean }],
    LcscComponentIr
  >("lcscFetchComponent", { command: "lcsc_fetch_component", argKey: "payload" }),
  lcscBatchFetch: bindApiMethod<
    [{ lcscCodes: string[]; forceRefresh?: boolean }],
    LcscBatchFetchResult
  >("lcscBatchFetch", { command: "lcsc_batch_fetch", argKey: "payload" }),
  lcscFetch3dMesh: bindApiMethod<[{ lcscCode: string; modelUuid: string }], LcscModel3dMesh>(
    "lcscFetch3dMesh",
    { command: "lcsc_fetch_3d_mesh", argKey: "payload" }
  ),
  lcscGenerateCadenceLib: bindApiMethod<[LcscGeneratePayload], LcscGenerateResult>(
    "lcscGenerateCadenceLib",
    { command: "lcsc_generate_cadence_lib", argKey: "payload" }
  ),
  lcscOpenDatasheet: bindApiMethod<
    [
      {
        lcscCode: string;
        symbolName?: string;
        datasheetUrl: string;
        targetDir: string;
      }
    ],
    { lcscCode: string; localPath: string }
  >("lcscOpenDatasheet", { command: "lcsc_open_datasheet", argKey: "payload" }),
  lcscPlaceInCapture: bindApiMethod<
    [{ olbPath: string; symbolName: string; lcscCode?: string }],
    LcscPlaceInCaptureResult
  >("lcscPlaceInCapture", { command: "lcsc_place_in_capture", argKey: "payload" }),
  lcscGetCadenceEnv: bindApiMethod<[], LcscCadenceEnv>("lcscGetCadenceEnv", {
    command: "lcsc_get_cadence_env",
    useFallback: true,
    fallbackValue: EMPTY_CADENCE_ENV
  }),
  onLcscProgress: bindSubscriptionMethod<unknown>("onLcscProgress", "lcsc-job-progress")
};
