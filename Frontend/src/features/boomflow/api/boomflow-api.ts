import { allegroApi } from "@/features/boomflow/api/allegro-api";
import { autoRefdesApi } from "@/features/boomflow/api/auto-refdes-api";
import { captureApi } from "@/features/boomflow/api/capture-api";
import { coreApi } from "@/features/boomflow/api/core-api";
import { customSkillApi } from "@/features/boomflow/api/custom-skill-api";
import { dcIrApi } from "@/features/boomflow/api/dc-ir-api";
import { designQaApi } from "@/features/boomflow/api/design-qa-api";
import { extensionRuntimeApi } from "@/features/boomflow/api/extension-runtime-api";
import { footprintHubApi } from "@/features/boomflow/api/footprint-hub-api";
import { ibomApi } from "@/features/boomflow/api/ibom-api";
import { layerViewApi } from "@/features/boomflow/api/layer-view-api";
import { lcscApi } from "@/features/boomflow/api/lcsc-api";
import { routeCopyApi } from "@/features/boomflow/api/route-copy-api";
import { schDiffApi } from "@/features/boomflow/api/sch-diff-api";
import { silkApi } from "@/features/boomflow/api/silk-api";
import { stackupApi } from "@/features/boomflow/api/stackup-api";

export {
  isApiUnavailableError,
  isNativeBridgeAvailable
} from "@/features/boomflow/api/transport";
export {
  allegroApi,
  autoRefdesApi,
  captureApi,
  coreApi,
  customSkillApi,
  dcIrApi,
  designQaApi,
  extensionRuntimeApi,
  footprintHubApi,
  ibomApi,
  layerViewApi,
  lcscApi,
  routeCopyApi,
  schDiffApi,
  silkApi,
  stackupApi
};

export type * from "@/features/boomflow/api/extension-runtime-api";

export const boomflowApi = {
  ...coreApi,
  ...captureApi,
  ...silkApi,
  ...allegroApi,
  ...autoRefdesApi,
  ...lcscApi,
  ...customSkillApi,
  ...dcIrApi,
  ...designQaApi,
  ...extensionRuntimeApi,
  ...footprintHubApi,
  ...ibomApi,
  ...layerViewApi,
  ...routeCopyApi,
  ...schDiffApi,
  ...stackupApi
};

export type BoomFlowApi = typeof boomflowApi;
