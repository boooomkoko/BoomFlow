const DEFAULT_OTA_BASE_URL = "https://ota.flow.boooom.cn";
const FETCH_TIMEOUT_MS = 8_000;
const REVALIDATE_INTERVAL_MS = 5 * 60 * 1000;

const IDB_NAME = "boomflow_community_cache";
const IDB_STORE = "kv";
const IDB_RECORD_KEY = "wechat_group_qr_v1";

export const COMMUNITY_OTA_BASE_URL = (
  (import.meta.env.VITE_OTA_BASE_URL as string | undefined)?.trim() ||
  DEFAULT_OTA_BASE_URL
).replace(/\/+$/, "");

export interface WeChatGroupQrPayload {
  configured?: boolean;
  imageUrl?: string;
  imagePath?: string;
  contentType?: string;
  size?: number;
  sha256?: string;
  metaTag?: string;
  note?: string;
  uploadedAt?: string;
  expiresAt?: string;
  expired?: boolean;
  remainingSeconds?: number;
}

interface CachedWeChatGroupQr {
  sha256: string;
  metaTag: string;
  expiresAt: string;
  note: string;
  contentType: string;
  blob: Blob;
  updatedAt: number;
}

export type WeChatGroupQrState =
  | { status: "loading" }
  | {
      status: "ready";
      imageUrl: string;
      note: string;
      expiresAt: string;
    }
  | { status: "expired"; expiresAt: string }
  | { status: "unconfigured" }
  | { status: "error" };

let activeBlobEntry: { sha256: string; url: string } | null = null;
let lastValidatedAt = 0;

function getOrCreateBlobUrl(sha256: string, blob: Blob): string {
  if (activeBlobEntry && activeBlobEntry.sha256 === sha256) {
    return activeBlobEntry.url;
  }
  if (activeBlobEntry) {
    URL.revokeObjectURL(activeBlobEntry.url);
  }
  const url = URL.createObjectURL(blob);
  activeBlobEntry = { sha256, url };
  return url;
}

