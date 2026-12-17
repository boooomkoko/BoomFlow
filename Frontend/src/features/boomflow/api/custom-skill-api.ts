import { bindApiMethod } from "@/features/boomflow/api/transport";
import type {
  CustomSkillCloseFormPayload,
  CustomSkillDispatchPayload,
  CustomSkillEntry,
  CustomSkillImportPayload,
  CustomSkillLaunchPayload,
  CustomSkillSourceView,
  CustomSkillUpdateMetaPayload,
  SkillHostResponse,
  VirtualFormSchema
} from "@/features/boomflow/types";

export const customSkillApi = {
  customSkillList: bindApiMethod<[], CustomSkillEntry[]>("customSkillList", {
    command: "custom_skill_list",
    useFallback: true,
    fallbackValue: []
  }),
  customSkillImport: bindApiMethod<[CustomSkillImportPayload], CustomSkillEntry>(
    "customSkillImport",
    { command: "custom_skill_import", argKey: "payload" }
  ),
  customSkillImportDemo: bindApiMethod<[], CustomSkillEntry>("customSkillImportDemo", {
    command: "custom_skill_import_demo"
  }),
  customSkillDelete: bindApiMethod<[{ skillId: string }], void>("customSkillDelete", {
    command: "custom_skill_delete",
    argKey: "payload"
  }),
  customSkillUpdateMeta: bindApiMethod<[CustomSkillUpdateMetaPayload], CustomSkillEntry>(
    "customSkillUpdateMeta",
    { command: "custom_skill_update_meta", argKey: "payload" }
  ),
  customSkillReadSource: bindApiMethod<[{ skillId: string }], CustomSkillSourceView>(
    "customSkillReadSource",
    { command: "custom_skill_read_source", argKey: "payload" }
  ),
  customSkillPreviewStaticForm: bindApiMethod<[{ skillId: string }], VirtualFormSchema | null>(
    "customSkillPreviewStaticForm",
    {
      command: "custom_skill_preview_static_form",
      argKey: "payload",
      useFallback: true,
      fallbackValue: null
    }
  ),
  customSkillLaunch: bindApiMethod<[CustomSkillLaunchPayload], SkillHostResponse>(
    "customSkillLaunch",
    { command: "custom_skill_launch", argKey: "payload" }
  ),
  customSkillDispatchEvent: bindApiMethod<[CustomSkillDispatchPayload], SkillHostResponse>(
    "customSkillDispatchEvent",
    { command: "custom_skill_dispatch_event", argKey: "payload" }
  ),
  customSkillCloseForm: bindApiMethod<[CustomSkillCloseFormPayload], SkillHostResponse>(
    "customSkillCloseForm",
    { command: "custom_skill_close_form", argKey: "payload" }
  ),
  customSkillCleanupSession: bindApiMethod<[{ skillId?: string }?], void>(
    "customSkillCleanupSession",
    { command: "custom_skill_cleanup_session", argKey: "payload" }
  )
};
