// Self-drawn color picker popover for layer swatches.
// Works inside the sandboxed bfplugin:// iframe: no system dialog required.
import { COLOR_POOL, normalizeHex } from "./color-schemes.js";

export function createColorPicker({ onPick, getRecent, addRecent }) {
  const pop = document.createElement("div");
  pop.className = "gv-color-popover";
  pop.hidden = true;
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "选择图层颜色");
  pop.innerHTML = `
    <div class="gv-pop-head">
      <span>图层颜色</span>
      <button type="button" class="gv-pop-close" title="关闭">×</button>
    </div>
    <div class="gv-pop-label">预设色板</div>
    <div class="gv-pop-grid"></div>
    <div class="gv-pop-label">最近使用</div>
    <div class="gv-pop-recent"></div>
    <div class="gv-pop-custom">
      <label class="gv-pop-native" title="任意颜色">
        <input type="color" value="#ef4444" />
        <span>自定义</span>
      </label>
      <input type="text" class="gv-pop-hex" maxlength="7" spellcheck="false" placeholder="#RRGGBB" />
      <button type="button" class="gv-pop-apply">应用</button>
    </div>
  `;
  document.body.append(pop);

  const grid = pop.querySelector(".gv-pop-grid");
  const recentEl = pop.querySelector(".gv-pop-recent");
  const native = pop.querySelector('input[type="color"]');
  const hexInput = pop.querySelector(".gv-pop-hex");
  const applyBtn = pop.querySelector(".gv-pop-apply");
  const closeBtn = pop.querySelector(".gv-pop-close");

  for (const hex of COLOR_POOL) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "gv-pop-swatch";
    b.dataset.color = hex;
    b.style.background = hex;
    b.title = hex;
    b.setAttribute("aria-label", hex);
    grid.append(b);
  }

  let anchor = null;

  function renderRecent() {
    recentEl.textContent = "";
    const recent = getRecent();
    if (!recent.length) {
      const hint = document.createElement("span");
      hint.className = "gv-pop-empty";
      hint.textContent = "暂无";
      recentEl.append(hint);
      return;
    }
    for (const hex of recent) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "gv-pop-swatch";
      b.dataset.color = hex;
      b.style.background = hex;
      b.title = hex;
      b.setAttribute("aria-label", hex);
      recentEl.append(b);
    }
  }

  function commit(hex, keepOpen = false) {
    const norm = normalizeHex(hex);
    if (!norm) return false;
    addRecent(norm);
    onPick(norm);
    native.value = norm;
    hexInput.value = norm;
    renderRecent();
    if (!keepOpen) close();
    return true;
  }

  function close() {
    if (pop.hidden) return;
    pop.hidden = true;
    if (anchor && anchor.classList) anchor.classList.remove("is-picker-open");
    anchor = null;
  }

  function open(anchorEl, currentColor) {
    if (!anchorEl) return;
    if (anchor === anchorEl && !pop.hidden) {
      close();
      return;
    }
    close();
    anchor = anchorEl;
    anchor.classList.add("is-picker-open");
    const norm = normalizeHex(currentColor) || "#ef4444";
    native.value = norm;
    hexInput.value = norm;
    renderRecent();
    pop.hidden = false;
    const r = anchorEl.getBoundingClientRect();
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    const left = Math.min(Math.max(8, window.innerWidth - pw - 8), Math.max(8, r.left - 12));
    let top = r.bottom + 6;
    if (top + ph > window.innerHeight - 8) {
      top = Math.max(8, r.top - ph - 6);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  pop.addEventListener("click", (e) => {
    const swatch = e.target.closest(".gv-pop-swatch");
    if (swatch) {
      commit(swatch.dataset.color);
      return;
    }
    if (e.target === closeBtn) close();
    else if (e.target === applyBtn) commit(hexInput.value);
  });

  native.addEventListener("input", () => commit(native.value, true));
  hexInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit(hexInput.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  });
  hexInput.addEventListener("blur", () => {
    const norm = normalizeHex(hexInput.value);
    if (norm) hexInput.value = norm;
  });

  document.addEventListener("pointerdown", (e) => {
    if (pop.hidden) return;
    if (pop.contains(e.target) || (anchor && anchor.contains(e.target))) return;
    close();
  }, true);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.hidden) {
      e.preventDefault();
      close();
    }
  });

  return { open, close, isOpen: () => !pop.hidden, element: pop };
}