function revokeActiveBlobUrl(): void {
  if (activeBlobEntry) {
    URL.revokeObjectURL(activeBlobEntry.url);
    activeBlobEntry = null;
  }
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof window === "undefined" || typeof window.indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedQr(): Promise<CachedWeChatGroupQr | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(IDB_RECORD_KEY);
      req.onsuccess = () => {
        const val = req.result as Partial<CachedWeChatGroupQr> | undefined;
        if (val && typeof val.sha256 === "string" && val.sha256 && val.blob instanceof Blob && val.blob.size > 0) {
          resolve({
            sha256: val.sha256,
            metaTag: typeof val.metaTag === "string" ? val.metaTag : "",
            expiresAt: typeof val.expiresAt === "string" ? val.expiresAt : "",
            note: typeof val.note === "string" ? val.note : "",
            contentType: typeof val.contentType === "string" ? val.contentType : val.blob.type,
            blob: val.blob,
            updatedAt: typeof val.updatedAt === "number" ? val.updatedAt : 0
          });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function writeCachedQr(record: CachedWeChatGroupQr): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(record, IDB_RECORD_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function clearWeChatGroupQrCache(): Promise<void> {
  revokeActiveBlobUrl();
  lastValidatedAt = 0;
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(IDB_RECORD_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export function buildWeChatGroupQrMetaUrl(knownTag?: string): string {
  const base = `${COMMUNITY_OTA_BASE_URL}/api/public/community/wechat-group`;
  const tag = knownTag?.trim();
  if (!tag) return base;
  return `${base}?tag=${encodeURIComponent(tag)}`;
}

export function resolveWeChatGroupQrImageUrl(payload: WeChatGroupQrPayload): string {
  const imagePath = payload.imagePath?.trim();
  if (imagePath && imagePath.startsWith("/")) {
    return `${COMMUNITY_OTA_BASE_URL}${imagePath}`;
  }
  return payload.imageUrl?.trim() || "";
}

export function formatWeChatGroupExpiryDate(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isExpiredIso(iso?: string): boolean {
  if (!iso) return false;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && Date.now() >= parsed;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  externalSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export interface SyncWeChatGroupQrOptions {
  force?: boolean;
  signal?: AbortSignal;
  onState: (state: WeChatGroupQrState) => void;
}

/**
 * OTA-style sync for the 7-day WeChat group QR code:
 * 1. Displays valid locally cached image from IndexedDB immediately (0 bytes downloaded).
 * 2. Sends a lightweight version check (`?tag=<metaTag>`); server returns `204 No Content`
 *    when unchanged and still valid.
 * 3. Downloads the image binary ONLY when the server's `sha256` differs from local cache.
 */
export async function syncWeChatGroupQr({
  force = false,
  signal,
  onState
}: SyncWeChatGroupQrOptions): Promise<void> {
  const emit = (next: WeChatGroupQrState) => {
    if (!signal?.aborted) {
      onState(next);
    }
  };

  const cached = await readCachedQr();
  if (signal?.aborted) return;

  const hasValidCache = Boolean(cached && !isExpiredIso(cached.expiresAt));
  if (hasValidCache && cached) {
    emit({
      status: "ready",
      imageUrl: getOrCreateBlobUrl(cached.sha256, cached.blob),
      note: cached.note,
      expiresAt: cached.expiresAt
    });
    if (!force && Date.now() - lastValidatedAt < REVALIDATE_INTERVAL_MS) {
      return;
    }
  } else {
    emit({ status: "loading" });
  }

  try {
    const checkUrl = buildWeChatGroupQrMetaUrl(
      hasValidCache && cached?.metaTag ? cached.metaTag : undefined
    );
    const metaRes = await fetchWithTimeout(
      checkUrl,
      {
        cache: "no-store",
        headers: { Accept: "application/json" }
      },
      signal
    );
    if (signal?.aborted) return;

    // 204 No Content: cached image and metadata are still current -> zero image bandwidth!
    if (metaRes.status === 204 && hasValidCache && cached) {
      lastValidatedAt = Date.now();
      return;
    }

    if (!metaRes.ok) {
      if (!hasValidCache) emit({ status: "error" });
      return;
    }

    const payload = (await metaRes.json()) as WeChatGroupQrPayload;
    if (signal?.aborted) return;

    if (!payload?.configured) {
      await clearWeChatGroupQrCache();
      lastValidatedAt = Date.now();
      emit({ status: "unconfigured" });
      return;
    }

    const expiresAt = payload.expiresAt?.trim() || "";
    const isExpired = Boolean(payload.expired) || isExpiredIso(expiresAt);
    if (isExpired) {
      await clearWeChatGroupQrCache();
      lastValidatedAt = Date.now();
      emit({ status: "expired", expiresAt });
      return;
    }

    const sha256 = payload.sha256?.trim() || "";
    const metaTag = payload.metaTag?.trim() || "";
    const note = payload.note?.trim() || "";

    // Same image SHA-256 (only note or expiry metadata changed): reuse cached blob without re-downloading!
    if (cached && sha256 && cached.sha256 === sha256) {
      const updatedRecord: CachedWeChatGroupQr = {
        ...cached,
        metaTag,
        expiresAt,
        note,
        updatedAt: Date.now()
      };
      await writeCachedQr(updatedRecord);
      lastValidatedAt = Date.now();
      emit({
        status: "ready",
        imageUrl: getOrCreateBlobUrl(updatedRecord.sha256, updatedRecord.blob),
        note,
        expiresAt
      });
      return;
    }

    // New image version (or no local cache yet): download image binary once and cache locally.
    const remoteImageUrl = resolveWeChatGroupQrImageUrl(payload);
    if (!remoteImageUrl) {
      emit({ status: "unconfigured" });
      return;
    }

    const imgRes = await fetchWithTimeout(remoteImageUrl, { cache: "default" }, signal);
    if (signal?.aborted) return;
    if (!imgRes.ok) {
      if (!hasValidCache) emit({ status: "error" });
      return;
    }

    const blob = await imgRes.blob();
    if (signal?.aborted) return;
    if (blob.size <= 0) {
      if (!hasValidCache) emit({ status: "error" });
      return;
    }

    const effectiveSha = sha256 || remoteImageUrl;
    const nextRecord: CachedWeChatGroupQr = {
      sha256: effectiveSha,
      metaTag,
      expiresAt,
      note,
      contentType: payload.contentType?.trim() || blob.type || "image/png",
      blob,
      updatedAt: Date.now()
    };
    await writeCachedQr(nextRecord);
    lastValidatedAt = Date.now();
    emit({
      status: "ready",
      imageUrl: getOrCreateBlobUrl(effectiveSha, blob),
      note,
      expiresAt
    });
  } catch {
    if (!hasValidCache) {
      emit({ status: "error" });
    }
  }
}
