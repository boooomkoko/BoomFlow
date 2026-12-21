(() => {
  "use strict";

  const STORAGE_TOKEN_KEY = "ota_tok";
  const SESSION_TOKEN_KEY = "ota_tok_session";
  const THEME_KEY = "boomflow_ota_theme";
  const GH_PROXY_KEY = "boomflow_ota_gh_proxy";

  const VIEW_META = {
    releases: {
      title: "版本管理",
      desc: "管理线上更新通道、产物下载链接、签名与更新日志",
    },
    github: {
      title: "GitHub 同步",
      desc: "快捷读取 GitHub Releases 并由服务端一键拉取发布",
    },
    publish: {
      title: "上传发布",
      desc: "拖拽签名安装包或资源包，分片 SHA-256 校验后原子发布",
    },
    inspector: {
      title: "接口调试",
      desc: "模拟客户端检测 OTA 接口并查看响应状态与 CDN 缓存头",
    },
    telemetry: {
      title: "遥测统计",
      desc: "查看客户端版本分布、Cadence 环境与近期启动记录",
    },
    community: {
      title: "微信群码",
      desc: "上传并维护 7 天有效期的微信用户交流群二维码，桌面端与官网实时同步",
    },
  };

  const state = {
    token: "",
    authenticated: false,
    activeView: "releases",
    health: { ok: null, latencyMs: null },
    info: null,
    releases: [],
    totalArtifactBytes: 0,
    localArtifactBytes: 0,
    cdnArtifactBytes: 0,
    cdnReleaseCount: 0,
    cdnDomains: [],
    cdnCheck: {
      loading: false,
      checkedAt: null,
      total: 0,
      healthy: 0,
      byKey: {},
    },
    telemetry: null,
    lastSyncedAt: null,
    refreshing: false,
    releaseSearch: "",
    releaseKind: "all",
    telemetrySearch: "",
    telemetryBuildMode: "all",
    telemetryShowAllBuckets: false,
    preset: "desktop",
    notesMode: "edit",
    queue: [],
    uploading: false,
    uploadAbort: null,
    logs: [],
    logFilter: "all",
    errorLogCount: 0,
    modalCloseCallback: null,
    probeInitialized: false,
    ghInitialized: false,
    ghLoading: false,
    ghLoadedOnce: false,
    ghRepo: "boooomkoko/BoomFlow",
    ghSource: "",
    ghWarning: "",
    ghError: "",
    ghReleases: [],
    ghJob: null,
    ghPollTimer: null,
    ghLastFinishedJobId: "",
    communityQr: null,
    communityPendingFile: null,
    communityPendingPreviewUrl: "",
    communityPendingDims: "",
    communityValidMode: "7",
    communityUploading: false,
    communitySavingMeta: false,
    communityNoteDirty: false,
  };

  const $ = (id) => document.getElementById(id);

  /* ── Theme ── */
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    const preferDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const isDark = saved ? saved === "dark" : preferDark;
    document.documentElement.classList.toggle("dark", isDark);
  }

  function toggleTheme() {
    const nextDark = !document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", nextDark);
    localStorage.setItem(THEME_KEY, nextDark ? "dark" : "light");
  }

  let activeSelectMenu = null;

  function closeActiveSelect(restoreFocus = false) {
    if (!activeSelectMenu) return;
    const { menu, trigger, cleanup } = activeSelectMenu;
    activeSelectMenu = null;
    cleanup();
    menu.remove();
    trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus();
  }

  function mountCustomSelect(mountEl, { triggerId = "", hiddenInput = null, options = [], value = "", onChange = null }) {
    let currentValue = value || (options[0]?.value ?? "");
    const findOpt = (val) => options.find((opt) => opt.value === val) || options[0];

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "cselect-trigger";
    if (triggerId) trigger.id = triggerId;
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");

    const valueSpan = document.createElement("span");
    valueSpan.className = "cselect-value";
    const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chevron.setAttribute("class", "cselect-chevron");
    chevron.innerHTML = '<use href="#ic-chevron-down"/>';
    trigger.append(valueSpan, chevron);

    const renderTrigger = () => {
      const opt = findOpt(currentValue);
      if (!opt) return;
      valueSpan.innerHTML =
        `<span class="mono">${esc(opt.label)}</span>` +
        (opt.hint ? `<span class="cselect-value-hint">${esc(opt.hint)}</span>` : "");
      if (hiddenInput) hiddenInput.value = opt.value;
    };

    const setValue = (nextVal, emit = true) => {
      const opt = findOpt(nextVal);
      if (!opt) return;
      const changed = opt.value !== currentValue;
      currentValue = opt.value;
      renderTrigger();
      if (emit && changed && typeof onChange === "function") {
        onChange(currentValue);
      }
    };

    const openMenu = () => {
      if (activeSelectMenu && activeSelectMenu.trigger === trigger) {
        closeActiveSelect(false);
        return;
      }
      closeActiveSelect(false);

      const menu = document.createElement("div");
      menu.className = "cselect-menu";
      menu.setAttribute("role", "listbox");

      let focusIdx = Math.max(0, options.findIndex((opt) => opt.value === currentValue));
      const optionButtons = options.map((opt, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cselect-option" + (idx === focusIdx ? " focused" : "");
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", opt.value === currentValue ? "true" : "false");
        btn.innerHTML =
          `<span class="cselect-option-main">` +
          `<span class="mono">${esc(opt.label)}</span>` +
          (opt.hint ? `<span class="cselect-option-hint">${esc(opt.hint)}</span>` : "") +
          `</span>` +
          `<svg class="cselect-check"><use href="#ic-check"/></svg>`;
        btn.addEventListener("mouseenter", () => {
          focusIdx = idx;
          syncFocus();
        });
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          setValue(opt.value, true);
          closeActiveSelect(true);
        });
        menu.appendChild(btn);
        return btn;
      });

      const syncFocus = () => {
        optionButtons.forEach((b, i) => b.classList.toggle("focused", i === focusIdx));
      };

      const positionMenu = () => {
        const rect = trigger.getBoundingClientRect();
        const width = Math.max(rect.width, 180);
        menu.style.minWidth = `${Math.round(width)}px`;
        menu.style.left = `${Math.round(Math.min(rect.left, window.innerWidth - width - 8))}px`;
        const menuHeight = menu.offsetHeight || options.length * 36 + 10;
        const spaceBelow = window.innerHeight - rect.bottom - 8;
        if (spaceBelow < menuHeight && rect.top > menuHeight + 8) {
          menu.style.top = `${Math.round(rect.top - menuHeight - 6)}px`;
        } else {
          menu.style.top = `${Math.round(rect.bottom + 6)}px`;
        }
      };

      const onOutside = (e) => {
        if (!menu.contains(e.target) && !trigger.contains(e.target)) {
          closeActiveSelect(false);
        }
      };
      const onKeyDown = (e) => {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          focusIdx = (focusIdx + 1) % optionButtons.length;
          syncFocus();
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          focusIdx = (focusIdx - 1 + optionButtons.length) % optionButtons.length;
          syncFocus();
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setValue(options[focusIdx].value, true);
          closeActiveSelect(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeActiveSelect(true);
        } else if (e.key === "Tab") {
          closeActiveSelect(false);
        }
      };
      const onViewportChange = () => closeActiveSelect(false);

      document.body.appendChild(menu);
      positionMenu();
      trigger.setAttribute("aria-expanded", "true");
      window.addEventListener("pointerdown", onOutside, true);
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("resize", onViewportChange);
      window.addEventListener("scroll", onViewportChange, true);

      activeSelectMenu = {
        menu,
        trigger,
        cleanup: () => {
          window.removeEventListener("pointerdown", onOutside, true);
          window.removeEventListener("keydown", onKeyDown, true);
          window.removeEventListener("resize", onViewportChange);
          window.removeEventListener("scroll", onViewportChange, true);
        },
      };
    };

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      openMenu();
    });
    trigger.addEventListener("keydown", (e) => {
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && trigger.getAttribute("aria-expanded") !== "true") {
        e.preventDefault();
        openMenu();
      }
    });

    renderTrigger();
    mountEl.innerHTML = "";
    mountEl.appendChild(trigger);
    return { getValue: () => currentValue, setValue };
  }

  /* ── Helpers ── */
  function esc(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtBytes(bytes) {
    const num = Number(bytes || 0);
    if (!Number.isFinite(num) || num <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let size = num;
    let idx = 0;
    while (size >= 1024 && idx < units.length - 1) {
      size /= 1024;
      idx += 1;
    }
    const digits = idx === 0 ? 0 : size >= 100 ? 0 : size >= 10 ? 1 : 2;
    return `${size.toFixed(digits)} ${units[idx]}`;
  }

  function fmtNumber(num) {
    return Number(num || 0).toLocaleString("zh-CN");
  }

  function fmtDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }

  function fmtRelativeTime(iso) {
    if (!iso) return "从未";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
    if (diffSec < 45) return "刚刚";
    const diffMin = Math.round(diffSec / 60);
    if (diffMin < 60) return `${diffMin} 分钟前`;
    const diffHour = Math.round(diffMin / 60);
    if (diffHour < 24) return `${diffHour} 小时前`;
    const diffDay = Math.round(diffHour / 24);
    if (diffDay < 30) return `${diffDay} 天前`;
    return fmtDateTime(iso);
  }

  function releaseKey(r) {
    return `${r.channel}/${r.platform}/${r.arch}`;
  }

  function findRelease(channel, platform, arch) {
    return state.releases.find(
      (r) => r.channel === channel && r.platform === platform && r.arch === arch
    );
  }

  function baseOrigin() {
    const configured = (state.info?.publicBaseUrl || "").trim().replace(/\/+$/, "");
    if (configured && /^https?:\/\//i.test(configured)) {
      return configured;
    }
    return window.location.origin;
  }

  function hostLabel() {
    try {
      return new URL(baseOrigin()).host;
    } catch {
      return window.location.host || "localhost";
    }
  }

  function incrementPatch(ver) {
    const trimmed = String(ver || "").trim();
    if (!trimmed) return "0.1.0";
    const match = trimmed.match(/^(.+?)(\d+)$/);
    if (!match) return trimmed;
    return `${match[1]}${Number(match[2]) + 1}`;
  }

  function extractVersionFromFilename(name) {
    const cleaned = String(name || "").replace(/\.sig$/i, "");
    const match = cleaned.match(/(?:^|[_ -])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[_ .-]|$)/);
    return match ? match[1] : "";
  }

  function isValidVersion(ver) {
    return /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(String(ver || "").trim());
  }

  function isValidIdentifier(val) {
    return /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(String(val || "").trim());
  }

  function compareSemverCore(left, right) {
    const parse = (raw) => {
      const cleaned = String(raw || "").trim().replace(/^[vV]/, "").split("+")[0];
      const dashIdx = cleaned.indexOf("-");
      const core = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
      const pre = dashIdx >= 0 ? cleaned.slice(dashIdx + 1).toLowerCase() : "";
      const nums = core.split(".").map((seg) => {
        const n = Number(seg);
        return Number.isFinite(n) ? n : 0;
      });
      return { nums, pre };
    };
    const a = parse(left);
    const b = parse(right);
    const len = Math.max(a.nums.length, b.nums.length);
    for (let i = 0; i < len; i += 1) {
      const diff = (a.nums[i] || 0) - (b.nums[i] || 0);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    if (!a.pre && !b.pre) return 0;
    if (!a.pre) return 1;
    if (!b.pre) return -1;
    return a.pre.localeCompare(b.pre);
  }

  function renderInlineMarkdown(escaped) {
    return escaped
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  }

  function renderMarkdown(raw) {
    const text = String(raw || "").replace(/\r\n/g, "\n").trim();
    if (!text) return '<span class="muted">暂无更新说明</span>';

    const lines = text.split("\n");
    const out = [];
    let inList = false;

    const closeList = () => {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        closeList();
        continue;
      }
      const heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        closeList();
        const level = heading[1].length;
        out.push(`<h${level}>${renderInlineMarkdown(esc(heading[2]))}</h${level}>`);
        continue;
      }
      const bullet = line.match(/^[-*+]\s+(.+)$/);
      if (bullet) {
        if (!inList) {
          out.push("<ul>");
          inList = true;
        }
        out.push(`<li>${renderInlineMarkdown(esc(bullet[1]))}</li>`);
        continue;
      }
      closeList();
      out.push(`<p>${renderInlineMarkdown(esc(line))}</p>`);
    }
    closeList();
    return out.join("");
  }

  async function copyText(text, label = "已复制到剪贴板") {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      toast(label, "success");
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  }

  /* ── Toast & Activity Log ── */
  function toast(message, level = "info") {
    const stack = $("toastStack");
    const el = document.createElement("div");
    el.className = "toast";
    const dotCls = level === "success" ? "ok" : level === "error" ? "err" : level === "warn" ? "warn" : "";
    el.innerHTML = `<span class="status-dot ${dotCls}"></span><span class="toast-msg">${esc(message)}</span>`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.style.width = "24px";
    closeBtn.style.height = "24px";
    closeBtn.setAttribute("aria-label", "关闭提示");
    closeBtn.innerHTML = '<svg class="ic"><use href="#ic-x"/></svg>';
    const remove = () => el.remove();
    closeBtn.addEventListener("click", remove);
    el.appendChild(closeBtn);
    stack.appendChild(el);
    window.setTimeout(remove, level === "error" ? 4800 : 2800);
  }

  function addLog(message, level = "info") {
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    state.logs.unshift({ time, level, message });
    if (state.logs.length > 250) state.logs.length = 250;
    if (level === "error") state.errorLogCount += 1;
    renderLogBadge();
    if (!$("logDrawer").classList.contains("hidden")) {
      renderLogs();
    }
  }

  function renderLogBadge() {
    const badge = $("logCountBadge");
    badge.textContent = String(state.logs.length);
    badge.classList.toggle("has-err", state.errorLogCount > 0);
  }

  function renderLogs() {
    const el = $("logList");
    const filtered = state.logs.filter((item) => state.logFilter === "all" || item.level === state.logFilter);
    if (!filtered.length) {
      el.innerHTML = '<div class="muted text-xs" style="text-align:center;padding:32px 12px;font-family:var(--font-sans)">暂无日志记录</div>';
      return;
    }
    el.innerHTML = filtered
      .map((item) => {
        const dotCls = item.level === "success" ? "ok" : item.level === "error" ? "err" : "";
        return (
          `<div class="log-entry">` +
          `<span class="log-time">${esc(item.time)}</span>` +
          `<span class="status-dot ${dotCls}"></span>` +
          `<span>${esc(item.message)}</span>` +
          `</div>`
        );
      })
      .join("");
  }

  function openLogDrawer() {
    state.errorLogCount = 0;
    renderLogBadge();
    renderLogs();
    $("logDrawerBackdrop").classList.remove("hidden");
    $("logDrawer").classList.remove("hidden");
  }

  function closeLogDrawer() {
    $("logDrawerBackdrop").classList.add("hidden");
    $("logDrawer").classList.add("hidden");
  }

  /* ── Modal ── */
  function openModal({ title, subtitle = "", bodyEl, footerButtons = [], onClose = null }) {
    $("modalTitle").textContent = title;
    const sub = $("modalSubtitle");
    if (subtitle) {
      sub.textContent = subtitle;
      sub.classList.remove("hidden");
    } else {
      sub.classList.add("hidden");
    }
    const body = $("modalBody");
    body.innerHTML = "";
    if (typeof bodyEl === "string") {
      body.innerHTML = bodyEl;
    } else if (bodyEl) {
      body.appendChild(bodyEl);
    }
    const footer = $("modalFooter");
    footer.innerHTML = "";
    for (const cfg of footerButtons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = cfg.className || "btn btn-outline btn-sm";
      btn.textContent = cfg.label;
      btn.addEventListener("click", () => cfg.onClick(btn));
      footer.appendChild(btn);
    }
    state.modalCloseCallback = onClose;
    $("modalBackdrop").classList.remove("hidden");
  }

  function closeModal() {
    closeActiveSelect(false);
    $("modalBackdrop").classList.add("hidden");
    if (typeof state.modalCloseCallback === "function") {
      state.modalCloseCallback();
      state.modalCloseCallback = null;
    }
  }

  /* ── Token & API ── */
  function readStoredToken() {
    return localStorage.getItem(STORAGE_TOKEN_KEY) || sessionStorage.getItem(SESSION_TOKEN_KEY) || "";
  }

  function persistToken(token, remember) {
    state.token = token;
    if (remember) {
      localStorage.setItem(STORAGE_TOKEN_KEY, token);
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
    } else {
      sessionStorage.setItem(SESSION_TOKEN_KEY, token);
      localStorage.removeItem(STORAGE_TOKEN_KEY);
    }
  }

  function clearSession(reason = "") {
    if (state.uploadAbort) {
      state.uploadAbort.abort();
      state.uploadAbort = null;
    }
    stopGitHubPoll();
    state.token = "";
    state.authenticated = false;
    state.info = null;
    state.releases = [];
    state.totalArtifactBytes = 0;
    state.telemetry = null;
    state.queue = [];
    state.uploading = false;
    state.probeInitialized = false;
    state.ghInitialized = false;
    state.ghLoadedOnce = false;
    state.ghReleases = [];
    state.ghJob = null;
    state.ghWarning = "";
    state.ghError = "";
    state.communityQr = null;
    clearPendingCommunityFile();
    state.communityNoteDirty = false;
    localStorage.removeItem(STORAGE_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    $("releasesContainer").innerHTML = "";
    $("telemetryContent").innerHTML = "";
    $("appShell").classList.add("hidden");
    $("authScreen").classList.remove("hidden");
    $("authToken").value = "";
    if (reason) {
      showAuthError(reason);
    } else {
      hideAuthError();
    }
    closeLogDrawer();
    closeModal();
    checkHealth();
    window.setTimeout(() => $("authToken").focus(), 30);
  }

  function showAuthError(msg) {
    const el = $("authError");
    el.innerHTML = `<svg class="ic"><use href="#ic-alert"/></svg><span>${esc(msg)}</span>`;
    el.classList.remove("hidden");
  }

  function hideAuthError() {
    $("authError").classList.add("hidden");
  }

  async function api(url, opts = {}) {
    const headers = Object.assign({}, opts.headers || {});
    const token = opts.token !== undefined ? opts.token : state.token;
    if (token) headers.Authorization = `Bearer ${token}`;

    let body = opts.body;
    if (
      body &&
      typeof body === "object" &&
      !(body instanceof ArrayBuffer) &&
      !(body instanceof Blob) &&
      !(body instanceof FormData)
    ) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }

    const res = await fetch(url, {
      method: opts.method || "GET",
      headers,
      body,
      signal: opts.signal,
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(payload?.error?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = payload?.error?.code || "";
      err.detail = payload?.error?.detail || "";
      if (res.status === 401 && state.authenticated && !opts.skipAuthReset) {
        clearSession("管理令牌已失效或被拒绝，请重新登录。");
      }
      throw err;
    }
    return payload;
  }

  async function checkHealth(showToast = false) {
    const start = performance.now();
    try {
      const res = await fetch("/healthz", { cache: "no-store" });
      const latency = Math.max(1, Math.round(performance.now() - start));
      const data = await res.json().catch(() => null);
      const ok = res.ok && Boolean(data?.ok);
      state.health = { ok, latencyMs: latency };
      if (showToast) {
        toast(ok ? `服务健康（/healthz · ${latency} ms）` : `健康检查异常（HTTP ${res.status}）`, ok ? "success" : "error");
      }
    } catch {
      state.health = { ok: false, latencyMs: null };
      if (showToast) toast("无法连接到 /healthz", "error");
    }
    renderHealthIndicators();
  }

  function renderHealthIndicators() {
    const host = hostLabel();
    $("authHostLabel").textContent = host;
    $("sidebarHostLabel").textContent = host;

    const authDot = $("authHealthPill").querySelector(".status-dot");
    const authText = $("authHealthText");
    const sideDot = $("sidebarHealthDot");
    const sideText = $("sidebarHealthLabel");

    if (state.health.ok === true) {
      authDot.className = "status-dot ok";
      authText.textContent = `服务在线 · ${state.health.latencyMs} ms`;
      sideDot.className = "status-dot ok";
      sideText.textContent = `在线 · ${state.health.latencyMs} ms`;
    } else if (state.health.ok === false) {
      authDot.className = "status-dot err";
      authText.textContent = "服务不可达";
      sideDot.className = "status-dot err";
      sideText.textContent = "连接异常";
    } else {
      authDot.className = "status-dot";
      authText.textContent = "检测服务状态...";
      sideDot.className = "status-dot";
      sideText.textContent = "检测中...";
    }
  }

  async function loadAllData({ silent = false, tokenOverride } = {}) {
    if (state.refreshing) return;
    state.refreshing = true;
    $("refreshIcon").classList.add("spin");
    try {
      const reqOpts = tokenOverride !== undefined ? { token: tokenOverride, skipAuthReset: true } : {};
      const [info, relData, telData, communityQrData] = await Promise.all([
        api("/api/admin/info", reqOpts),
        api("/api/admin/releases", reqOpts),
        api("/api/admin/telemetry/summary", reqOpts),
        api("/api/admin/community/wechat-group", reqOpts).catch(() => null),
      ]);
      state.info = info;
      state.releases = Array.isArray(relData?.releases) ? relData.releases : [];
      state.totalArtifactBytes = Number(relData?.totalArtifactBytes ?? info?.totalArtifactBytes ?? 0);
      state.localArtifactBytes = Number(relData?.localArtifactBytes ?? info?.localArtifactBytes ?? 0);
      state.cdnArtifactBytes = Number(relData?.cdnArtifactBytes ?? info?.cdnArtifactBytes ?? 0);
      state.cdnReleaseCount = Number(relData?.cdnReleaseCount ?? info?.cdnReleaseCount ?? 0);
      state.cdnDomains = Array.isArray(relData?.cdnDomains)
        ? relData.cdnDomains
        : Array.isArray(info?.cdnDomains)
          ? info.cdnDomains
          : [];
      state.telemetry = telData || null;
      state.communityQr = communityQrData || { configured: false, expired: false, remainingSeconds: 0 };
      if (!state.communityNoteDirty && $("communityNoteInput")) {
        $("communityNoteInput").value = state.communityQr?.note || "";
      }
      state.lastSyncedAt = new Date().toISOString();

      // Drop stale CDN check results for removed channels
      const validKeys = new Set(state.releases.map((r) => releaseKey(r)));
      for (const k of Object.keys(state.cdnCheck.byKey)) {
        if (!validKeys.has(k)) delete state.cdnCheck.byKey[k];
      }

      if (!state.probeInitialized && state.releases.length > 0) {
        const preferred = state.releases.find((r) => (r.kind || "app") === "app") || state.releases[0];
        prefillProbe(preferred, false);
        state.probeInitialized = true;
      }

      if (!state.ghInitialized && info) {
        const repo = info.githubRepo || "boooomkoko/BoomFlow";
        state.ghRepo = repo;
        $("ghRepoInput").value = repo;
        const savedProxy = localStorage.getItem(GH_PROXY_KEY);
        $("ghProxyInput").value = savedProxy !== null ? savedProxy : info.githubProxyPrefix || "";
        state.ghInitialized = true;
      }

      renderAll();
      if (!silent) {
        addLog(`已同步数据：${state.releases.length} 个通道，占用 ${fmtBytes(state.totalArtifactBytes)}`, "success");
      }
      if (state.releases.some((r) => r.externalCdn)) {
        checkCdnStatus({ silent: true, tokenOverride });
      }
    } catch (err) {
      if (!silent) {
        addLog(`刷新失败：${err.message}`, "error");
        toast(`刷新失败：${err.message}`, "error");
      }
      throw err;
    } finally {
      state.refreshing = false;
      $("refreshIcon").classList.remove("spin");
    }
  }

  function renderAll() {
    renderHealthIndicators();
    $("navReleaseCount").textContent = String(state.releases.length);
    $("lastSyncLabel").textContent = state.lastSyncedAt
      ? `同步于 ${new Date(state.lastSyncedAt).toLocaleTimeString("zh-CN", { hour12: false })}`
      : "";
    renderOverviewKpis();
    renderReleases();
    renderGitHubView();
    renderPublishHelpers();
    renderInspectorInfo();
    updateProbePreview();
    renderTelemetry();
    renderCommunityView();
  }

  /* ── Navigation ── */
  function switchView(view) {
    if (!VIEW_META[view]) return;
    state.activeView = view;
    for (const key of Object.keys(VIEW_META)) {
      $(`view-${key}`).classList.toggle("hidden", key !== view);
    }
    document.querySelectorAll("[data-nav]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.nav === view);
    });
    $("pageTitle").textContent = VIEW_META[view].title;
    $("pageDesc").textContent = VIEW_META[view].desc;
    $("quickPublishBtn").classList.toggle("hidden", view === "publish");
    $("quickGithubBtn").classList.toggle("hidden", view === "github");
    closeSidebar();

    if (view === "github") {
      renderGitHubView();
      if (!state.ghLoadedOnce && !state.ghLoading && state.authenticated) {
        fetchGitHubReleases("auto");
      }
    } else if (view === "publish") {
      renderPublishHelpers();
    } else if (view === "inspector") {
      updateProbePreview();
      renderInspectorInfo();
    } else if (view === "community") {
      renderCommunityView();
    }
  }

  function openSidebar() {
    $("sidebar").classList.add("open");
    $("sidebarBackdrop").classList.remove("hidden");
  }

  function closeSidebar() {
    $("sidebar").classList.remove("open");
    $("sidebarBackdrop").classList.add("hidden");
  }

  function extractHost(rawUrl) {
    const val = String(rawUrl || "").trim();
    if (!val) return "";
    try {
      return new URL(val).host;
    } catch {
      return val.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    }
  }

  async function checkCdnStatus({ release = null, silent = false, tokenOverride } = {}) {
    if (state.cdnCheck.loading) return;
    state.cdnCheck.loading = true;
    const toolbarBtn = $("checkCdnToolbarBtn");
    const inspectorBtn = $("checkCdnInspectorBtn");
    if (toolbarBtn) toolbarBtn.disabled = true;
    if (inspectorBtn) inspectorBtn.disabled = true;
    renderOverviewKpis();
    renderInspectorInfo();

    try {
      let endpoint = "/api/admin/cdn/check";
      if (release) {
        const params = new URLSearchParams({
          channel: release.channel,
          platform: release.platform,
          arch: release.arch,
        });
        endpoint = `${endpoint}?${params.toString()}`;
      }
      const reqOpts = tokenOverride !== undefined ? { token: tokenOverride, skipAuthReset: true } : {};
      const data = await api(endpoint, reqOpts);
      const checkedItems = Array.isArray(data?.items) ? data.items : [];
      if (!release) {
        state.cdnCheck.byKey = {};
      }
      for (const item of checkedItems) {
        state.cdnCheck.byKey[releaseKey(item)] = item;
      }
      const allEntries = Object.values(state.cdnCheck.byKey);
      state.cdnCheck.checkedAt = data?.checkedAt || new Date().toISOString();
      state.cdnCheck.total = allEntries.length;
      state.cdnCheck.healthy = allEntries.filter((x) => x.ok).length;

      if (!silent) {
        if (checkedItems.length === 0) {
          toast("当前没有配置外部 CDN 分发的通道", "info");
        } else if (checkedItems.every((x) => x.ok)) {
          const sample = checkedItems[0];
          const host = extractHost(sample.downloadBaseUrl);
          toast(
            checkedItems.length === 1
              ? `CDN 正常（${host} · HTTP ${sample.statusCode} · ${sample.latencyMs} ms）`
              : `CDN 全部正常（${checkedItems.length}/${checkedItems.length} · 平均 ${Math.round(checkedItems.reduce((s, i) => s + (i.latencyMs || 0), 0) / checkedItems.length)} ms）`,
            "success"
          );
          addLog(
            `CDN 连通性检测通过：${checkedItems.length}/${checkedItems.length} 正常（${host} · ${sample.latencyMs} ms）`,
            "success"
          );
        } else {
          const bad = checkedItems.find((x) => !x.ok);
          toast(`CDN 检测异常：${releaseKey(bad)}（${bad?.error || "不可达"}）`, "error");
          addLog(`CDN 检测异常：${releaseKey(bad)} -> ${bad?.error || "不可达"}`, "error");
        }
      }
    } catch (err) {
      if (!silent) {
        toast(`CDN 检测失败：${err.message}`, "error");
        addLog(`CDN 检测失败：${err.message}`, "error");
      }
    } finally {
      state.cdnCheck.loading = false;
      if (toolbarBtn) toolbarBtn.disabled = false;
      if (inspectorBtn) inspectorBtn.disabled = false;
      renderOverviewKpis();
      renderReleases();
      renderInspectorInfo();
    }
  }

  /* ── Releases View ── */
  function renderOverviewKpis() {
    const appRel =
      state.releases.find((r) => r.kind === "app" && r.channel === "stable" && r.platform === "windows") ||
      state.releases.find((r) => r.kind === "app");
    const appCount = state.releases.filter((r) => r.kind === "app").length;
    const resCount = state.releases.length - appCount;
    const cdnCount = state.releases.filter((r) => r.externalCdn).length;
    const activeToday = state.telemetry?.activeToday || 0;
    const totalInstalls = state.telemetry?.totalInstallations || 0;
    const cdnHosts = (state.cdnDomains || []).map(extractHost).filter(Boolean);

    const toolbarBtn = $("checkCdnToolbarBtn");
    if (toolbarBtn) {
      toolbarBtn.classList.toggle("hidden", cdnCount === 0);
    }

    let storageKpi;
    if (cdnCount > 0 || cdnHosts.length > 0) {
      const checkedEntries = state.releases
        .filter((r) => r.externalCdn)
        .map((r) => state.cdnCheck.byKey[releaseKey(r)])
        .filter(Boolean);
      const healthyCount = checkedEntries.filter((x) => x.ok).length;
      const avgLatency =
        checkedEntries.length > 0
          ? Math.round(checkedEntries.reduce((sum, x) => sum + Number(x.latencyMs || 0), 0) / checkedEntries.length)
          : null;
      let dotClass = "";
      let valueText = `已接入 (${cdnCount}/${state.releases.length})`;
      if (state.cdnCheck.loading) {
        valueText = "CDN 检测中...";
      } else if (checkedEntries.length > 0) {
        if (healthyCount === checkedEntries.length) {
          dotClass = "ok";
          valueText = avgLatency !== null ? `在线 · ${avgLatency} ms` : `正常 (${healthyCount}/${checkedEntries.length})`;
        } else {
          dotClass = "err";
          valueText = `异常 (${healthyCount}/${checkedEntries.length})`;
        }
      }
      const hostSummary = cdnHosts.join(", ") || "外部 CDN";
      storageKpi = {
        label: "CDN 分发加速",
        value: valueText,
        dotClass,
        sub: `${hostSummary} · 托管 ${fmtBytes(state.cdnArtifactBytes)}（本机 ${fmtBytes(state.localArtifactBytes)}）`,
        mono: true,
      };
    } else {
      storageKpi = {
        label: "产物占用空间",
        value: fmtBytes(state.totalArtifactBytes),
        sub: state.info?.chunkSize ? `本机源站 · 分片 ${fmtBytes(state.info.chunkSize)}` : "磁盘线上目录合计",
        mono: true,
      };
    }

    $("overviewKpis").innerHTML = [
      {
        label: "线上通道",
        value: fmtNumber(state.releases.length),
        sub: cdnCount > 0 ? `桌面端 ${appCount} · 资源包 ${resCount} · CDN ${cdnCount}` : `桌面端 ${appCount} · 资源包 ${resCount}`,
      },
      {
        label: "最新桌面端",
        value: appRel ? `v${appRel.version}` : "未发布",
        sub: appRel ? `${releaseKey(appRel)} · ${fmtRelativeTime(appRel.publishedAt)}` : "点击右上角发布首个版本",
        mono: true,
      },
      storageKpi,
      {
        label: "今日活跃 / 累计安装",
        value: totalInstalls > 0 ? `${fmtNumber(activeToday)} / ${fmtNumber(totalInstalls)}` : "0",
        sub: totalInstalls > 0 ? `近 7 日活跃 ${fmtNumber(state.telemetry?.active7Days || 0)}` : "启动遥测暂无上报",
        mono: true,
      },
    ]
      .map(
        (kpi) =>
          `<div class="kpi-card">` +
          `<div class="kpi-label">${esc(kpi.label)}</div>` +
          `<div class="kpi-value${kpi.mono ? " mono" : ""}" title="${esc(kpi.value)}">` +
          (kpi.dotClass
            ? `<span class="kpi-value-status"><span class="status-dot ${esc(kpi.dotClass)}"></span><span class="truncate">${esc(kpi.value)}</span></span>`
            : esc(kpi.value)) +
          `</div>` +
          `<div class="kpi-sub" title="${esc(kpi.sub)}">${esc(kpi.sub)}</div>` +
          `</div>`
      )
      .join("");
  }

  function renderReleases() {
    const container = $("releasesContainer");
    const keyword = state.releaseSearch.trim().toLowerCase();
    const list = state.releases.filter((r) => {
      const kind = r.kind || "resource";
      if (state.releaseKind !== "all" && kind !== state.releaseKind) return false;
      if (!keyword) return true;
      const hay = [releaseKey(r), r.version, kind, r.notes || "", ...(r.files || [])].join(" ").toLowerCase();
      return hay.includes(keyword);
    });

    if (!state.releases.length) {
      container.innerHTML =
        `<div class="empty-state">` +
        `<div class="empty-icon"><svg class="ic"><use href="#ic-package"/></svg></div>` +
        `<h3>还没有已发布的版本</h3>` +
        `<p>可直接从 GitHub Releases 一键同步，或手动上传签名后的 Windows 安装包（<code>*-setup.exe</code> 与 <code>.sig</code>）。</p>` +
        `<div class="btn-group" style="margin-top:6px">` +
        `<button type="button" class="btn btn-primary btn-sm" data-action="go-github"><svg class="ic"><use href="#ic-github"/></svg><span>从 GitHub 同步</span></button>` +
        `<button type="button" class="btn btn-outline btn-sm" data-action="go-publish"><svg class="ic"><use href="#ic-upload"/></svg><span>手动上传发布</span></button>` +
        `</div>` +
        `</div>`;
      return;
    }

    if (!list.length) {
      container.innerHTML =
        `<div class="empty-state">` +
        `<h3>没有匹配的发布通道</h3>` +
        `<p>尝试调整搜索关键字或切换类型筛选条件。</p>` +
        `</div>`;
      return;
    }

    container.innerHTML = list.map((r) => renderReleaseCard(r)).join("");
  }

  function renderReleaseCard(r) {
    const isApp = (r.kind || "resource") === "app";
    const key = releaseKey(r);
    const endpoint = isApp
      ? r.feedUrlTemplate || `${baseOrigin()}/ota/${r.channel}/${r.platform}/${r.arch}/{currentVersion}`
      : r.latestYmlUrl || `${baseOrigin()}/ota/${r.channel}/${r.platform}/${r.arch}/latest.yml`;
    const details =
      Array.isArray(r.fileDetails) && r.fileDetails.length
        ? r.fileDetails
        : (r.files || []).map((name) => ({
            name,
            size: 0,
            downloadUrl: `${baseOrigin()}/ota/${r.channel}/${r.platform}/${r.arch}/${encodeURIComponent(name)}`,
          }));
    const dataAttrs = `data-ch="${esc(r.channel)}" data-pl="${esc(r.platform)}" data-ar="${esc(r.arch)}"`;
    const isExternalCdn = Boolean(r.externalCdn);
    const cdnHost = extractHost(r.effectiveDownloadBaseUrl || r.downloadBaseUrl);
    const cdnProbe = state.cdnCheck.byKey[key] || null;
    const cdnStatusChip = isExternalCdn
      ? cdnProbe
        ? cdnProbe.ok
          ? `<span class="chip chip-ok mono" title="${esc(`HTTP ${cdnProbe.statusCode} · ${cdnProbe.latencyMs} ms${cdnProbe.cacheStatus ? ` · ${cdnProbe.cacheStatus}` : ""}${cdnProbe.server ? ` · ${cdnProbe.server}` : ""}`)}">CDN 正常 · ${esc(String(cdnProbe.latencyMs))} ms</span>`
          : `<span class="chip chip-err mono" title="${esc(cdnProbe.error || "CDN 不可达")}">CDN 异常 · ${esc(cdnProbe.error || "不可达")}</span>`
        : state.cdnCheck.loading
          ? `<span class="chip mono">CDN 检测中...</span>`
          : ""
      : "";
    const storageChip = isExternalCdn
      ? `<span class="chip chip-cdn mono" title="外部 CDN 分发域名：${esc(r.effectiveDownloadBaseUrl || r.downloadBaseUrl || "")}"><svg class="ic" style="width:11px;height:11px"><use href="#ic-zap"/></svg>CDN · ${esc(cdnHost || "外部加速")}</span>`
      : `<span class="chip">本机源站</span>`;
    const cdnBarHtml =
      isExternalCdn && r.downloadUrl
        ? `<div class="endpoint-bar">` +
          `<span class="endpoint-tag endpoint-tag-cdn mono">CDN</span>` +
          `<code class="endpoint-url mono truncate" title="${esc(r.downloadUrl)}">${esc(r.downloadUrl)}</code>` +
          `<button type="button" class="btn btn-ghost btn-xs" data-action="check-cdn" ${dataAttrs} title="检测 CDN 产物是否可访问且大小一致"><svg class="ic"><use href="#ic-zap"/></svg><span>检测</span></button>` +
          `<button type="button" class="btn btn-ghost btn-xs" data-action="copy-text" data-value="${esc(r.downloadUrl)}" data-label="已复制 CDN 下载地址"><svg class="ic"><use href="#ic-copy"/></svg><span>复制</span></button>` +
          `</div>`
        : "";

    const filesHtml = details
      .map((file) => {
        const isSig = file.name.toLowerCase().endsWith(".sig");
        const relativeHref = `/ota/${encodeURIComponent(r.channel)}/${encodeURIComponent(r.platform)}/${encodeURIComponent(r.arch)}/${encodeURIComponent(file.name)}`;
        return (
          `<div class="artifact-row">` +
          `<div class="artifact-name-wrap truncate">` +
          `<svg class="ic"><use href="${isSig ? "#ic-shield" : "#ic-file"}"/></svg>` +
          `<span class="mono truncate" title="${esc(file.name)}">${esc(file.name)}</span>` +
          `</div>` +
          `<div class="artifact-right">` +
          (file.size > 0 ? `<span class="mono muted text-xs">${esc(fmtBytes(file.size))}</span>` : "") +
          `<button type="button" class="icon-btn" style="width:26px;height:26px" data-action="copy-text" data-value="${esc(file.downloadUrl)}" data-label="已复制下载链接" title="复制下载链接"><svg class="ic"><use href="#ic-copy"/></svg></button>` +
          `<a class="icon-btn" style="width:26px;height:26px" href="${relativeHref}" download="${esc(file.name)}" title="下载文件"><svg class="ic"><use href="#ic-download"/></svg></a>` +
          `</div>` +
          `</div>`
        );
      })
      .join("");

    const resourceVerHtml = !isApp
      ? `<div class="resource-ver-bar">` +
        `<span class="muted">资源包支持直接修订 <code>latest.yml</code> 版本号</span>` +
        `<div class="resource-ver-controls">` +
        `<input class="input input-sm mono" data-role="res-ver-input" ${dataAttrs} value="${esc(r.version)}" aria-label="版本号">` +
        `<button type="button" class="btn btn-outline btn-xs mono" data-action="bump-res-ver" ${dataAttrs}>+1</button>` +
        `<button type="button" class="btn btn-primary btn-xs" data-action="save-res-ver" ${dataAttrs}>保存版本</button>` +
        `</div>` +
        `</div>`
      : "";

    return (
      `<article class="release-card">` +
      `<div class="release-head">` +
      `<div class="release-identity">` +
      `<div class="release-title-row">` +
      `<span class="release-ver mono">v${esc(r.version)}</span>` +
      `<span class="release-target mono">${esc(key)}</span>` +
      `<span class="chip ${isApp ? "chip-ok" : ""}">${isApp ? "Desktop App" : "Resource"}</span>` +
      (isApp && r.updaterSignature ? `<span class="chip"><svg class="ic" style="width:11px;height:11px"><use href="#ic-shield"/></svg>minisign</span>` : "") +
      storageChip +
      cdnStatusChip +
      `</div>` +
      `<div class="release-meta-line">` +
      `<span title="${esc(fmtDateTime(r.publishedAt))}">发布于 ${esc(fmtRelativeTime(r.publishedAt))}（${esc(fmtDateTime(r.publishedAt))}）</span>` +
      `<span>·</span>` +
      `<span class="mono">${details.length} 个文件 · ${esc(fmtBytes(r.totalSize || 0))}${isExternalCdn && (r.localFileCount || 0) === 0 ? "（零本机磁盘占用）" : ""}</span>` +
      `</div>` +
      `</div>` +
      `<div class="btn-group">` +
      (isApp
        ? `<button type="button" class="btn btn-outline btn-xs" data-action="probe-release" ${dataAttrs}><svg class="ic"><use href="#ic-terminal"/></svg><span>调试</span></button>`
        : "") +
      `<button type="button" class="btn btn-outline btn-xs" data-action="upgrade-release" ${dataAttrs}><svg class="ic"><use href="#ic-upload"/></svg><span>发新版</span></button>` +
      `<button type="button" class="btn btn-danger-ghost btn-xs" data-action="delete-release" ${dataAttrs} title="删除此通道"><svg class="ic"><use href="#ic-trash"/></svg><span>删除</span></button>` +
      `</div>` +
      `</div>` +
      `<div class="release-body">` +
      `<div class="endpoint-stack">` +
      `<div class="endpoint-bar">` +
      `<span class="endpoint-tag mono">${isApp ? "FEED" : "YML"}</span>` +
      `<code class="endpoint-url mono truncate" title="${esc(endpoint)}">${esc(endpoint)}</code>` +
      `<button type="button" class="btn btn-ghost btn-xs" data-action="copy-text" data-value="${esc(endpoint)}" data-label="已复制接口地址"><svg class="ic"><use href="#ic-copy"/></svg><span>复制</span></button>` +
      `</div>` +
      cdnBarHtml +
      `</div>` +
      `<div class="release-split">` +
      `<div class="sub-box">` +
      `<div class="sub-box-head">` +
      `<span>发布产物 (${details.length})</span>` +
      (r.updaterSignature
        ? `<button type="button" class="link-btn" data-action="view-sig" ${dataAttrs}>查看签名</button>`
        : "") +
      `</div>` +
      `<div>${filesHtml || '<div class="muted text-xs" style="padding:12px">无产物文件</div>'}</div>` +
      `</div>` +
      `<div class="sub-box">` +
      `<div class="sub-box-head">` +
      `<span>更新说明</span>` +
      `<button type="button" class="link-btn" data-action="edit-notes" ${dataAttrs}>编辑说明</button>` +
      `</div>` +
      `<div class="notes-box-body md-preview">${renderMarkdown(r.notes)}</div>` +
      `</div>` +
      `</div>` +
      resourceVerHtml +
      `</div>` +
      `</article>`
    );
  }

  function openEditNotesModal(release) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    wrap.innerHTML =
      `<div class="field-head">` +
      `<label for="modalNotesInput">Markdown 内容</label>` +
      `<div class="segmented segmented-xs" id="modalNotesSeg">` +
      `<button type="button" class="seg-btn active" data-mode="edit">编辑</button>` +
      `<button type="button" class="seg-btn" data-mode="preview">预览</button>` +
      `</div>` +
      `</div>` +
      `<textarea id="modalNotesInput" class="textarea mono" rows="9" placeholder="输入此版本的更新日志..."></textarea>` +
      `<div id="modalNotesPreview" class="md-preview hidden" style="max-height:240px;overflow-y:auto"></div>` +
      `<span class="muted text-xs">修改更新说明不会影响安装包文件或 minisign 签名校验。</span>`;

    const textarea = wrap.querySelector("#modalNotesInput");
    const preview = wrap.querySelector("#modalNotesPreview");
    textarea.value = release.notes || "";

    wrap.querySelector("#modalNotesSeg").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-mode]");
      if (!btn) return;
      const isPreview = btn.dataset.mode === "preview";
      wrap.querySelectorAll("#modalNotesSeg .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      textarea.classList.toggle("hidden", isPreview);
      preview.classList.toggle("hidden", !isPreview);
      if (isPreview) preview.innerHTML = renderMarkdown(textarea.value);
    });

    openModal({
      title: `编辑更新说明 · v${release.version}`,
      subtitle: releaseKey(release),
      bodyEl: wrap,
      footerButtons: [
        { label: "取消", className: "btn btn-outline btn-sm", onClick: () => closeModal() },
        {
          label: "保存说明",
          className: "btn btn-primary btn-sm",
          onClick: async (btn) => {
            btn.disabled = true;
            btn.textContent = "保存中...";
            try {
              await api("/api/admin/releases/notes", {
                method: "PATCH",
                body: {
                  channel: release.channel,
                  platform: release.platform,
                  arch: release.arch,
                  notes: textarea.value.trim(),
                },
              });
              addLog(`已更新 ${releaseKey(release)} (v${release.version}) 的更新说明`, "success");
              toast("更新说明已保存", "success");
              closeModal();
              await loadAllData({ silent: true });
            } catch (err) {
              addLog(`保存说明失败：${err.message}`, "error");
              toast(`保存失败：${err.message}`, "error");
              btn.disabled = false;
              btn.textContent = "保存说明";
            }
          },
        },
      ],
    });
    window.setTimeout(() => textarea.focus(), 30);
  }

  function openSignatureModal(release) {
    const pre = document.createElement("pre");
    pre.className = "code-block";
    pre.style.whiteSpace = "pre-wrap";
    pre.style.wordBreak = "break-all";
    pre.textContent = release.updaterSignature || "(空)";

    openModal({
      title: `minisign 签名 · v${release.version}`,
      subtitle: `${releaseKey(release)} · ${release.updaterArtifact || ""}`,
      bodyEl: pre,
      footerButtons: [
        {
          label: "复制签名",
          className: "btn btn-outline btn-sm",
          onClick: () => copyText(release.updaterSignature || "", "已复制签名内容"),
        },
        { label: "关闭", className: "btn btn-primary btn-sm", onClick: () => closeModal() },
      ],
    });
  }

  function openDeleteModal(release) {
    const key = releaseKey(release);
    const body =
      `<p style="font-size:13px;color:var(--fg-secondary)">确定删除通道 <code class="mono">${esc(key)}</code>（当前版本 <strong class="mono">v${esc(release.version)}</strong>）吗？</p>` +
      `<div class="inline-alert inline-alert-error">` +
      `<svg class="ic"><use href="#ic-alert"/></svg>` +
      `<span>此操作不可恢复，将永久删除该通道下的 ${(release.files || []).length} 个线上文件（${esc(fmtBytes(release.totalSize || 0))}）。</span>` +
      `</div>`;

    openModal({
      title: "删除发布通道",
      subtitle: key,
      bodyEl: body,
      footerButtons: [
        { label: "取消", className: "btn btn-outline btn-sm", onClick: () => closeModal() },
        {
          label: "确认删除",
          className: "btn btn-danger btn-sm",
          onClick: async (btn) => {
            btn.disabled = true;
            btn.textContent = "删除中...";
            try {
              await api("/api/admin/releases", {
                method: "DELETE",
                body: { channel: release.channel, platform: release.platform, arch: release.arch },
              });
              addLog(`已删除发布通道 ${key}`, "success");
              toast(`已删除 ${key}`, "success");
              closeModal();
              await loadAllData({ silent: true });
            } catch (err) {
              addLog(`删除 ${key} 失败：${err.message}`, "error");
              toast(`删除失败：${err.message}`, "error");
              btn.disabled = false;
              btn.textContent = "确认删除";
            }
          },
        },
      ],
    });
  }

  async function saveResourceVersion(channel, platform, arch, newVersion) {
    const ver = String(newVersion || "").trim();
    if (!isValidVersion(ver)) {
      toast("版本号格式无效", "error");
      return;
    }
    try {
      await api("/api/admin/releases/version", {
        method: "PATCH",
        body: { channel, platform, arch, newVersion: ver },
      });
      addLog(`资源包版本已更新为 v${ver} (${channel}/${platform}/${arch})`, "success");
      toast(`版本号已更新为 v${ver}`, "success");
      await loadAllData({ silent: true });
    } catch (err) {
      addLog(`更新版本号失败：${err.message}`, "error");
      toast(`更新失败：${err.message}`, "error");
    }
  }

  /* ── GitHub Sync View ── */
  function resolveTargetChannelForGitHub(item) {
    const mode = $("ghChannelSelect").value;
    if (mode === "stable" || mode === "beta") return mode;
    return item.suggestedChannel === "beta" ? "beta" : "stable";
  }

  function renderGitHubView() {
    const chip = $("ghTokenStatusChip");
    if (state.info?.githubTokenConfigured) {
      chip.className = "chip chip-ok";
      chip.textContent = "GitHub Token 已配置";
    } else {
      chip.className = "chip";
      chip.textContent = "匿名 API · 60 次/时";
    }

    const hint = $("ghSourceHint");
    hint.className = "muted text-xs gh-source-code";
    if (state.ghSource) {
      hint.innerHTML = `当前仓库 <code>${esc(state.ghRepo)}</code> · 数据来源 <code>${esc(state.ghSource)}</code> · 共 ${state.ghReleases.length} 条记录`;
    } else {
      hint.innerHTML = `服务端直连慢时可填写加速前缀，或配置环境变量 <code>HTTPS_PROXY</code> / <code>OTA_GITHUB_PROXY_PREFIX</code>`;
    }

    const warnBanner = $("ghWarningBanner");
    if (state.ghWarning) {
      $("ghWarningText").textContent = state.ghWarning;
      warnBanner.classList.remove("hidden");
    } else {
      warnBanner.classList.add("hidden");
    }

    renderGitHubSyncBanner();
    renderGitHubReleasesList();
  }

  function renderGitHubSyncBanner() {
    const banner = $("ghSyncBanner");
    const job = state.ghJob;
    const isRunning = job?.state === "running";
    $("navGithubDot").classList.toggle("hidden", !isRunning);

    if (!job) {
      banner.classList.add("hidden");
      return;
    }
    banner.classList.remove("hidden");

    const dotCls =
      job.state === "running"
        ? "ok"
        : job.state === "succeeded"
          ? "ok"
          : job.state === "failed"
            ? "err"
            : "warn";
    const stateLabel =
      job.state === "running"
        ? "同步中"
        : job.state === "succeeded"
          ? "发布成功"
          : job.state === "failed"
            ? "同步失败"
            : "已取消";
    const chipCls =
      job.state === "succeeded"
        ? "chip-ok"
        : job.state === "failed"
          ? "chip-err"
          : "chip-warn";

    let pct = 0;
    let metrics = "";
    if (job.state === "succeeded") {
      pct = 100;
      metrics = job.totalBytes > 0 ? fmtBytes(job.totalBytes) : "已完成";
    } else if (job.stage === "downloading_artifact") {
      if (job.totalBytes > 0) {
        pct = Math.min(100, Math.round((job.downloadedBytes / job.totalBytes) * 100));
        metrics = `${fmtBytes(job.downloadedBytes)} / ${fmtBytes(job.totalBytes)}`;
      } else {
        pct = 35;
        metrics = fmtBytes(job.downloadedBytes);
      }
      if (job.speedBytesPerSec > 0) {
        metrics += ` · ${fmtBytes(job.speedBytesPerSec)}/s`;
      }
      if (job.totalBytes > 0) {
        metrics += ` · ${pct}%`;
      }
    } else if (job.stage === "importing" || job.stage === "publishing") {
      pct = 100;
      metrics = job.stage === "publishing" ? "原子切换中" : "校验写入中";
    } else if (job.state === "running") {
      pct = 12;
      metrics = "准备中";
    }

    const barCls = job.state === "succeeded" ? "done" : job.state === "failed" ? "error" : "";
    const actionsHtml = isRunning
      ? `<button type="button" class="btn btn-outline btn-xs" id="ghCancelSyncBtn">取消同步</button>`
      : `<div class="btn-group">` +
        (job.state === "succeeded"
          ? `<button type="button" class="btn btn-primary btn-xs" data-action="go-releases">查看线上版本</button>`
          : "") +
        `<button type="button" class="icon-btn" style="width:26px;height:26px" id="ghDismissBannerBtn" aria-label="关闭提示"><svg class="ic"><use href="#ic-x"/></svg></button>` +
        `</div>`;

    banner.innerHTML =
      `<div class="sync-banner-top">` +
      `<div class="sync-banner-title">` +
      `<span class="status-dot ${dotCls}"></span>` +
      `<span class="chip ${chipCls}">${esc(stateLabel)}</span>` +
      `<span class="truncate" title="${esc(job.message)}">${esc(job.message)}</span>` +
      (job.source ? `<span class="chip mono">${esc(job.source)}</span>` : "") +
      `</div>` +
      `<div class="btn-group">` +
      (metrics ? `<span class="mono muted text-xs">${esc(metrics)}</span>` : "") +
      actionsHtml +
      `</div>` +
      `</div>` +
      `<div class="progress-track"><div class="progress-bar ${barCls}" style="width:${pct}%"></div></div>`;
  }

  function renderGitHubReleasesList() {
    const container = $("ghReleasesContainer");
    if (state.ghLoading && !state.ghReleases.length) {
      container.innerHTML =
        `<div class="empty-state">` +
        `<div class="empty-icon"><svg class="ic spin"><use href="#ic-refresh"/></svg></div>` +
        `<h3>正在读取 GitHub Releases...</h3>` +
        `<p>正在从服务端拉取 ${esc($("ghRepoInput").value.trim() || state.ghRepo)} 的版本列表。</p>` +
        `</div>`;
      return;
    }

    if (state.ghError) {
      container.innerHTML =
        `<div class="empty-state">` +
        `<div class="empty-icon"><svg class="ic"><use href="#ic-alert"/></svg></div>` +
        `<h3>读取 GitHub 失败</h3>` +
        `<p>${esc(state.ghError)}</p>` +
        `<div class="btn-group" style="margin-top:6px">` +
        `<button type="button" class="btn btn-primary btn-sm" id="ghRetryBtn">重试读取</button>` +
        `<button type="button" class="btn btn-outline btn-sm" id="ghRetryLatestBtn">尝试仅读 latest.json</button>` +
        `</div>` +
        `</div>`;
      return;
    }

    if (!state.ghReleases.length) {
      container.innerHTML =
        `<div class="empty-state">` +
        `<div class="empty-icon"><svg class="ic"><use href="#ic-github"/></svg></div>` +
        `<h3>暂无可展示的 GitHub Release</h3>` +
        `<p>确认仓库地址正确且已发布 Release，或点击上方「读取 Releases」。</p>` +
        `</div>`;
      return;
    }

    const syncRunning = state.ghJob?.state === "running";
    const latestStableTag = state.ghReleases.find((item) => !item.draft && !item.prerelease)?.tagName || "";

    container.innerHTML = state.ghReleases
      .map((item) => {
        const channel = resolveTargetChannelForGitHub(item);
        const live = findRelease(channel, "windows", "x86_64");
        let diffChip = "";
        let isSameOrOlder = false;
        if (!item.ready) {
          diffChip = `<span class="chip chip-warn">缺少 .sig 签名对</span>`;
        } else if (!live) {
          diffChip = `<span class="chip chip-ink">待首次同步</span>`;
        } else {
          const cmp = compareSemverCore(item.version, live.version);
          if (cmp === 0) {
            diffChip = `<span class="chip chip-ok">已同步 (${esc(channel)})</span>`;
            isSameOrOlder = true;
          } else if (cmp > 0) {
            diffChip = `<span class="chip chip-ink">可更新 · 当前 v${esc(live.version)}</span>`;
          } else {
            diffChip = `<span class="chip">较旧 · 当前 v${esc(live.version)}</span>`;
            isSameOrOlder = true;
          }
        }

        const isThisSyncing = syncRunning && state.ghJob?.tag === item.tagName;
        const showName =
          item.name &&
          item.name.toLowerCase() !== item.tagName.toLowerCase() &&
          item.name.toLowerCase() !== `boomflow ${item.tagName}`.toLowerCase();

        const assetsHtml = item.ready
          ? `<div class="gh-assets-strip">` +
            `<span class="gh-asset-pill mono truncate"><svg class="ic"><use href="#ic-file"/></svg><span class="truncate" title="${esc(item.artifactName)}">${esc(item.artifactName)}</span>${item.artifactSize > 0 ? `<span class="muted">${esc(fmtBytes(item.artifactSize))}</span>` : ""}</span>` +
            `<span class="gh-asset-pill mono truncate"><svg class="ic"><use href="#ic-shield"/></svg><span class="truncate" title="${esc(item.signatureName)}">${esc(item.signatureName)}</span>${item.signatureSize > 0 ? `<span class="muted">${esc(fmtBytes(item.signatureSize))}</span>` : ""}</span>` +
            `</div>`
          : `<div class="inline-alert inline-alert-warn" style="margin:0"><svg class="ic"><use href="#ic-alert"/></svg><span>该 Release 未检测到配对的 Windows 更新包（如 <code>*-setup.exe</code> 与同名 <code>.sig</code>），共 ${item.assetCount} 个附件，无法直接用于 Tauri OTA。</span></div>`;

        return (
          `<article class="release-card">` +
          `<div class="release-head">` +
          `<div class="release-identity">` +
          `<div class="release-title-row">` +
          `<span class="release-ver mono">${esc(item.tagName || `v${item.version}`)}</span>` +
          (showName ? `<span class="gh-release-name truncate">${esc(item.name)}</span>` : "") +
          (item.tagName === latestStableTag ? `<span class="chip">Latest</span>` : "") +
          (item.prerelease ? `<span class="chip chip-warn">Pre-release</span>` : "") +
          (item.draft ? `<span class="chip">Draft</span>` : "") +
          diffChip +
          `</div>` +
          `<div class="release-meta-line">` +
          `<span title="${esc(fmtDateTime(item.publishedAt))}">发布于 ${esc(fmtRelativeTime(item.publishedAt))}${item.publishedAt ? `（${esc(fmtDateTime(item.publishedAt))}）` : ""}</span>` +
          `<span>·</span>` +
          `<span class="mono">目标 ${esc(channel)}/windows/x86_64</span>` +
          `</div>` +
          `</div>` +
          `<div class="btn-group">` +
          (item.htmlUrl && /^https?:\/\//i.test(item.htmlUrl)
            ? `<a class="icon-btn" style="width:27px;height:27px" href="${esc(item.htmlUrl)}" target="_blank" rel="noopener noreferrer" title="在 GitHub 查看"><svg class="ic"><use href="#ic-external"/></svg></a>`
            : "") +
          `<button type="button" class="btn btn-outline btn-xs" data-action="gh-sync-custom" data-tag="${esc(item.tagName)}" ${!item.ready || syncRunning ? "disabled" : ""}><svg class="ic"><use href="#ic-edit"/></svg><span>改说明同步</span></button>` +
          `<button type="button" class="btn ${isSameOrOlder ? "btn-outline" : "btn-primary"} btn-xs" data-action="gh-sync-now" data-tag="${esc(item.tagName)}" ${!item.ready || syncRunning ? "disabled" : ""}><svg class="ic"><use href="#ic-zap"/></svg><span>${isThisSyncing ? "同步中..." : isSameOrOlder ? "覆盖发布" : "一键发布"}</span></button>` +
          `</div>` +
          `</div>` +
          `<div class="release-body">` +
          assetsHtml +
          `<div class="gh-notes-wrap md-preview">${renderMarkdown(item.body)}</div>` +
          `</div>` +
          `</article>`
        );
      })
      .join("");
  }

  async function fetchGitHubReleases(source = "auto") {
    if (state.ghLoading) return;
    const repo = $("ghRepoInput").value.trim() || state.info?.githubRepo || "boooomkoko/BoomFlow";
    const proxyPrefix = $("ghProxyInput").value.trim();
    localStorage.setItem(GH_PROXY_KEY, proxyPrefix);

    state.ghLoading = true;
    state.ghError = "";
    state.ghWarning = "";
    $("ghFetchBtn").disabled = true;
    $("ghFetchLatestBtn").disabled = true;
    $("ghFetchIcon").classList.add("spin");
    renderGitHubReleasesList();

    try {
      const params = new URLSearchParams({ repo, limit: "10", source });
      if (proxyPrefix) params.set("proxyPrefix", proxyPrefix);
      const data = await api(`/api/admin/github/releases?${params.toString()}`);
      state.ghLoadedOnce = true;
      state.ghRepo = data.repo || repo;
      state.ghSource = data.source || source;
      state.ghWarning = data.warning || "";
      state.ghReleases = Array.isArray(data.releases) ? data.releases : [];
      addLog(`已读取 GitHub Releases：${state.ghRepo}（${state.ghReleases.length} 条，来源 ${state.ghSource}）`, "success");
    } catch (err) {
      const detail = err.detail ? `${err.message}：${err.detail}` : err.message;
      state.ghError = detail;
      addLog(`读取 GitHub Releases 失败：${detail}`, "error");
      toast(`读取失败：${err.message}`, "error");
    } finally {
      state.ghLoading = false;
      $("ghFetchBtn").disabled = false;
      $("ghFetchLatestBtn").disabled = false;
      $("ghFetchIcon").classList.remove("spin");
      renderGitHubView();
    }
  }

  function findGitHubRelease(tag) {
    return state.ghReleases.find((item) => item.tagName === tag);
  }

  function requestGitHubQuickSync(item) {
    const channel = resolveTargetChannelForGitHub(item);
    const live = findRelease(channel, "windows", "x86_64");
    const cmp = live ? compareSemverCore(item.version, live.version) : 1;
    if (live && cmp <= 0) {
      const relation = cmp === 0 ? "与当前线上版本相同" : `低于当前线上版本 v${live.version}`;
      openModal({
        title: `确认覆盖发布 ${item.tagName}`,
        subtitle: `${channel}/windows/x86_64`,
        bodyEl:
          `<p style="font-size:13px;color:var(--fg-secondary)">所选 GitHub Release（<strong class="mono">v${esc(item.version)}</strong>）${esc(relation)}，确定仍要由服务端重新下载并覆盖线上通道吗？</p>`,
        footerButtons: [
          { label: "取消", className: "btn btn-outline btn-sm", onClick: () => closeModal() },
          {
            label: "确认覆盖发布",
            className: "btn btn-primary btn-sm",
            onClick: () => {
              closeModal();
              startGitHubSync({ item, channel, notes: null });
            },
          },
        ],
      });
      return;
    }
    startGitHubSync({ item, channel, notes: null });
  }

  function openGitHubCustomSyncModal(item) {
    const defaultChannel = resolveTargetChannelForGitHub(item);
    const wrap = document.createElement("div");
    wrap.className = "stack-md";
    wrap.innerHTML =
      `<div class="field">` +
      `<label for="ghModalChannelTrigger">目标通道</label>` +
      `<div id="ghModalChannelMount"></div>` +
      `</div>` +
      `<div class="field">` +
      `<div class="field-head">` +
      `<label for="ghModalNotes">更新日志 (Markdown)</label>` +
      `<div class="segmented segmented-xs" id="ghModalNotesSeg">` +
      `<button type="button" class="seg-btn active" data-mode="edit">编辑</button>` +
      `<button type="button" class="seg-btn" data-mode="preview">预览</button>` +
      `</div>` +
      `</div>` +
      `<textarea id="ghModalNotes" class="textarea mono" rows="8"></textarea>` +
      `<div id="ghModalNotesPreview" class="md-preview hidden" style="max-height:220px;overflow-y:auto"></div>` +
      `</div>`;

    const channelCtrl = mountCustomSelect(wrap.querySelector("#ghModalChannelMount"), {
      triggerId: "ghModalChannelTrigger",
      value: defaultChannel,
      options: [
        { value: "stable", label: "stable", hint: "正式通道" },
        { value: "beta", label: "beta", hint: "预览通道" },
      ],
    });
    const textarea = wrap.querySelector("#ghModalNotes");
    const preview = wrap.querySelector("#ghModalNotesPreview");
    textarea.value = item.body || "";

    wrap.querySelector("#ghModalNotesSeg").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-mode]");
      if (!btn) return;
      const isPreview = btn.dataset.mode === "preview";
      wrap.querySelectorAll("#ghModalNotesSeg .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      textarea.classList.toggle("hidden", isPreview);
      preview.classList.toggle("hidden", !isPreview);
      if (isPreview) preview.innerHTML = renderMarkdown(textarea.value);
    });

    openModal({
      title: `同步并发布 ${item.tagName}`,
      subtitle: `${state.ghRepo} · ${item.artifactName || ""}`,
      bodyEl: wrap,
      footerButtons: [
        { label: "取消", className: "btn btn-outline btn-sm", onClick: () => closeModal() },
        {
          label: "开始同步发布",
          className: "btn btn-primary btn-sm",
          onClick: () => {
            const channel = channelCtrl.getValue();
            const notes = textarea.value.trim();
            closeModal();
            startGitHubSync({ item, channel, notes });
          },
        },
      ],
    });
  }

  async function startGitHubSync({ item, channel, notes }) {
    const repo = $("ghRepoInput").value.trim() || state.ghRepo;
    const proxyPrefix = $("ghProxyInput").value.trim();
    localStorage.setItem(GH_PROXY_KEY, proxyPrefix);

    const payload = {
      repo,
      tag: item.tagName,
      channel,
      platform: "windows",
      arch: "x86_64",
      source: item.source === "latest.json" ? "latest_json" : "auto",
    };
    if (proxyPrefix) payload.proxyPrefix = proxyPrefix;
    if (notes !== null && notes !== undefined) payload.notes = notes;

    try {
      const res = await api("/api/admin/github/sync", { method: "POST", body: payload });
      state.ghJob = res.job || null;
      addLog(`已启动 GitHub 同步：${repo} ${item.tagName} -> ${channel}/windows/x86_64`, "info");
      toast(`开始在服务端拉取 ${item.tagName}...`, "info");
      renderGitHubView();
      startGitHubPoll();
    } catch (err) {
      addLog(`启动同步失败：${err.message}`, "error");
      toast(`启动同步失败：${err.message}`, "error");
    }
  }

  async function pollGitHubSyncStatus(initialCheck = false) {
    if (!state.authenticated) {
      stopGitHubPoll();
      return;
    }
    try {
      const res = await api("/api/admin/github/sync/status", { skipAuthReset: initialCheck });
      const prevState = state.ghJob?.state;
      const job = res?.job || null;
      state.ghJob = job;

      if (job?.state === "running") {
        startGitHubPoll();
      } else {
        stopGitHubPoll();
        if (job && prevState === "running" && job.id !== state.ghLastFinishedJobId) {
          state.ghLastFinishedJobId = job.id;
          if (job.state === "succeeded") {
            addLog(job.message || `已同步发布 v${job.version}`, "success");
            toast(job.message || `已发布 v${job.version}`, "success");
            await loadAllData({ silent: true });
          } else if (job.state === "failed") {
            addLog(`GitHub 同步失败：${job.error || job.message}`, "error");
            toast(`同步失败：${job.error || job.message}`, "error");
          } else if (job.state === "canceled") {
            addLog("GitHub 同步任务已取消", "info");
            toast("已取消同步", "info");
          }
        } else if (initialCheck && job && job.state !== "running") {
          state.ghLastFinishedJobId = job.id;
        }
      }
      renderGitHubSyncBanner();
      if (prevState !== job?.state) {
        renderGitHubReleasesList();
      }
    } catch {
      if (!initialCheck) stopGitHubPoll();
    }
  }

  function startGitHubPoll() {
    if (state.ghPollTimer) return;
    state.ghPollTimer = window.setInterval(() => {
      pollGitHubSyncStatus(false);
    }, 500);
  }

  function stopGitHubPoll() {
    if (state.ghPollTimer) {
      window.clearInterval(state.ghPollTimer);
      state.ghPollTimer = null;
    }
  }

  async function cancelGitHubSync() {
    try {
      const res = await api("/api/admin/github/sync/cancel", { method: "POST" });
      if (res?.job) state.ghJob = res.job;
      renderGitHubSyncBanner();
    } catch (err) {
      toast(`取消失败：${err.message}`, "error");
    }
  }

  /* ── Publish View ── */
  function setPreset(preset, updateFields = true) {
    state.preset = preset === "resource" ? "resource" : "desktop";
    document.querySelectorAll("#presetSegmented .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.preset === state.preset);
    });
    if (updateFields) {
      if (state.preset === "resource") {
        $("pubPlatform").value = "resources-win32";
        $("pubArch").value = "x64";
      } else {
        $("pubPlatform").value = "windows";
        $("pubArch").value = "x86_64";
      }
    }
    $("dropzoneHint").innerHTML =
      state.preset === "resource"
        ? "资源包需上传 <code>latest.yml</code> 及其中引用的全部产物文件"
        : "桌面端需配对上传 <code>*-setup.exe</code> 与 <code>.sig</code>；可顺带拖入 <code>.md</code> 自动填充更新日志";
    renderPublishHelpers();
  }

  function prefillPublishFromRelease(release) {
    const isResource = (release.kind || "resource") !== "app";
    setPreset(isResource ? "resource" : "desktop", false);
    $("pubChannel").value = release.channel;
    $("pubPlatform").value = release.platform;
    $("pubArch").value = release.arch;
    $("pubVersion").value = incrementPatch(release.version);
    switchView("publish");
    toast(`已填充目标 ${releaseKey(release)}，建议版本 v${$("pubVersion").value}`, "info");
  }

  function classifyFile(name) {
    const lower = name.toLowerCase();
    if (lower === "latest.yml") return { role: "清单", cls: "chip-ok" };
    if (lower.endsWith(".sig")) return { role: "签名", cls: "chip-ok" };
    if (lower.endsWith(".nsis.zip") || lower.endsWith(".msi.zip") || lower.endsWith("-setup.exe") || lower.endsWith(".exe")) {
      return { role: "安装包", cls: "chip-ink" };
    }
    return { role: "附件", cls: "" };
  }

  async function addIncomingFiles(fileList) {
    if (state.uploading) return;
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;

    let addedCount = 0;
    for (const file of incoming) {
      if (file.name.toLowerCase().endsWith(".md") && incoming.length >= 1) {
        try {
          const text = (await file.text()).replace(/\r\n/g, "\n").trim();
          $("pubNotes").value = text;
          if (state.notesMode === "preview") {
            $("pubNotesPreview").innerHTML = renderMarkdown(text);
          }
          const mdVer = extractVersionFromFilename(file.name);
          if (mdVer && !$("pubVersion").value.trim()) {
            $("pubVersion").value = mdVer;
          }
          addLog(`已从 ${file.name} 导入更新日志`, "info");
          toast(`已导入更新日志：${file.name}`, "info");
        } catch {
          toast(`读取 ${file.name} 失败`, "error");
        }
        continue;
      }

      const entry = {
        id: `${file.name}:${file.size}:${file.lastModified}`,
        file,
        status: "pending",
        statusLabel: "待上传",
        progress: 0,
        detail: fmtBytes(file.size),
      };
      const existingIdx = state.queue.findIndex(
        (item) => item.file.name.toLowerCase() === file.name.toLowerCase()
      );
      if (existingIdx >= 0) {
        state.queue[existingIdx] = entry;
      } else {
        state.queue.push(entry);
      }
      addedCount += 1;
    }

    if (addedCount > 0) {
      await autoInspectQueue();
    }
    renderFileQueue();
    renderPublishHelpers();
  }

  async function autoInspectQueue() {
    const names = state.queue.map((item) => item.file.name.toLowerCase());
    if (names.includes("latest.yml")) {
      if (state.preset !== "resource") {
        setPreset("resource", true);
        addLog("检测到 latest.yml，已自动切换为资源包目标 (resources-win32/x64)", "info");
      }
      const ymlItem = state.queue.find((item) => item.file.name.toLowerCase() === "latest.yml");
      if (ymlItem) {
        try {
          const text = await ymlItem.file.text();
          const match = text.match(/^version:\s*(.+)$/m);
          if (match) {
            $("pubVersion").value = match[1].trim().replace(/['"]/g, "");
          }
        } catch {
          // ignore
        }
      }
      return;
    }

    const hasDesktop = names.some(
      (n) => n.endsWith("-setup.exe") || n.endsWith(".exe") || n.endsWith(".nsis.zip") || n.endsWith(".msi.zip") || n.endsWith(".sig")
    );
    if (hasDesktop && state.preset !== "desktop") {
      setPreset("desktop", true);
      addLog("检测到桌面端产物，已自动切换为 windows/x86_64", "info");
    }

    for (const item of state.queue) {
      const detected = extractVersionFromFilename(item.file.name);
      if (detected) {
        $("pubVersion").value = detected;
        break;
      }
    }
  }

  function renderFileQueue() {
    const container = $("fileQueue");
    $("clearFilesBtn").classList.toggle("hidden", state.queue.length === 0 || state.uploading);
    if (!state.queue.length) {
      container.innerHTML = "";
      return;
    }
    container.innerHTML = state.queue
      .map((item, idx) => {
        const tag = classifyFile(item.file.name);
        const statusChipCls =
          item.status === "done"
            ? "chip-ok"
            : item.status === "error"
              ? "chip-err"
              : item.status === "hashing" || item.status === "uploading"
                ? "chip-warn"
                : "";
        const barCls = item.status === "done" ? "done" : item.status === "error" ? "error" : "";
        const showBar = item.status !== "pending";
        return (
          `<div class="file-row" data-queue-idx="${idx}">` +
          `<div class="file-row-top">` +
          `<div class="file-row-info truncate">` +
          `<span class="chip ${tag.cls}">${esc(tag.role)}</span>` +
          `<span class="mono truncate" title="${esc(item.file.name)}">${esc(item.file.name)}</span>` +
          `</div>` +
          `<div class="file-row-meta">` +
          `<span class="mono">${esc(item.detail)}</span>` +
          `<span class="chip ${statusChipCls}">${esc(item.statusLabel)}</span>` +
          (!state.uploading
            ? `<button type="button" class="icon-btn" style="width:24px;height:24px" data-action="remove-file" data-idx="${idx}" aria-label="移除文件"><svg class="ic"><use href="#ic-x"/></svg></button>`
            : "") +
          `</div>` +
          `</div>` +
          (showBar
            ? `<div class="progress-track"><div class="progress-bar ${barCls}" style="width:${item.progress}%"></div></div>`
            : "") +
          `</div>`
        );
      })
      .join("");
  }

  function evaluatePublishChecks() {
    const ch = $("pubChannel").value.trim();
    const pl = $("pubPlatform").value.trim();
    const ar = $("pubArch").value.trim();
    const ver = $("pubVersion").value.trim();
    const names = state.queue.map((item) => item.file.name);
    const lowerSet = new Set(names.map((n) => n.toLowerCase()));
    const maxSize = Number(state.info?.maxUploadSize || 0);
    const oversized = maxSize > 0 ? state.queue.find((item) => item.file.size > maxSize) : null;
    const cryptoOk = Boolean(window.crypto && window.crypto.subtle);

    let pairOk = false;
    let pairDetail = "尚未选择产物文件";
    if (state.preset === "desktop") {
      const sigFiles = names.filter((n) => n.toLowerCase().endsWith(".sig"));
      const matchedSig = sigFiles.find((sig) => lowerSet.has(sig.slice(0, -4).toLowerCase()));
      if (matchedSig) {
        pairOk = true;
        pairDetail = `${matchedSig.slice(0, -4)} + .sig`;
      } else if (names.length > 0) {
        pairDetail = "缺少同名配对的安装包或 .sig 签名文件";
      }
    } else if (lowerSet.has("latest.yml") && names.length >= 2) {
      pairOk = true;
      pairDetail = `latest.yml 及 ${names.length - 1} 个附件`;
    } else if (names.length > 0) {
      pairDetail = "需同时包含 latest.yml 与对应产物文件";
    }

    const existing = findRelease(ch, pl, ar);
    const targetOk = isValidIdentifier(ch) && isValidIdentifier(pl) && isValidIdentifier(ar);
    const verOk = isValidVersion(ver);

    return {
      ready: cryptoOk && targetOk && verOk && pairOk && !oversized,
      existing,
      items: [
        {
          ok: cryptoOk,
          label: "浏览器 SHA-256 能力",
          detail: cryptoOk ? "Web Crypto API 可用" : "请通过 HTTPS 或 localhost 访问",
        },
        {
          ok: targetOk,
          label: "目标通道配置",
          detail: targetOk ? `${ch}/${pl}/${ar}` : "请填写合法的 channel / platform / arch",
        },
        {
          ok: verOk,
          label: "发布版本号",
          detail: verOk
            ? existing
              ? `v${ver}（将覆盖线上 v${existing.version}）`
              : `v${ver}`
            : "例如 0.3.9",
        },
        {
          ok: pairOk,
          label: state.preset === "desktop" ? "安装包与签名配对" : "资源清单与产物",
          detail: pairDetail,
        },
        ...(oversized
          ? [
              {
                ok: false,
                label: "文件大小限制",
                detail: `${oversized.file.name} 超过上限 ${fmtBytes(maxSize)}`,
              },
            ]
          : []),
        {
          ok: Boolean($("pubNotes").value.trim()),
          optional: true,
          label: "更新日志（可选）",
          detail: $("pubNotes").value.trim()
            ? `已填写 ${$("pubNotes").value.trim().length} 字`
            : "可留空，发布后也可随时在线编辑",
        },
      ],
    };
  }

  function renderPublishHelpers() {
    const cryptoOk = Boolean(window.crypto && window.crypto.subtle);
    $("cryptoWarning").classList.toggle("hidden", cryptoOk);

    const check = evaluatePublishChecks();
    $("publishChecklist").innerHTML = check.items
      .map((item) => {
        const cls = item.ok ? "ok" : item.optional ? "" : "warn";
        const icon = item.ok ? "#ic-check" : "#ic-alert";
        return (
          `<li class="check-item">` +
          `<span class="check-badge ${cls}">${item.ok || !item.optional ? `<svg class="ic"><use href="${icon}"/></svg>` : ""}</span>` +
          `<div style="min-width:0">` +
          `<div>${esc(item.label)}</div>` +
          `<span class="check-detail mono">${esc(item.detail)}</span>` +
          `</div>` +
          `</li>`
        );
      })
      .join("");

    $("fillCurrentNotesBtn").classList.toggle("hidden", !(check.existing && check.existing.notes));
    $("publishSubmitBtn").disabled = state.uploading || !check.ready;
    $("cancelUploadBtn").classList.toggle("hidden", !state.uploading);
    $("navUploadDot").classList.toggle("hidden", !state.uploading);

    const ch = $("pubChannel").value.trim() || "stable";
    const pl = $("pubPlatform").value.trim() || "windows";
    const ar = $("pubArch").value.trim() || "x86_64";
    const ver = $("pubVersion").value.trim() || "0.3.9";
    $("cliSnippet").textContent =
      `cd Frontend\n` +
      `$env:BOOMFLOW_OTA_SERVER_URL="${baseOrigin()}"\n` +
      `$env:BOOMFLOW_OTA_ADMIN_TOKEN="<OTA_ADMIN_TOKEN>"\n` +
      `npm.cmd run publish:desktop-ota -- \\\n` +
      `  --channel ${ch} --platform ${pl} --arch ${ar} \\\n` +
      `  --version ${ver} \\\n` +
      `  --notes-file ../docs/releases/v${ver}.md`;
  }

  async function sha256Hex(buffer) {
    const digest = await window.crypto.subtle.digest("SHA-256", buffer);
    const bytes = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
  }

  function parseExpectedOffset(detail) {
    const match = String(detail || "").match(/expected=(\d+)/);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function setUploadSummary(visible, text = "", pct = 0) {
    $("uploadSummaryBar").classList.toggle("hidden", !visible);
    if (visible) {
      $("uploadSummaryText").textContent = text;
      $("uploadSummaryPct").textContent = `${Math.round(pct)}%`;
      $("uploadSummaryFill").style.width = `${Math.min(100, Math.max(0, pct))}%`;
    }
  }

  async function uploadQueueItem(item, meta, totalAllBytes, completedBeforeBytes, signal) {
    const file = item.file;
    item.status = "hashing";
    item.statusLabel = "计算 SHA-256";
    item.progress = 0;
    renderFileQueue();

    const fullBuffer = await file.arrayBuffer();
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const fileHash = await sha256Hex(fullBuffer);

    const init = await api("/api/admin/uploads/init", {
      method: "POST",
      signal,
      body: {
        channel: meta.channel,
        platform: meta.platform,
        arch: meta.arch,
        version: meta.version,
        filename: file.name,
        size: file.size,
        sha256: fileHash,
      },
    });

    const uploadId = init.uploadId;
    const chunkSize = Number(init.chunkSize) > 0 ? Number(init.chunkSize) : 4 * 1024 * 1024;
    let offset = Number(init.offset) > 0 ? Number(init.offset) : 0;
    const startedAt = performance.now();
    const initialOffset = offset;

    item.status = "uploading";
    item.statusLabel = offset > 0 ? "断点续传中" : "上传中";
    if (offset > 0) {
      addLog(`${file.name} 命中服务端缓存，从 ${fmtBytes(offset)} 处续传`, "info");
    }

    while (offset < file.size) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const end = Math.min(offset + chunkSize, file.size) - 1;
      const chunk = fullBuffer.slice(offset, end + 1);
      const chunkHash = await sha256Hex(chunk);

      const res = await fetch(`/api/admin/uploads/${encodeURIComponent(uploadId)}`, {
        method: "PUT",
        signal,
        headers: {
          Authorization: `Bearer ${state.token}`,
          "Content-Range": `bytes ${offset}-${end}/${file.size}`,
          "X-Chunk-SHA256": chunkHash,
          "Content-Type": "application/octet-stream",
        },
        body: chunk,
      });

      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409 && payload?.error?.code === "OFFSET_MISMATCH") {
          const expected = parseExpectedOffset(payload?.error?.detail);
          if (expected !== null) {
            offset = expected;
            continue;
          }
        }
        throw new Error(payload?.error?.message || `分片上传失败 (HTTP ${res.status})`);
      }

      const nextOffset = Number(payload?.offset);
      offset = Number.isFinite(nextOffset) && nextOffset > offset ? nextOffset : end + 1;
      const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
      const speed = (offset - initialOffset) / elapsedSec;
      const filePct = file.size > 0 ? (offset / file.size) * 100 : 100;
      const overallPct = totalAllBytes > 0 ? ((completedBeforeBytes + offset) / totalAllBytes) * 100 : 100;

      item.progress = Math.min(100, Math.round(filePct));
      item.statusLabel = "上传中";
      item.detail = `${fmtBytes(offset)} / ${fmtBytes(file.size)} · ${fmtBytes(speed)}/s`;
      renderFileQueue();
      setUploadSummary(true, `正在上传 ${file.name}...`, overallPct);
    }

    await api(`/api/admin/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      signal,
    });
    item.status = "done";
    item.statusLabel = "已上传";
    item.progress = 100;
    item.detail = fmtBytes(file.size);
    renderFileQueue();
    return uploadId;
  }

  async function submitPublish() {
    if (state.uploading) return;
    const check = evaluatePublishChecks();
    if (!check.ready) {
      toast("请先完成右侧「发布前检查」中的必填项", "warn");
      return;
    }

    const meta = {
      channel: $("pubChannel").value.trim(),
      platform: $("pubPlatform").value.trim(),
      arch: $("pubArch").value.trim(),
      version: $("pubVersion").value.trim(),
      notes: $("pubNotes").value.trim(),
    };

    const controller = new AbortController();
    state.uploadAbort = controller;
    state.uploading = true;
    renderFileQueue();
    renderPublishHelpers();

    const totalBytes = state.queue.reduce((sum, item) => sum + item.file.size, 0);
    let uploadedBefore = 0;
    let activeItem = null;

    try {
      const uploadIds = [];
      for (const item of state.queue) {
        activeItem = item;
        setUploadSummary(
          true,
          `准备校验 ${item.file.name}...`,
          totalBytes > 0 ? (uploadedBefore / totalBytes) * 100 : 0
        );
        addLog(`开始上传 ${item.file.name} (${fmtBytes(item.file.size)})`, "info");
        const uid = await uploadQueueItem(item, meta, totalBytes, uploadedBefore, controller.signal);
        uploadIds.push(uid);
        uploadedBefore += item.file.size;
        addLog(`上传完成 ${item.file.name}`, "success");
      }

      setUploadSummary(true, "正在原子切换线上发布目录...", 100);
      const published = await api("/api/admin/releases/publish", {
        method: "POST",
        signal: controller.signal,
        body: {
          channel: meta.channel,
          platform: meta.platform,
          arch: meta.arch,
          version: meta.version,
          notes: meta.notes,
          uploadIds,
        },
      });

      const key = `${published.channel}/${published.platform}/${published.arch}`;
      addLog(`发布成功：v${published.version} -> ${key}`, "success");
      toast(`已发布 v${published.version} 到 ${key}`, "success");

      state.queue = [];
      $("fileInput").value = "";
      $("pubVersion").value = "";
      $("pubNotes").value = "";
      $("pubNotesPreview").innerHTML = "";
      setUploadSummary(false);

      state.uploading = false;
      state.uploadAbort = null;
      await loadAllData({ silent: true });
      switchView("releases");
    } catch (err) {
      if (err.name === "AbortError") {
        if (activeItem && activeItem.status !== "done") {
          activeItem.status = "pending";
          activeItem.statusLabel = "已取消";
          activeItem.detail = fmtBytes(activeItem.file.size);
        }
        addLog("已手动取消上传（再次提交时已传分片将尝试续传）", "info");
        toast("已取消上传", "info");
      } else {
        if (activeItem) {
          activeItem.status = "error";
          activeItem.statusLabel = "失败";
        }
        addLog(`发布失败：${err.message}`, "error");
        toast(`发布失败：${err.message}`, "error");
      }
      setUploadSummary(false);
    } finally {
      state.uploading = false;
      state.uploadAbort = null;
      renderFileQueue();
      renderPublishHelpers();
    }
  }

  /* ── Inspector View ── */
  function prefillProbe(release, navigate = true) {
    $("probeChannel").value = release.channel;
    $("probePlatform").value = release.platform;
    $("probeArch").value = release.arch;
    const match = String(release.version || "").match(/^(.+?)(\d+)$/);
    if (match && Number(match[2]) > 0) {
      $("probeVersion").value = `${match[1]}${Number(match[2]) - 1}`;
    } else {
      $("probeVersion").value = "0.0.1";
    }
    updateProbePreview();
    if (navigate) {
      switchView("inspector");
      runProbe();
    }
  }

  function buildProbePath() {
    const ch = encodeURIComponent($("probeChannel").value.trim() || "stable");
    const pl = encodeURIComponent($("probePlatform").value.trim() || "windows");
    const ar = encodeURIComponent($("probeArch").value.trim() || "x86_64");
    const ver = encodeURIComponent($("probeVersion").value.trim() || "0.0.1");
    return `/ota/${ch}/${pl}/${ar}/${ver}`;
  }

  function updateProbePreview() {
    $("probeUrlPreview").textContent = `${baseOrigin()}${buildProbePath()}`;
  }

  async function runProbe() {
    const path = buildProbePath();
    const box = $("probeResult");
    const btn = $("runProbeBtn");
    btn.disabled = true;
    box.className = "probe-result empty-inline";
    box.textContent = "请求中...";

    const startedAt = performance.now();
    try {
      const res = await fetch(path, { cache: "no-store" });
      const latency = Math.max(1, Math.round(performance.now() - startedAt));
      const cacheControl = res.headers.get("Cache-Control") || "未设置";
      const contentType = res.headers.get("Content-Type") || "—";

      let statusChip = `<span class="chip chip-err mono">HTTP ${res.status}</span>`;
      let meaning = "异常响应";
      if (res.status === 200) {
        statusChip = `<span class="chip chip-ok mono">HTTP 200 OK</span>`;
        meaning = "发现可用更新";
      } else if (res.status === 204) {
        statusChip = `<span class="chip mono">HTTP 204 No Content</span>`;
        meaning = "当前已是最新版本";
      } else if (res.status === 404) {
        statusChip = `<span class="chip chip-warn mono">HTTP 404 Not Found</span>`;
        meaning = "该通道尚未发布应用更新";
      }

      let bodyText = "(无响应体)";
      if (res.status !== 204) {
        const raw = await res.text();
        if (raw) {
          try {
            bodyText = JSON.stringify(JSON.parse(raw), null, 2);
          } catch {
            bodyText = raw;
          }
        }
      }

      box.className = "probe-result";
      box.innerHTML =
        `<div class="probe-meta-bar">` +
        `<div class="btn-group">${statusChip}<span>${esc(meaning)}</span></div>` +
        `<div class="btn-group mono muted text-xs">` +
        `<span>${latency} ms</span>` +
        `<span>·</span>` +
        `<span>Cache-Control: ${esc(cacheControl)}</span>` +
        `</div>` +
        `</div>` +
        `<pre class="probe-body">${esc(bodyText)}</pre>`;
      if (contentType && res.status !== 204) {
        addLog(`接口调试 ${path} -> HTTP ${res.status} (${latency} ms, ${contentType})`, res.ok ? "success" : "info");
      } else {
        addLog(`接口调试 ${path} -> HTTP ${res.status} (${latency} ms)`, "info");
      }
    } catch (err) {
      box.className = "probe-result empty-inline";
      box.innerHTML = `<span style="color:var(--err-fg)">请求失败：${esc(err.message)}</span>`;
      addLog(`接口调试失败 ${path}：${err.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  }

  function renderInspectorInfo() {
    const info = state.info;
    const cdnDomains = Array.isArray(info?.cdnDomains) ? info.cdnDomains : state.cdnDomains || [];
    const cdnReleaseCount = Number(info?.cdnReleaseCount ?? state.cdnReleaseCount ?? 0);
    const totalReleases = Number(info?.releaseCount ?? state.releases.length ?? 0);
    const cdnStatusSummary =
      cdnReleaseCount > 0 || cdnDomains.length > 0
        ? `已启用 · ${cdnReleaseCount}/${totalReleases} 通道走外部 CDN（${cdnDomains.map(extractHost).join(", ")}）`
        : "未启用（全部走本机源站直出）";
    const checkedEntries = Object.values(state.cdnCheck.byKey || {});
    let cdnCheckSummary = cdnReleaseCount > 0 ? "尚未检测（点击右上角「检测 CDN」）" : "—";
    if (state.cdnCheck.loading) {
      cdnCheckSummary = "检测中...";
    } else if (checkedEntries.length > 0) {
      const okCount = checkedEntries.filter((x) => x.ok).length;
      const avgMs = Math.round(
        checkedEntries.reduce((sum, x) => sum + Number(x.latencyMs || 0), 0) / checkedEntries.length
      );
      const cacheHint = checkedEntries.map((x) => x.cacheStatus).find(Boolean);
      cdnCheckSummary =
        okCount === checkedEntries.length
          ? `正常（${okCount}/${checkedEntries.length} · ${avgMs} ms${cacheHint ? ` · ${cacheHint}` : ""}）`
          : `异常（${okCount}/${checkedEntries.length} 正常）`;
    }
    const localBytes = Number(info?.localArtifactBytes ?? state.localArtifactBytes ?? 0);
    const cdnBytes = Number(info?.cdnArtifactBytes ?? state.cdnArtifactBytes ?? 0);
    const rows = [
      ["公网访问域名", info?.publicBaseUrl || "—"],
      ["默认下载域名", info?.downloadBaseUrl || "—"],
      ["CDN 分发状态", cdnStatusSummary],
      ["CDN 连通性", cdnCheckSummary],
      ["GitHub 默认仓库", info?.githubRepo || "—"],
      ["GitHub Token", info?.githubTokenConfigured ? "已配置" : "未配置（匿名限额）"],
      ["当前页面来源", window.location.origin],
      ["上传分片大小", info ? fmtBytes(info.chunkSize) : "—"],
      ["单文件大小上限", info ? fmtBytes(info.maxUploadSize) : "—"],
      ["线上通道数量", info ? `${info.releaseCount} 个` : "—"],
      ["产物总占用", info ? `${fmtBytes(info.totalArtifactBytes)}（CDN ${fmtBytes(cdnBytes)} / 本机 ${fmtBytes(localBytes)}）` : "—"],
      ["未完成上传会话", info ? `${info.pendingUploadCount} 个` : "—"],
      ["服务端时间", info ? fmtDateTime(info.serverTime) : "—"],
    ];
    $("serverInfoList").innerHTML = rows
      .map(
        ([k, v]) =>
          `<div class="kv-row"><dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd></div>`
      )
      .join("");
  }

  /* ── Telemetry View ── */
  function countExcludeBucket(rows, excluded) {
    return (rows || [])
      .filter((row) => String(row.name || "").toLowerCase() !== excluded.toLowerCase())
      .reduce((sum, row) => sum + Number(row.count || 0), 0);
  }

  function countMatchBucket(rows, expected) {
    return (rows || [])
      .filter((row) => String(row.name || "").toLowerCase() === expected.toLowerCase())
      .reduce((sum, row) => sum + Number(row.count || 0), 0);
  }

  function formatBucketLabel(raw) {
    const val = String(raw || "").trim();
    if (!val || val.toLowerCase() === "unknown") return "未识别";
    return val;
  }

  function renderDistCard(title, rows, opts = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const limit = Number(opts.limit || 6);
    const total = list.reduce((sum, r) => sum + Number(r.count || 0), 0);

    const displayRows = list.slice(0, limit).map((row) => ({
      name: formatBucketLabel(row.name),
      rawName: String(row.name || ""),
      count: Number(row.count || 0),
      isMuted: !row.name || String(row.name).toLowerCase() === "unknown" || row.name === "未识别",
    }));

    if (list.length > limit) {
      const rest = list.slice(limit);
      const restCount = rest.reduce((sum, r) => sum + Number(r.count || 0), 0);
      if (restCount > 0) {
        displayRows.push({
          name: `其他 (${rest.length} 项)`,
          rawName: rest.map((r) => `${formatBucketLabel(r.name)}: ${r.count}`).join(" / "),
          count: restCount,
          isMuted: true,
        });
      }
    }

    const max = displayRows.reduce((m, r) => Math.max(m, r.count), 0);
    const inner = !displayRows.length
      ? '<div class="muted text-xs">暂无数据</div>'
      : `<div class="dist-rows">` +
        displayRows
          .map((row) => {
            const pctWidth = max > 0 ? Math.max(4, Math.round((row.count / max) * 100)) : 0;
            const share = total > 0 ? Math.round((row.count / total) * 100) : 0;
            return (
              `<div class="dist-row">` +
              `<div class="dist-row-head">` +
              `<span class="mono truncate${row.isMuted ? " muted" : ""}" title="${esc(row.rawName || row.name)}">${esc(row.name)}</span>` +
              `<span class="mono muted" style="flex-shrink:0">${fmtNumber(row.count)} <span style="opacity:.7">(${share}%)</span></span>` +
              `</div>` +
              `<div class="dist-bar-track"><div class="dist-bar-fill${row.isMuted ? " dist-bar-fill-muted" : ""}" style="width:${pctWidth}%"></div></div>` +
              `</div>`
            );
          })
          .join("") +
        `</div>`;

    const meta = opts.meta || `${list.length} 项`;
    return (
      `<div class="dist-card">` +
      `<div class="dist-title"><span>${esc(title)}</span><span class="mono muted text-xs">${esc(meta)}</span></div>` +
      inner +
      `</div>`
    );
  }

  function renderDailyNewCard(points) {
    const list = Array.isArray(points) ? points : [];
    const total = list.reduce((sum, p) => sum + Number(p.newCount || 0), 0);
    const max = list.reduce((m, p) => Math.max(m, Number(p.newCount || 0)), 0);

    if (!list.length) {
      return (
        `<div class="dist-card">` +
        `<div class="dist-title"><span>近 14 日新增</span><span class="mono muted text-xs">0</span></div>` +
        `<div class="muted text-xs">暂无数据</div>` +
        `</div>`
      );
    }

    const fmtShortDate = (isoDay) => String(isoDay || "").slice(5);
    const firstDate = fmtShortDate(list[0]?.date);
    const midDate = fmtShortDate(list[Math.floor(list.length / 2)]?.date);
    const lastDate = fmtShortDate(list[list.length - 1]?.date);

    const cols = list
      .map((p) => {
        const count = Number(p.newCount || 0);
        const hPct = count > 0 && max > 0 ? Math.max(8, Math.round((count / max) * 100)) : 0;
        const tip = `${p.date}：新增 ${count}`;
        return (
          `<div class="trend-col" title="${esc(tip)}">` +
          `<span class="trend-val mono">${count > 0 ? fmtNumber(count) : ""}</span>` +
          `<div class="trend-bar${count === 0 ? " trend-bar-zero" : ""}" style="height:${hPct}%"></div>` +
          `</div>`
        );
      })
      .join("");

    return (
      `<div class="dist-card">` +
      `<div class="dist-title"><span>近 14 日新增安装</span><span class="mono muted text-xs">共 ${fmtNumber(total)}</span></div>` +
      `<div class="trend-chart">` +
      `<div class="trend-bars">${cols}</div>` +
      `<div class="trend-axis mono"><span>${esc(firstDate)}</span><span>${esc(midDate)}</span><span>${esc(lastDate)}</span></div>` +
      `</div>` +
      `</div>`
    );
  }

  function formatClientCadence(row) {
    const isKnown = (v) => {
      const s = String(v || "").trim();
      return s !== "" && s.toLowerCase() !== "unknown";
    };
    const cad = isKnown(row.cadenceVersion) ? row.cadenceVersion.trim() : "";
    const alg = isKnown(row.allegroVersion) ? row.allegroVersion.trim() : "";
    const cap = isKnown(row.captureVersion) ? row.captureVersion.trim() : "";
    if (alg && cap && alg.toLowerCase() !== cap.toLowerCase()) {
      return `<span>A:${esc(alg)} / C:${esc(cap)}</span>`;
    }
    const single = cad || alg || cap;
    if (!single) {
      return '<span class="muted">未识别</span>';
    }
    return `<span>${esc(single)}</span>`;
  }

  function renderRuntimeBadge(label, present, running) {
    if (running) return `<span class="chip chip-ok">${esc(label)} 运行中</span>`;
    if (present) return `<span class="chip">${esc(label)}</span>`;
    return `<span class="chip" style="opacity:.4">无 ${esc(label)}</span>`;
  }

  function renderTelemetry() {
    const root = $("telemetryContent");
    const d = state.telemetry;
    if (!d) {
      root.innerHTML = '<div class="empty-state"><h3>暂无遥测数据</h3></div>';
      return;
    }

    const totalInstalls = Number(d.totalInstallations || 0);
    const totalMachines = Number(d.totalMachines || 0);
    const startupCount = Number(d.startupCount || 0);
    const cadenceKnown =
      typeof d.cadenceIdentified === "number"
        ? d.cadenceIdentified
        : countExcludeBucket(d.byCadenceVersion, "unknown");
    const cadenceRate = totalInstalls > 0 ? Math.round((cadenceKnown / totalInstalls) * 100) : 0;
    const debugBuilds = countMatchBucket(d.byBuildMode, "debug");
    const active30Rate = totalInstalls > 0 ? Math.round((Number(d.active30Days || 0) / totalInstalls) * 100) : 0;
    const avgLaunches = totalInstalls > 0 ? (startupCount / totalInstalls).toFixed(1) : "0";
    const newToday = Number(d.newToday || 0);
    const new7Days = Number(d.new7Days || 0);

    const kpis = [
      {
        label: "独立设备",
        val: fmtNumber(totalMachines || totalInstalls),
        sub: totalMachines > 0 && totalMachines !== totalInstalls ? `累计安装 ${fmtNumber(totalInstalls)}` : "已按设备去重",
      },
      {
        label: "今日活跃",
        val: fmtNumber(d.activeToday),
        sub: newToday > 0 ? `今日新增 +${fmtNumber(newToday)}` : "今日暂无新增",
      },
      {
        label: "7 日活跃",
        val: fmtNumber(d.active7Days),
        sub: new7Days > 0 ? `7 日新增 +${fmtNumber(new7Days)}` : "近 7 日无新增",
      },
      {
        label: "30 日活跃",
        val: fmtNumber(d.active30Days),
        sub: totalInstalls > 0 ? `占总安装 ${active30Rate}%` : "",
      },
      {
        label: "累计启动",
        val: fmtNumber(startupCount),
        sub: totalInstalls > 0 ? `人均 ${avgLaunches} 次` : "",
      },
      {
        label: "Cadence 识别率",
        val: `${cadenceRate}%`,
        sub: `${fmtNumber(cadenceKnown)} / ${fmtNumber(totalInstalls)}`,
      },
    ];

    const renderKpiCards = () =>
      `<div class="kpi-grid kpi-grid-6">${kpis
        .map(
          (k) =>
            `<div class="kpi-card">` +
            `<div class="kpi-label">${esc(k.label)}</div>` +
            `<div class="kpi-value mono">${esc(k.val)}</div>` +
            (k.sub ? `<div class="kpi-sub mono">${esc(k.sub)}</div>` : "") +
            `</div>`
        )
        .join("")}</div>`;

    const allZero = totalInstalls === 0 && startupCount === 0;
    if (allZero) {
      root.innerHTML =
        `<div class="stack-md">` +
        renderKpiCards() +
        `<div class="empty-state">` +
        `<div class="empty-icon"><svg class="ic"><use href="#ic-activity"/></svg></div>` +
        `<h3>尚未收到客户端启动上报</h3>` +
        `<p>BoomFlow 开源构建默认关闭遥测。如需统计活跃安装与 Cadence 版本分布，请在构建客户端时显式配置 <code>BOOMFLOW_TELEMETRY_BASE_URL=${esc(baseOrigin())}</code>。</p>` +
        `</div>` +
        `</div>`;
      return;
    }

    const osFamilyRows = Array.isArray(d.byOsFamily) && d.byOsFamily.length ? d.byOsFamily : d.byOsVersion;
    const primaryCardsHtml = [
      renderDistCard("应用版本", d.byAppVersion, { limit: 6 }),
      renderDistCard("Cadence 版本", d.byCadenceVersion, { limit: 7 }),
      renderDistCard("系统版本", osFamilyRows, { limit: 6 }),
      renderDistCard("组件覆盖", d.byCadenceSuite, { limit: 6 }),
      renderDistCard("启动频次", d.byLaunchTier, { limit: 6 }),
      renderDailyNewCard(d.dailyNew),
    ];

    // Only surface secondary dimensions that actually carry non-constant, non-duplicate signal.
    const extraBuckets = [];
    if (Number(d.cadenceMismatch || 0) > 0) {
      extraBuckets.push(["Allegro 版本", d.byAllegroVersion]);
      extraBuckets.push(["Capture 版本", d.byCaptureVersion]);
    }
    if (
      Array.isArray(d.byOsVersion) &&
      d.byOsVersion.length > (osFamilyRows || []).length
    ) {
      extraBuckets.push(["系统细分（含版本/Build）", d.byOsVersion]);
    }
    if ((d.byChannel || []).length > 1) {
      extraBuckets.push(["更新通道", d.byChannel]);
    }
    if ((d.byTimezone || []).length > 1) {
      extraBuckets.push(["时区", d.byTimezone]);
    }
    const localeKnown = countExcludeBucket(d.byLocale, "unknown");
    if (totalInstalls > 0 && localeKnown / totalInstalls >= 0.2 && (d.byLocale || []).length > 1) {
      extraBuckets.push(["系统语言", d.byLocale]);
    }
    if (debugBuilds > 0) {
      extraBuckets.push(["构建模式", d.byBuildMode]);
    }

    const extraCardsHtml = state.telemetryShowAllBuckets
      ? extraBuckets.map(([t, rows]) => renderDistCard(t, rows, { limit: 6 }))
      : [];

    const search = state.telemetrySearch.trim().toLowerCase();
    const effectiveModeFilter = debugBuilds > 0 ? state.telemetryBuildMode : "all";
    const recent = (d.recentClients || []).filter((row) => {
      const mode = String(row.buildMode || "").toLowerCase();
      if (effectiveModeFilter !== "all" && mode !== effectiveModeFilter) return false;
      if (!search) return true;
      const hay = [
        row.idShort,
        row.machineShort,
        row.appVersion,
        row.channel,
        row.osShort,
        row.osVersion,
        row.cadenceVersion,
        row.allegroVersion,
        row.captureVersion,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(search);
    });

    root.innerHTML =
      `<div class="stack-md">` +
      renderKpiCards() +
      `<div class="toolbar">` +
      `<div class="btn-group" style="flex-wrap:wrap">` +
      `<span class="muted text-xs">最近上报：${esc(fmtRelativeTime(d.lastStartupAt))}${d.lastStartupAt ? `（${esc(fmtDateTime(d.lastStartupAt))}）` : ""}</span>` +
      (debugBuilds > 0 ? `<span class="chip">Debug 构建：<strong class="mono">${fmtNumber(debugBuilds)}</strong></span>` : "") +
      (Number(d.cadenceMismatch || 0) > 0 ? `<span class="chip">混装 Cadence：<strong class="mono">${fmtNumber(d.cadenceMismatch)}</strong></span>` : "") +
      `</div>` +
      (extraBuckets.length > 0
        ? `<button type="button" class="btn btn-outline btn-xs" id="toggleBucketsBtn">${state.telemetryShowAllBuckets ? "收起更多维度" : `展开更多维度 (${extraBuckets.length})`}</button>`
        : "") +
      `</div>` +
      `<div class="dist-grid">${primaryCardsHtml.concat(extraCardsHtml).join("")}</div>` +
      `<div class="panel">` +
      `<div class="panel-head">` +
      `<div><h2>近期客户端 (${fmtNumber(recent.length)})</h2><p>按最近启动时间倒序展示（最多 50 条）</p></div>` +
      `<div class="btn-group" style="flex-wrap:wrap">` +
      `<div class="search-box" style="min-width:200px;max-width:260px">` +
      `<svg class="ic search-ic"><use href="#ic-search"/></svg>` +
      `<input id="telemetrySearchInput" type="search" class="input" value="${esc(state.telemetrySearch)}" placeholder="搜索设备 / 版本 / 系统 / Cadence...">` +
      `</div>` +
      (debugBuilds > 0
        ? `<div class="segmented segmented-xs" id="telemetryModeSeg">` +
          `<button type="button" class="seg-btn${state.telemetryBuildMode === "all" ? " active" : ""}" data-mode="all">全部</button>` +
          `<button type="button" class="seg-btn${state.telemetryBuildMode === "release" ? " active" : ""}" data-mode="release">release</button>` +
          `<button type="button" class="seg-btn${state.telemetryBuildMode === "debug" ? " active" : ""}" data-mode="debug">debug</button>` +
          `</div>`
        : "") +
      `</div>` +
      `</div>` +
      `<div class="table-wrap">` +
      (recent.length
        ? `<table class="data-table"><thead><tr>` +
          `<th>设备</th><th>最近活跃</th><th>启动</th><th>版本</th><th>系统</th><th>Cadence</th><th>组件状态</th>` +
          `</tr></thead><tbody>` +
          recent
            .map((row) => {
              const deviceLabel = row.machineShort || row.idShort || "—";
              const deviceTip = `安装 ID: ${row.idShort || "—"} | 首次安装: ${fmtDateTime(row.firstSeenAt)}`;
              const osLabel = row.osShort || formatBucketLabel(row.osVersion || row.osName);
              const verExtras = [];
              if (row.buildMode === "debug") verExtras.push('<span class="chip" style="padding:0 5px;font-size:10px">debug</span>');
              if (row.channel && row.channel !== "stable" && row.channel !== "unknown") {
                verExtras.push(`<span class="chip" style="padding:0 5px;font-size:10px">${esc(row.channel)}</span>`);
              }
              return (
                `<tr>` +
                `<td class="mono" title="${esc(deviceTip)}">${esc(deviceLabel)}</td>` +
                `<td title="${esc(fmtDateTime(row.lastSeenAt))}">${esc(fmtRelativeTime(row.lastSeenAt))}</td>` +
                `<td class="mono">${fmtNumber(row.launchCount)}</td>` +
                `<td class="mono">v${esc(row.appVersion || "—")}${verExtras.length ? " " + verExtras.join(" ") : ""}</td>` +
                `<td title="${esc(row.osVersion || osLabel)}">${esc(osLabel)}</td>` +
                `<td class="mono">${formatClientCadence(row)}</td>` +
                `<td><div class="runtime-tags">${renderRuntimeBadge("Allegro", row.allegroPresent, row.allegroRunning)}${renderRuntimeBadge("Capture", row.capturePresent, row.captureRunning)}</div></td>` +
                `</tr>`
              );
            })
            .join("") +
          `</tbody></table>`
        : `<div class="muted text-xs" style="text-align:center;padding:28px">没有符合筛选条件的客户端记录</div>`) +
      `</div>` +
      `</div>` +
      `</div>`;
  }

  /* ── Community WeChat Group QR View ── */
  const MAX_COMMUNITY_QR_BYTES = 10 * 1024 * 1024;
  const ALLOWED_COMMUNITY_QR_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

  function formatRemainingDuration(remainingSeconds, expired, expiresAtIso) {
    if (expired) {
      if (expiresAtIso) {
        const elapsedSec = Math.max(0, Math.floor((Date.now() - new Date(expiresAtIso).getTime()) / 1000));
        if (elapsedSec >= 86400) return `已过期 ${Math.floor(elapsedSec / 86400)} 天`;
        if (elapsedSec >= 3600) return `已过期 ${Math.floor(elapsedSec / 3600)} 小时`;
      }
      return "已过期";
    }
    const sec = Math.max(0, Number(remainingSeconds || 0));
    if (sec === 0) return "即将过期";
    const days = Math.floor(sec / 86400);
    const hours = Math.floor((sec % 86400) / 3600);
    const mins = Math.max(1, Math.floor((sec % 3600) / 60));
    if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
    if (hours > 0) return `${hours} 小时 ${mins} 分钟`;
    return `${mins} 分钟`;
  }

  function defaultCustomExpireDateValue(days = 7) {
    const d = new Date(Date.now() + days * 24 * 3600 * 1000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function mimeShortLabel(contentType) {
    switch (String(contentType || "").toLowerCase()) {
      case "image/png":
        return "PNG";
      case "image/jpeg":
        return "JPG";
      case "image/webp":
        return "WebP";
      case "image/gif":
        return "GIF";
      default:
        return "IMG";
    }
  }

  function clearPendingCommunityFile() {
    if (state.communityPendingPreviewUrl) {
      URL.revokeObjectURL(state.communityPendingPreviewUrl);
      state.communityPendingPreviewUrl = "";
    }
    state.communityPendingFile = null;
    state.communityPendingDims = "";
    const input = $("communityFileInput");
    if (input) input.value = "";
    renderCommunityPending();
  }

  function selectCommunityFile(file) {
    if (!file) return;
    if (file.type && !ALLOWED_COMMUNITY_QR_TYPES.has(file.type.toLowerCase())) {
      toast("仅支持 PNG / JPG / WebP / GIF 格式图片", "error");
      return;
    }
    if (file.size <= 0) {
      toast("图片文件为空，请重新选择", "error");
      return;
    }
    if (file.size > MAX_COMMUNITY_QR_BYTES) {
      toast(`图片大小不能超过 ${fmtBytes(MAX_COMMUNITY_QR_BYTES)}`, "error");
      return;
    }
    if (state.communityPendingPreviewUrl) {
      URL.revokeObjectURL(state.communityPendingPreviewUrl);
    }
    const previewUrl = URL.createObjectURL(file);
    state.communityPendingFile = file;
    state.communityPendingPreviewUrl = previewUrl;
    state.communityPendingDims = "";

    const probeImg = new Image();
    probeImg.onload = () => {
      if (state.communityPendingPreviewUrl === previewUrl) {
        state.communityPendingDims = `${probeImg.naturalWidth} × ${probeImg.naturalHeight}`;
        renderCommunityPending();
      }
    };
    probeImg.src = previewUrl;
    renderCommunityPending();
  }

  function renderCommunityPending() {
    const dropzone = $("communityDropzone");
    const card = $("communityPendingCard");
    const clearBtn = $("communityClearFileBtn");
    const uploadBtn = $("communityUploadBtn");
    const saveMetaBtn = $("communitySaveMetaBtn");
    if (!dropzone || !card || !uploadBtn) return;

    const file = state.communityPendingFile;
    if (file) {
      dropzone.classList.add("hidden");
      card.classList.remove("hidden");
      clearBtn.classList.remove("hidden");
      $("communityPendingImg").src = state.communityPendingPreviewUrl;
      $("communityPendingName").textContent = file.name || "clipboard-image.png";
      const parts = [mimeShortLabel(file.type), fmtBytes(file.size)];
      if (state.communityPendingDims) parts.push(state.communityPendingDims);
      $("communityPendingInfo").textContent = parts.join(" · ");
      uploadBtn.disabled = state.communityUploading;
    } else {
      dropzone.classList.remove("hidden");
      card.classList.add("hidden");
      clearBtn.classList.add("hidden");
      $("communityPendingImg").removeAttribute("src");
      uploadBtn.disabled = true;
    }

    if (saveMetaBtn) {
      const canSaveMeta = Boolean(state.communityQr?.configured) && !file;
      saveMetaBtn.classList.toggle("hidden", !canSaveMeta);
      saveMetaBtn.disabled = state.communitySavingMeta || state.communityUploading;
    }
  }

  function setCommunityValidMode(mode) {
    state.communityValidMode = mode;
    document.querySelectorAll("#communityValidSeg .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.validMode === mode);
    });
    const customRow = $("communityCustomDateRow");
    const dateInput = $("communityExpireDate");
    if (customRow) {
      const isCustom = mode === "custom";
      customRow.classList.toggle("hidden", !isCustom);
      if (isCustom && dateInput && !dateInput.value) {
        dateInput.value = defaultCustomExpireDateValue(7);
      }
    }
  }

  function resolveCommunityValidityInput() {
    if (state.communityValidMode === "custom") {
      const rawDate = ($("communityExpireDate")?.value || "").trim();
      if (!rawDate) {
        throw new Error("请选择有效期截止日期");
      }
      const target = new Date(`${rawDate}T23:59:59`);
      if (Number.isNaN(target.getTime())) {
        throw new Error("有效期截止日期格式无效");
      }
      if (target.getTime() <= Date.now()) {
        throw new Error("截止日期必须晚于当前时间");
      }
      return { expiresAt: target.toISOString() };
    }
    const days = Number(state.communityValidMode) || 7;
    return { validDays: days };
  }

  function renderCommunityNavBadge() {
    const badge = $("navCommunityBadge");
    if (!badge) return;
    const qr = state.communityQr;
    badge.classList.remove("hidden", "has-err", "has-warn", "has-ok");
    if (!qr || !qr.configured) {
      badge.textContent = "未配置";
      return;
    }
    const remaining = Number(qr.remainingSeconds || 0);
    if (qr.expired || remaining <= 0) {
      badge.textContent = "已过期";
      badge.classList.add("has-err");
      return;
    }
    if (remaining <= 48 * 3600) {
      const hours = Math.max(1, Math.ceil(remaining / 3600));
      badge.textContent = hours >= 24 ? `剩 ${Math.ceil(remaining / 86400)} 天` : `剩 ${hours} 时`;
      badge.classList.add("has-warn");
      return;
    }
    badge.textContent = `剩 ${Math.ceil(remaining / 86400)} 天`;
    badge.classList.add("has-ok");
  }

  function renderCommunityView() {
    renderCommunityNavBadge();
    renderCommunityPending();

    const kpiRoot = $("communityKpis");
    const alertEl = $("communityStatusAlert");
    const previewRoot = $("communityLivePreview");
    const endpointsRoot = $("communityEndpoints");
    const openLink = $("communityOpenImgLink");
    const deleteBtn = $("communityDeleteBtn");
    if (!kpiRoot || !previewRoot || !endpointsRoot) return;

    const qr = state.communityQr || { configured: false, expired: false, remainingSeconds: 0 };
    const configured = Boolean(qr.configured);
    const remaining = Number(qr.remainingSeconds || 0);
    const expired = configured && (Boolean(qr.expired) || remaining <= 0);
    const expiringSoon = configured && !expired && remaining <= 48 * 3600;

    let statusText = "未上传";
    let statusDot = "";
    let statusSub = "请上传微信群二维码图片";
    if (configured) {
      if (expired) {
        statusText = "已过期";
        statusDot = "err";
        statusSub = "客户端与官网已暂停展示，请尽快更新";
      } else if (expiringSoon) {
        statusText = "即将过期";
        statusDot = "warn";
        statusSub = "剩余不足 48 小时，建议提前替换";
      } else {
        statusText = "有效中";
        statusDot = "ok";
        statusSub = "BoomFlow 客户端与官网正常拉取中";
      }
    }

    const shortSha = qr.sha256 ? String(qr.sha256).slice(0, 12) : "";
    kpiRoot.innerHTML = [
      {
        label: "群码状态",
        value: statusText,
        dotClass: statusDot,
        sub: statusSub,
      },
      {
        label: "剩余有效期",
        value: configured ? formatRemainingDuration(remaining, expired, qr.expiresAt) : "—",
        sub: configured && qr.expiresAt ? `截止 ${fmtDateTime(qr.expiresAt)}` : "微信群码默认 7 天有效",
        mono: true,
      },
      {
        label: "上次更新",
        value: configured && qr.uploadedAt ? fmtRelativeTime(qr.uploadedAt) : "从未",
        sub: configured && qr.uploadedAt ? fmtDateTime(qr.uploadedAt) : "尚无上传记录",
      },
      {
        label: "图片规格",
        value: configured ? `${mimeShortLabel(qr.contentType)} · ${fmtBytes(qr.size)}` : "—",
        sub: shortSha ? `SHA-256 ${shortSha}` : "支持 PNG / JPG / WebP / GIF",
        mono: true,
      },
    ]
      .map(
        (k) =>
          `<div class="kpi-card">` +
          `<div class="kpi-label">${esc(k.label)}</div>` +
          `<div class="kpi-value${k.mono ? " mono" : ""}">` +
          (k.dotClass !== undefined && k.dotClass !== ""
            ? `<span class="kpi-value-status"><span class="status-dot ${k.dotClass}"></span><span class="truncate">${esc(k.value)}</span></span>`
            : esc(k.value)) +
          `</div>` +
          `<div class="kpi-sub" title="${esc(k.sub)}">${esc(k.sub)}</div>` +
          `</div>`
      )
      .join("");

    if (alertEl) {
      alertEl.className = "inline-alert hidden";
      if (expired) {
        alertEl.className = "inline-alert inline-alert-error";
        alertEl.innerHTML =
          `<svg class="ic"><use href="#ic-alert"/></svg>` +
          `<span>当前微信群二维码已于 <strong>${esc(fmtDateTime(qr.expiresAt))}</strong> 过期。客户端与官网将提示“等待作者更新”，请在左侧重新上传新的 7 天群码。</span>`;
      } else if (expiringSoon) {
        alertEl.className = "inline-alert inline-alert-warn";
        alertEl.innerHTML =
          `<svg class="ic"><use href="#ic-alert"/></svg>` +
          `<span>当前微信群二维码将在 <strong>${esc(formatRemainingDuration(remaining, false, qr.expiresAt))}</strong> 后过期（${esc(fmtDateTime(qr.expiresAt))}），请及时在微信群里保存新二维码并替换。</span>`;
      }
    }

    const liveImagePath = qr.imagePath || "/api/public/community/wechat-group/image";
    if (openLink) {
      openLink.classList.toggle("hidden", !configured);
      if (configured) openLink.href = liveImagePath;
    }
    if (deleteBtn) {
      deleteBtn.classList.toggle("hidden", !configured);
    }

    if (configured) {
      const chipCls = expired ? "chip-err" : expiringSoon ? "chip-warn" : "chip-ok";
      const chipText = expired ? "已过期" : expiringSoon ? "即将到期" : "生效中";
      previewRoot.innerHTML =
        `<div class="qr-live-box">` +
        `<div class="qr-stage">` +
        `<img src="${esc(liveImagePath)}" alt="当前线上微信群二维码">` +
        `</div>` +
        `<div class="qr-live-meta">` +
        `<span class="chip ${chipCls}">${chipText}</span>` +
        `<span class="chip mono">${esc(mimeShortLabel(qr.contentType))} · ${esc(fmtBytes(qr.size))}</span>` +
        (qr.expiresAt ? `<span class="chip mono">至 ${esc(fmtDateTime(qr.expiresAt).slice(0, 16))}</span>` : "") +
        `</div>` +
        (qr.note
          ? `<p class="qr-live-note">${esc(qr.note)}</p>`
          : `<p class="qr-live-note muted">未设置自定义备注（客户端将自动显示有效期提示）</p>`) +
        `</div>`;
    } else {
      previewRoot.innerHTML =
        `<div class="qr-empty-box">` +
        `<div class="empty-icon"><svg class="ic"><use href="#ic-qrcode"/></svg></div>` +
        `<strong>尚未上传微信群二维码</strong>` +
        `<p>在左侧选择、拖拽或直接 Ctrl+V 粘贴微信群二维码图片并上传后，BoomFlow 客户端和官网将自动拉取展示。</p>` +
        `</div>`;
    }

    const metaUrl = `${baseOrigin()}/api/public/community/wechat-group`;
    const imageUrl = `${baseOrigin()}/api/public/community/wechat-group/image`;
    endpointsRoot.innerHTML =
      `<div class="endpoint-bar">` +
      `<span class="endpoint-tag mono">JSON</span>` +
      `<code class="endpoint-url mono truncate" title="${esc(metaUrl)}">${esc(metaUrl)}</code>` +
      `<button type="button" class="btn btn-ghost btn-xs" data-action="copy-text" data-value="${esc(metaUrl)}" data-label="已复制群码元数据接口">` +
      `<svg class="ic"><use href="#ic-copy"/></svg><span>复制</span>` +
      `</button>` +
      `</div>` +
      `<div class="endpoint-bar">` +
      `<span class="endpoint-tag mono">IMG</span>` +
      `<code class="endpoint-url mono truncate" title="${esc(imageUrl)}">${esc(imageUrl)}</code>` +
      `<button type="button" class="btn btn-ghost btn-xs" data-action="copy-text" data-value="${esc(imageUrl)}" data-label="已复制群码图片地址">` +
      `<svg class="ic"><use href="#ic-copy"/></svg><span>复制</span>` +
      `</button>` +
      `</div>`;
  }

  async function uploadCommunityQr() {
    if (state.communityUploading) return;
    if (!state.communityPendingFile) {
      toast("请先选择或粘贴微信群二维码图片", "warn");
      return;
    }
    let validity;
    try {
      validity = resolveCommunityValidityInput();
    } catch (err) {
      toast(err.message, "error");
      return;
    }

    state.communityUploading = true;
    const btn = $("communityUploadBtn");
    const origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = "<span>上传中...</span>";

    try {
      const formData = new FormData();
      formData.append("file", state.communityPendingFile, state.communityPendingFile.name || "wechat-group.png");
      if (validity.expiresAt) {
        formData.append("expiresAt", validity.expiresAt);
      } else if (validity.validDays) {
        formData.append("validDays", String(validity.validDays));
      }
      const note = ($("communityNoteInput")?.value || "").trim();
      if (note) {
        formData.append("note", note);
      }

      const updated = await api("/api/admin/community/wechat-group", {
        method: "POST",
        body: formData,
      });
      state.communityQr = updated;
      state.communityNoteDirty = false;
      if ($("communityNoteInput")) {
        $("communityNoteInput").value = updated?.note || "";
      }
      clearPendingCommunityFile();
      renderCommunityView();
      addLog(`微信群二维码已更新（${fmtBytes(updated?.size)}，有效期至 ${fmtDateTime(updated?.expiresAt)}）`, "success");
      toast("微信群二维码已更新并立即生效", "success");
    } catch (err) {
      addLog(`微信群二维码上传失败：${err.message}`, "error");
      toast(`上传失败：${err.message}`, "error");
    } finally {
      state.communityUploading = false;
      btn.innerHTML = origHtml;
      renderCommunityPending();
    }
  }

  async function saveCommunityMeta() {
    if (state.communitySavingMeta || !state.communityQr?.configured) return;
    let validity;
    try {
      validity = resolveCommunityValidityInput();
    } catch (err) {
      toast(err.message, "error");
      return;
    }

    state.communitySavingMeta = true;
    renderCommunityPending();
    try {
      const payload = {
        note: ($("communityNoteInput")?.value || "").trim(),
      };
      if (validity.expiresAt) {
        payload.expiresAt = validity.expiresAt;
      } else if (validity.validDays) {
        payload.validDays = validity.validDays;
      }
      const updated = await api("/api/admin/community/wechat-group", {
        method: "PATCH",
        body: payload,
      });
      state.communityQr = updated;
      state.communityNoteDirty = false;
      renderCommunityView();
      addLog(`已更新微信群码备注与有效期（截止 ${fmtDateTime(updated?.expiresAt)}）`, "success");
      toast("备注与有效期已保存", "success");
    } catch (err) {
      addLog(`保存群码配置失败：${err.message}`, "error");
      toast(`保存失败：${err.message}`, "error");
    } finally {
      state.communitySavingMeta = false;
      renderCommunityPending();
    }
  }

  function openDeleteCommunityQrModal() {
    if (!state.communityQr?.configured) return;
    openModal({
      title: "清除微信群二维码",
      subtitle: "移除服务端保存的当前群码图片",
      bodyEl:
        `<div class="inline-alert inline-alert-error">` +
        `<svg class="ic"><use href="#ic-alert"/></svg>` +
        `<span>清除后，BoomFlow 桌面端与官网将立即显示“群二维码暂未上传”，直到你重新上传新的图片。</span>` +
        `</div>`,
      footerButtons: [
        { label: "取消", className: "btn btn-outline btn-sm", onClick: () => closeModal() },
        {
          label: "确认清除",
          className: "btn btn-danger btn-sm",
          onClick: async (btn) => {
            btn.disabled = true;
            btn.textContent = "清除中...";
            try {
              await api("/api/admin/community/wechat-group", { method: "DELETE" });
              state.communityQr = { configured: false, expired: false, remainingSeconds: 0 };
              state.communityNoteDirty = false;
              if ($("communityNoteInput")) $("communityNoteInput").value = "";
              renderCommunityView();
              closeModal();
              addLog("已清除线上微信群二维码", "info");
              toast("已清除微信群二维码", "success");
            } catch (err) {
              btn.disabled = false;
              btn.textContent = "确认清除";
              toast(`清除失败：${err.message}`, "error");
            }
          },
        },
      ],
    });
  }

  /* ── Sign in flow ── */
  async function signIn(token, remember, silentFail = false) {
    const trimmed = String(token || "").trim();
    if (!trimmed) {
      if (!silentFail) showAuthError("请输入管理令牌。");
      return;
    }
    hideAuthError();
    const btn = $("authSubmit");
    btn.disabled = true;
    btn.innerHTML = "<span>验证中...</span>";
    try {
      await loadAllData({ silent: true, tokenOverride: trimmed });
      persistToken(trimmed, remember);
      state.authenticated = true;
      $("authScreen").classList.add("hidden");
      $("appShell").classList.remove("hidden");
      addLog(`登录成功，已连接到 ${baseOrigin()}`, "success");
      switchView(state.activeView);
      pollGitHubSyncStatus(true);
    } catch (err) {
      if (silentFail) {
        localStorage.removeItem(STORAGE_TOKEN_KEY);
        sessionStorage.removeItem(SESSION_TOKEN_KEY);
      } else {
        const msg = err.status === 401 ? "管理令牌不正确，请检查 OTA_ADMIN_TOKEN。" : `连接失败：${err.message}`;
        showAuthError(msg);
      }
    } finally {
      btn.disabled = false;
      btn.innerHTML = "<span>进入控制台</span>";
    }
  }

  /* ── Events ── */
  function bindEvents() {
    document.addEventListener("click", (e) => {
      const themeBtn = e.target.closest('[data-action="toggle-theme"]');
      if (themeBtn) {
        toggleTheme();
        return;
      }

      const navBtn = e.target.closest("[data-nav]");
      if (navBtn) {
        switchView(navBtn.dataset.nav);
        return;
      }

      const copyBtn = e.target.closest('[data-action="copy-text"]');
      if (copyBtn) {
        copyText(copyBtn.dataset.value || "", copyBtn.dataset.label || "已复制");
        return;
      }

      const actionBtn = e.target.closest("[data-action]");
      if (!actionBtn) return;
      const action = actionBtn.dataset.action;

      if (action === "go-publish") {
        switchView("publish");
        return;
      }
      if (action === "go-github") {
        switchView("github");
        return;
      }
      if (action === "go-releases") {
        switchView("releases");
        return;
      }
      if (action === "gh-sync-now" || action === "gh-sync-custom") {
        const ghItem = findGitHubRelease(actionBtn.dataset.tag || "");
        if (!ghItem) return;
        if (action === "gh-sync-custom") {
          openGitHubCustomSyncModal(ghItem);
        } else {
          requestGitHubQuickSync(ghItem);
        }
        return;
      }
      if (action === "remove-file") {
        const idx = Number(actionBtn.dataset.idx);
        if (Number.isInteger(idx) && idx >= 0) {
          state.queue.splice(idx, 1);
          renderFileQueue();
          renderPublishHelpers();
        }
        return;
      }

      const { ch, pl, ar } = actionBtn.dataset;
      const rel = ch && pl && ar ? findRelease(ch, pl, ar) : null;
      if (!rel) return;

      if (action === "edit-notes") {
        openEditNotesModal(rel);
      } else if (action === "view-sig") {
        openSignatureModal(rel);
      } else if (action === "delete-release") {
        openDeleteModal(rel);
      } else if (action === "upgrade-release") {
        prefillPublishFromRelease(rel);
      } else if (action === "probe-release") {
        prefillProbe(rel, true);
      } else if (action === "check-cdn") {
        checkCdnStatus({ release: rel, silent: false });
      } else if (action === "bump-res-ver") {
        const card = actionBtn.closest(".release-card");
        const input = card?.querySelector('[data-role="res-ver-input"]');
        if (input) input.value = incrementPatch(input.value);
      } else if (action === "save-res-ver") {
        const card = actionBtn.closest(".release-card");
        const input = card?.querySelector('[data-role="res-ver-input"]');
        if (input) saveResourceVersion(ch, pl, ar, input.value);
      }
    });

    // Auth
    $("authForm").addEventListener("submit", (e) => {
      e.preventDefault();
      signIn($("authToken").value, $("rememberToken").checked, false);
    });

    $("toggleTokenVis").addEventListener("click", () => {
      const inp = $("authToken");
      const show = inp.type === "password";
      inp.type = show ? "text" : "password";
      $("eyeIcon").innerHTML = `<use href="${show ? "#ic-eye-off" : "#ic-eye"}"/>`;
    });

    // Shell controls
    $("openSidebarBtn").addEventListener("click", openSidebar);
    $("closeSidebarBtn").addEventListener("click", closeSidebar);
    $("sidebarBackdrop").addEventListener("click", closeSidebar);
    $("logoutBtn").addEventListener("click", () => clearSession());
    $("quickGithubBtn").addEventListener("click", () => switchView("github"));
    $("quickPublishBtn").addEventListener("click", () => switchView("publish"));
    $("refreshAllBtn").addEventListener("click", async () => {
      await Promise.allSettled([checkHealth(false), loadAllData({ silent: false })]);
      toast("数据已刷新", "success");
    });

    // GitHub sync
    mountCustomSelect($("ghChannelMount"), {
      triggerId: "ghChannelTrigger",
      hiddenInput: $("ghChannelSelect"),
      value: "auto",
      options: [
        { value: "auto", label: "auto", hint: "跟随 prerelease" },
        { value: "stable", label: "stable", hint: "正式通道" },
        { value: "beta", label: "beta", hint: "预览通道" },
      ],
      onChange: () => renderGitHubReleasesList(),
    });
    $("ghFetchForm").addEventListener("submit", (e) => {
      e.preventDefault();
      fetchGitHubReleases("auto");
    });
    $("ghFetchBtn").addEventListener("click", () => fetchGitHubReleases("auto"));
    $("ghFetchLatestBtn").addEventListener("click", () => fetchGitHubReleases("latest_json"));
    $("ghSyncBanner").addEventListener("click", (e) => {
      if (e.target.closest("#ghCancelSyncBtn")) {
        cancelGitHubSync();
      } else if (e.target.closest("#ghDismissBannerBtn")) {
        state.ghJob = null;
        renderGitHubSyncBanner();
      }
    });
    $("ghReleasesContainer").addEventListener("click", (e) => {
      if (e.target.closest("#ghRetryBtn")) {
        fetchGitHubReleases("auto");
      } else if (e.target.closest("#ghRetryLatestBtn")) {
        fetchGitHubReleases("latest_json");
      }
    });

    // Releases filter
    $("checkCdnToolbarBtn").addEventListener("click", () => checkCdnStatus({ silent: false }));
    $("releaseSearch").addEventListener("input", (e) => {
      state.releaseSearch = e.target.value;
      renderReleases();
    });
    $("releaseKindFilter").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-kind]");
      if (!btn) return;
      state.releaseKind = btn.dataset.kind;
      document.querySelectorAll("#releaseKindFilter .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderReleases();
    });

    // Publish
    $("presetSegmented").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-preset]");
      if (btn) setPreset(btn.dataset.preset, true);
    });

    document.querySelectorAll("[data-channel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("pubChannel").value = btn.dataset.channel;
        renderPublishHelpers();
      });
    });

    ["pubChannel", "pubPlatform", "pubArch", "pubVersion", "pubNotes"].forEach((id) => {
      $(id).addEventListener("input", () => {
        renderPublishHelpers();
        if (id === "pubNotes" && state.notesMode === "preview") {
          $("pubNotesPreview").innerHTML = renderMarkdown($("pubNotes").value);
        }
      });
    });

    $("bumpPubVerBtn").addEventListener("click", () => {
      $("pubVersion").value = incrementPatch($("pubVersion").value);
      renderPublishHelpers();
    });

    $("fillCurrentNotesBtn").addEventListener("click", () => {
      const rel = findRelease($("pubChannel").value.trim(), $("pubPlatform").value.trim(), $("pubArch").value.trim());
      if (rel?.notes) {
        $("pubNotes").value = rel.notes;
        if (state.notesMode === "preview") {
          $("pubNotesPreview").innerHTML = renderMarkdown(rel.notes);
        }
        renderPublishHelpers();
        toast(`已带入 v${rel.version} 的更新说明`, "info");
      }
    });

    $("notesModeSeg").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-notes-mode]");
      if (!btn) return;
      state.notesMode = btn.dataset.notesMode;
      const isPreview = state.notesMode === "preview";
      document.querySelectorAll("#notesModeSeg .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      $("pubNotes").classList.toggle("hidden", isPreview);
      $("pubNotesPreview").classList.toggle("hidden", !isPreview);
      if (isPreview) $("pubNotesPreview").innerHTML = renderMarkdown($("pubNotes").value);
    });

    const dropzone = $("dropzone");
    const fileInput = $("fileInput");
    dropzone.addEventListener("click", () => {
      if (!state.uploading) fileInput.click();
    });
    dropzone.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && !state.uploading) {
        e.preventDefault();
        fileInput.click();
      }
    });
    fileInput.addEventListener("change", (e) => {
      addIncomingFiles(e.target.files);
      fileInput.value = "";
    });
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (!state.uploading) dropzone.classList.add("over");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("over"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("over");
      addIncomingFiles(e.dataTransfer.files);
    });

    $("clearFilesBtn").addEventListener("click", () => {
      if (state.uploading) return;
      state.queue = [];
      renderFileQueue();
      renderPublishHelpers();
    });
    $("publishSubmitBtn").addEventListener("click", submitPublish);
    $("cancelUploadBtn").addEventListener("click", () => {
      if (state.uploadAbort) state.uploadAbort.abort();
    });
    $("copyCliBtn").addEventListener("click", () => copyText($("cliSnippet").textContent, "已复制发布命令"));

    // Inspector
    ["probeChannel", "probePlatform", "probeArch", "probeVersion"].forEach((id) => {
      $(id).addEventListener("input", updateProbePreview);
    });
    $("probeForm").addEventListener("submit", (e) => {
      e.preventDefault();
      runProbe();
    });
    $("runProbeBtn").addEventListener("click", runProbe);
    $("copyProbeCurlBtn").addEventListener("click", () => {
      copyText(`curl -i "${baseOrigin()}${buildProbePath()}"`, "已复制 curl 命令");
    });
    $("checkCdnInspectorBtn").addEventListener("click", () => checkCdnStatus({ silent: false }));
    $("pingHealthBtn").addEventListener("click", () => checkHealth(true));

    // Telemetry delegated controls
    const telRoot = $("telemetryContent");
    telRoot.addEventListener("click", (e) => {
      if (e.target.closest("#toggleBucketsBtn")) {
        state.telemetryShowAllBuckets = !state.telemetryShowAllBuckets;
        renderTelemetry();
        return;
      }
      const modeBtn = e.target.closest("#telemetryModeSeg [data-mode]");
      if (modeBtn) {
        state.telemetryBuildMode = modeBtn.dataset.mode;
        renderTelemetry();
      }
    });
    telRoot.addEventListener("input", (e) => {
      if (e.target.id === "telemetrySearchInput") {
        const pos = e.target.selectionStart;
        state.telemetrySearch = e.target.value;
        renderTelemetry();
        const nextInput = $("telemetrySearchInput");
        if (nextInput) {
          nextInput.focus();
          if (typeof pos === "number") nextInput.setSelectionRange(pos, pos);
        }
      }
    });

    // Community WeChat Group QR
    const communityDropzone = $("communityDropzone");
    const communityFileInput = $("communityFileInput");
    if (communityDropzone && communityFileInput) {
      const openPicker = () => {
        if (!state.communityUploading) communityFileInput.click();
      };
      communityDropzone.addEventListener("click", openPicker);
      communityDropzone.addEventListener("keydown", (e) => {
        if ((e.key === "Enter" || e.key === " ") && !state.communityUploading) {
          e.preventDefault();
          communityFileInput.click();
        }
      });
      communityFileInput.addEventListener("change", (e) => {
        const picked = e.target.files && e.target.files[0];
        if (picked) selectCommunityFile(picked);
        communityFileInput.value = "";
      });
      communityDropzone.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (!state.communityUploading) communityDropzone.classList.add("over");
      });
      communityDropzone.addEventListener("dragleave", () => communityDropzone.classList.remove("over"));
      communityDropzone.addEventListener("drop", (e) => {
        e.preventDefault();
        communityDropzone.classList.remove("over");
        const dropped = e.dataTransfer?.files && e.dataTransfer.files[0];
        if (dropped) selectCommunityFile(dropped);
      });
      $("communityReselectBtn").addEventListener("click", openPicker);
      $("communityClearFileBtn").addEventListener("click", () => {
        if (!state.communityUploading) clearPendingCommunityFile();
      });
      $("communityValidSeg").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-valid-mode]");
        if (btn) setCommunityValidMode(btn.dataset.validMode);
      });
      $("communityNoteInput").addEventListener("input", () => {
        state.communityNoteDirty = true;
      });
      $("communityUploadBtn").addEventListener("click", uploadCommunityQr);
      $("communitySaveMetaBtn").addEventListener("click", saveCommunityMeta);
      $("communityDeleteBtn").addEventListener("click", openDeleteCommunityQrModal);
      document.addEventListener("paste", (e) => {
        if (!state.authenticated || state.activeView !== "community" || state.communityUploading) return;
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const item of items) {
          if (item.kind === "file" && item.type.startsWith("image/")) {
            const pasted = item.getAsFile();
            if (pasted) {
              e.preventDefault();
              selectCommunityFile(pasted);
              toast("已从剪贴板粘贴图片，点击「上传并立即生效」即可更新", "info");
            }
            break;
          }
        }
      });
    }

    // Log drawer
    $("openLogBtn").addEventListener("click", openLogDrawer);
    $("closeLogBtn").addEventListener("click", closeLogDrawer);
    $("logDrawerBackdrop").addEventListener("click", closeLogDrawer);
    $("clearLogBtn").addEventListener("click", () => {
      state.logs = [];
      state.errorLogCount = 0;
      renderLogBadge();
      renderLogs();
    });
    $("copyLogBtn").addEventListener("click", () => {
      const text = state.logs.map((l) => `[${l.time}] [${l.level.toUpperCase()}] ${l.message}`).join("\n");
      copyText(text || "(空)", "已复制活动日志");
    });
    $("logFilterSeg").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-level]");
      if (!btn) return;
      state.logFilter = btn.dataset.level;
      document.querySelectorAll("#logFilterSeg .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderLogs();
    });

    // Modal & keyboard
    $("modalCloseBtn").addEventListener("click", closeModal);
    $("modalBackdrop").addEventListener("click", (e) => {
      if (e.target === $("modalBackdrop")) closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!$("modalBackdrop").classList.contains("hidden")) {
          closeModal();
        } else if (!$("logDrawer").classList.contains("hidden")) {
          closeLogDrawer();
        } else if ($("sidebar").classList.contains("open")) {
          closeSidebar();
        }
      }
    });
  }

  /* ── Boot ── */
  initTheme();
  bindEvents();
  setPreset("desktop", true);
  renderHealthIndicators();
  checkHealth(false);

  const existingToken = readStoredToken();
  if (existingToken) {
    $("authToken").value = existingToken;
    signIn(existingToken, Boolean(localStorage.getItem(STORAGE_TOKEN_KEY)), true);
  } else {
    $("authToken").focus();
  }
})();
