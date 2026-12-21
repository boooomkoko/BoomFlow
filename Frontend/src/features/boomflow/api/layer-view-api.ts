import { bindApiMethod, bindSubscriptionMethod } from "@/features/boomflow/api/transport";
import type {
  LayerViewActionPayload,
  LayerViewApplyFilmPayload,
  LayerViewApplySnapshotPayload,
  LayerViewContext,
  LayerViewHotkeyAppliedEvent,
  LayerViewHotkeyConfigPayload,
  LayerViewHotkeyStatus,
  LayerViewQuickArtworkResult,
  LayerViewSnapshotData,
  LayerViewToggleLayersPayload
} from "@/features/boomflow/generated";

export const layerViewApi = {
  layerViewGetContext: bindApiMethod<[], LayerViewContext>("layerViewGetContext", {
    command: "layer_view_get_context"
  }),
  layerViewToggleLayers: bindApiMethod<[LayerViewToggleLayersPayload], LayerViewContext>(
    "layerViewToggleLayers",
    {
      command: "layer_view_toggle_layers",
      argKey: "payload"
    }
  ),
  layerViewApplyFilm: bindApiMethod<[LayerViewApplyFilmPayload], LayerViewContext>(
    "layerViewApplyFilm",
    {
      command: "layer_view_apply_film",
      argKey: "payload"
    }
  ),
  layerViewExecuteAction: bindApiMethod<[LayerViewActionPayload], LayerViewContext>(
    "layerViewExecuteAction",
    {
      command: "layer_view_execute_action",
      argKey: "payload"
    }
  ),
  layerViewCaptureSnapshot: bindApiMethod<[], LayerViewSnapshotData>("layerViewCaptureSnapshot", {
    command: "layer_view_capture_snapshot"
  }),
  layerViewApplySnapshot: bindApiMethod<[LayerViewApplySnapshotPayload], LayerViewContext>(
    "layerViewApplySnapshot",
    {
      command: "layer_view_apply_snapshot",
      argKey: "payload"
    }
  ),
  layerViewQuickSetupArtwork: bindApiMethod<[], LayerViewQuickArtworkResult>(
    "layerViewQuickSetupArtwork",
    {
      command: "layer_view_quick_setup_artwork"
    }
  ),
  layerViewSyncHotkeys: bindApiMethod<[LayerViewHotkeyConfigPayload], LayerViewHotkeyStatus>(
    "layerViewSyncHotkeys",
    {
      command: "layer_view_sync_hotkeys",
      argKey: "payload"
    }
  ),
  onLayerViewApplied: bindSubscriptionMethod<LayerViewHotkeyAppliedEvent>(
    "onLayerViewApplied",
    "allegro-layer:applied"
  ),
  onLayerViewHotkeyStatus: bindSubscriptionMethod<LayerViewHotkeyStatus>(
    "onLayerViewHotkeyStatus",
    "allegro-layer:status"
  )
};
