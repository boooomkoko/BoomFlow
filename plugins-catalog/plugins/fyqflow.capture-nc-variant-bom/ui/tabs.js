import { bf } from "./sdk.js";

const byId = (id) => document.getElementById(id);
const tabs = [...document.querySelectorAll('[role="tab"]')];

function activate(tab) {
  if (tab.id !== 'tab-bom' && !requireVariant()) return false;
  for (const candidate of tabs) {
    const active = candidate === tab;
    candidate.setAttribute("aria-selected", String(active));
    candidate.tabIndex = active ? 0 : -1;
    byId(candidate.getAttribute("aria-controls")).hidden = !active;
  }
  return true;
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener("click", () => activate(tab));
  tab.addEventListener("keydown", (event) => {
    const target = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (typeof target !== "number") return;
    event.preventDefault();
    if (activate(tabs[target])) tabs[target].focus();
  });
}

const messageTimers = new Map();
function showMessage(element, pending = false) {
  clearTimeout(messageTimers.get(element));
  element.hidden = false;
  if (!pending) {
    messageTimers.set(element, setTimeout(() => {
      element.hidden = true;
      messageTimers.delete(element);
    }, 5000));
  }
}

const propertyStatus = byId("bom-property-status");
const addColumns = byId("bom-add");
const removeColumn = byId("bom-remove");
const moveUp = byId("bom-up");
const moveDown = byId("bom-down");
const properties = byId("bom-properties");

const createDialog = byId("create-dialog");
const createError = byId("create-error");
byId("open-create").addEventListener("click", () => {
  createError.hidden = true;
  createDialog.showModal();
});
byId("close-create").addEventListener("click", () => createDialog.close());

const columnList = byId("bom-column-order");
let selectedColumns = [];
let propertyDesignPath;
const fixedColumns = ['Status', 'FittedQty', 'DesignQty', 'References'];
function showColumns(extra) {
  columnList.replaceChildren(...[...fixedColumns, ...extra].map((name, i) => {
    const option = new Option(`${i + 1}. ${name}`, name);
    option.disabled = i < fixedColumns.length;
    return option;
  }));
}
showColumns([]);

function updateColumnButtons() {
  const index = columnList.selectedIndex - fixedColumns.length;
  addColumns.disabled = properties.disabled || properties.selectedIndex < 0;
  removeColumn.disabled = columnList.disabled || index < 0;
  moveUp.disabled = removeColumn.disabled || index === 0;
  moveDown.disabled = removeColumn.disabled || index === selectedColumns.length - 1;
}

function renderColumns(index = -1) {
  const selected = new Set(selectedColumns);
  for (const option of properties.options) {
    option.disabled = selected.has(option.value);
    if (option.disabled) option.selected = false;
  }
  showColumns(selectedColumns);
  columnList.selectedIndex = index < 0 || !selectedColumns.length ? -1 : fixedColumns.length + Math.min(index, selectedColumns.length - 1);
  columnList.disabled = !selectedColumns.length;
  updateColumnButtons();
  updateActions();
  showMessage(propertyStatus);
  propertyStatus.textContent = JSON.stringify(selectedColumns).length > 16384 ? "所选属性过多，请移除部分属性。" :
    `已读取 ${properties.options.length} 项，已选 ${selectedColumns.length} 项。左侧可用 Ctrl 或 Shift 多选。`;
}

properties.addEventListener("change", updateColumnButtons);
columnList.addEventListener("change", updateColumnButtons);
addColumns.addEventListener("click", () => {
  for (const option of properties.selectedOptions) {
    if (!option.disabled) selectedColumns.push(option.value);
  }
  renderColumns(selectedColumns.length - 1);
});
removeColumn.addEventListener("click", () => {
  const index = columnList.selectedIndex - fixedColumns.length;
  selectedColumns.splice(index, 1);
  renderColumns(index);
});
for (const [button, step] of [[moveUp, -1], [moveDown, 1]]) {
  button.addEventListener("click", () => {
    const index = columnList.selectedIndex - fixedColumns.length;
    const target = index + step;
    [selectedColumns[index], selectedColumns[target]] = [selectedColumns[target], selectedColumns[index]];
    renderColumns(target);
  });
}

async function loadProperties() {
  properties.disabled = columnList.disabled = true;
  updateColumnButtons();
  propertyStatus.textContent = "正在读取当前设计的器件属性，最多等待 60 秒…";
  try {
    await bf.ready();
    const { ir } = await bf.rpc("bf.ir.getSchematic", { projections: ["parts"] }, 60000);
    if (ir?.complete !== true || !ir.supportedFields?.includes("parts") || !Array.isArray(ir.parts)) {
      throw new Error("当前原理图快照不完整，无法获取完整属性列表");
    }
    const names = new Map();
    for (const part of ir.parts) {
      for (const name of Object.keys(part.effectiveProps ?? {})) {
        const key = name.toLowerCase();
        if (name.trim() && !["status", "fittedqty", "designqty", "references"].includes(key) && !names.has(key)) {
          names.set(key, name);
        }
      }
    }
    if (!ir.parts.length) {
      propertyStatus.textContent = "当前快照没有器件。";
      return;
    }
    const defaults = ["part number", "value", "pcb footprint"];
    const ordered = [...defaults.filter((key) => names.has(key)),
      ...[...names.keys()].filter((key) => !defaults.includes(key)).sort((a, b) => a.localeCompare(b))];
    let sourcePath = ir.dsnPath;
    if (!sourcePath || !/[\\/]/.test(sourcePath)) {
      const nativePath = await resolveDesignPath();
      if (sourcePath && pathKey(nativePath).split("/").pop() !== pathKey(sourcePath)) throw new Error("当前工程与属性快照不一致");
      sourcePath = nativePath;
    }
    if (properties.childElementCount && pathKey(sourcePath) === pathKey(propertyDesignPath)) {
      selectedColumns = selectedColumns.map((name) => names.get(name.toLowerCase())).filter(Boolean);
    } else {
      selectedColumns = defaults.map((key) => names.get(key)).filter(Boolean);
    }
    propertyDesignPath = sourcePath;
    properties.replaceChildren(...ordered.map((key) => new Option(names.get(key), names.get(key))));
    properties.disabled = false;
    renderColumns();
  } catch (error) {
    if (error.code === "RPC_TIMEOUT") {
      propertyStatus.textContent = "读取属性超时（60 秒）。请确认 Capture 已打开设计、没有待处理的对话框，并检查 BoomFlow 连接后重新打开插件。";
    } else if (error.message.includes("No BoomFlow v2 Named Pipe bridge session")) {
      propertyStatus.textContent = "Capture 桥接未连接。请在 BoomFlow 重新部署 Cadence Hooks，保存工程并重启 Capture。";
    } else {
      propertyStatus.textContent = `无法读取属性：${error.message}`;
    }
  } finally {
    if (properties.disabled) {
      showMessage(propertyStatus);
      properties.replaceChildren();
      showColumns([]);
      propertyDesignPath = '';
    }
  }
}

const ncForm = byId("nc-settings-form");
const ncPrefix = byId("nc-prefix");
const ncCross = byId("nc-cross");

function updateNcSettings() {
  byId("nc-prefix-preview").textContent = `${ncPrefix.value}10k`;
  byId("nc-width").disabled = !ncCross.checked;
}

ncForm.addEventListener("input", updateNcSettings);
ncForm.addEventListener("reset", () => setTimeout(updateNcSettings, 0));
ncForm.addEventListener("submit", (event) => event.preventDefault());
updateNcSettings();

const refresh = byId("refresh-selection");
const status = byId("capture-selection");
const refsInput = byId("refs");

refresh.addEventListener("click", refreshSelection);
async function refreshSelection() {
  refresh.disabled = true;
  selectionPath = "";
  updateActions();
  showMessage(status, true);
  status.textContent = "正在读取 Capture 选区…";
  refsInput.value = "";
  try {
    await bf.ready();
    const parts = await readSelection();
    if (!parts.length) {
      status.textContent = "Capture 原生选区返回 0 个器件。请检查选中的是否为器件本体，而非位号、文字或图形。";
      return;
    }
    const refs = [...new Set(parts.map((part) => part.refdes))].sort();
    const csv = refs.join(",");
    const validRefs = csv.length <= 512 && refs.every((ref) => /^[A-Za-z0-9_.-]{1,48}$/.test(ref));
    status.textContent = validRefs ? `选中位号：${refs.join("、")}` :
      "位号过多或格式不符合原生工具要求，请调整选区后刷新。";
    if (validRefs) {
      selectionPath = await resolveDesignPath();
      selectionIdentity = partIdentity(parts);
      refsInput.value = csv;
    }
  } catch (error) {
    status.textContent = `无法读取选区：${error.message}`;
  } finally {
    if (!refsInput.value) showMessage(status);
    refresh.disabled = false;
    updateActions();
  }
}

const notice = byId("native-status");
const variants = byId("variants");
const selectedVariant = () => variants.querySelector('input:checked')?.value || '';
const marks = document.querySelectorAll("[data-mark]");
const assembly = document.querySelectorAll("[data-cis]");
let selectionPath = "";
let selectionIdentity;
let designPath = "";
let active = "";
let busy = false;
const pathKey = path => (path || "").replaceAll("\\", "/").toLowerCase();

function variantPrompt() {
  if (!designPath) return '请先在 Capture 中打开已保存的原理图工程，再重新打开插件。';
  return variants.childElementCount ? '请先在变种 BOM 列表中选中一个变种。' : '请先创建并选中变种 BOM。';
}

function requireVariant() {
  if (busy || refresh.disabled) return false;
  if (active && selectedVariant() === active) return true;
  activate(byId('tab-bom'));
  notice.textContent = variantPrompt();
  showMessage(notice);
  notice.scrollIntoView({ block: 'nearest' });
  return false;
}

document.addEventListener('click', event => {
  if (!event.target.closest('#panel-nc button, .export-footer button')) return;
  if (!requireVariant()) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);

function updateActions() {
  const locked = busy || refresh.disabled;
  variants.disabled = locked;
  byId("open-create").disabled = locked || !designPath;
  byId("export").disabled = locked;
  for (const button of [...marks, ...assembly]) button.disabled = locked;
  byId("assembly-status").textContent = active ? `当前启用：${active}。同步范围为整个工程，无需选择器件，不改变 CIS 装配状态。` : "操作时自动检查当前启用的 CIS 变种。";
}
updateActions();
ncForm.addEventListener("reset", () => setTimeout(() => {
  selectionPath = "";
  refsInput.value = "";
  status.textContent = "请重新刷新选区。";
  showMessage(status);
  updateActions();
}, 0));

async function resolveDesignPath() {
  const { designPath: path } = await invoke("nc_design_path");
  if (!/^(?:[a-z]:\/|\/\/).+\.dsn$/.test(pathKey(path))) throw new Error("无法确认活动工程，请在 Capture 中选中已保存的 DSN。");
  return path;
}

async function readSelection() {
  const { selectedCount, items } = await invoke("nc_inspect");
  if (!Array.isArray(items) || selectedCount !== items.length || items.some(p => !p || typeof p.refdes !== "string")) {
    throw new Error("Capture 原生选区数据不完整，已停止操作。");
  }
  return items;
}

function partIdentity(parts) {
  return JSON.stringify(parts.map(p => JSON.stringify([p.refdes, p.occId, p.hierPath])).sort());
}

async function invoke(commandId, args = {}) {
  const result = await bf.rpc("bf.command.invoke", { commandId, args }, 135000);
  if (result.status !== "committed" || result.sessionBlocked || !result.response) {
    throw new Error(`宿主未确认完成（${result.status}），请检查 Capture 后再操作。`);
  }
  return result.response;
}

async function run(task) {
  if (busy) return;
  busy = true;
  let keepNotice = false;
  const starting = !byId('startup').hidden;
  if (!starting) showMessage(notice, true);
  byId('sync-result').hidden = true;
  refresh.disabled = true;
  updateActions();
  try {
    await bf.ready();
    const { hostVersion } = await bf.host.info();
    if (/^0\.4\.[0-5](?:$|[-+])/.test(hostVersion)) {
      throw new Error(`BoomFlow ${hostVersion} 仅支持本页只读功能。请升级到支持 bf.command.invoke 的版本（0.4.6 起）。`);
    }
    notice.textContent = "正在执行 Capture 命令，请勿切换设计或选区…";
    notice.textContent = await task();
  } catch (error) {
    const unnumbered = /Unannotated or unsupported occurrence reference: ([\w.-]+\?+)(?=\s|$|[";])/.exec(error.message);
    if (/Unverified existing CIS group|Conflicting CIS ownership marker|Existing group is not the expected dedicated group/.test(error.message)) {
      notice.textContent = '同名 CIS 组或归属标记无法确认，未覆盖。请换一个变种名称。';
    } else if (/Dedicated group is referenced|Dedicated group contains manual/.test(error.message)) {
      notice.textContent = '同名 CIS 组被其他变种引用或含手动链接，未修改。请换一个变种名称。';
    } else if (error.message.includes('Schematic and CIS occurrence coverage differ')) {
      keepNotice = true;
      const diff = /counts=(\d+),(\d+); missing=(\d+):([^;]*); extra=(\d+):([^;]*);/.exec(error.message);
      let message = '未创建变种：原理图与 CIS 分组中的器件记录不一致。';
      if (diff) {
        const [, total, cis, missing, refs, extra, ids] = diff;
        message += `原理图 ${total} 条，CIS ${cis} 条。`;
        if (+missing) message += `CIS 缺少 ${missing} 条（位号#ID）：${refs}${+missing > 10 ? '…' : ''}。`;
        if (+extra) message += `仅 CIS 有 ${extra} 条（ID）：${ids}${+extra > 10 ? '…' : ''}。`;
      }
      notice.textContent = message + '请在 CIS Part Manager 中核对器件和分组后重试。';
      if (error.message.includes('could not restore')) notice.textContent += '未能恢复原变种，请检查当前启用的变种。';
    } else if (unnumbered) {
      notice.textContent = `有尚未分配正式位号的器件：${unnumbered[1]}。请在 Capture 中分配正式位号后重试。`;
    } else if (error.message.includes('CIS variant already exists')) {
      notice.textContent = '同名变种仍存在，请检查 Part Manager 或换一个名称。';
    } else if (error.message.includes("Ambiguous Capture design")) {
      notice.textContent = "无法唯一确定工程。请在 Capture 项目管理器中选中目标 DSN，重新获取变种。";
    } else if (error.message.includes("Active Capture design is unavailable")) {
      notice.textContent = "未找到活动设计。请在 Capture 项目管理器中选中已保存的 DSN，打开一页原理图后重新获取变种。";
    } else {
      notice.textContent = error.code === "RPC_TIMEOUT" ? "操作超时，结果未确认。请先检查 Capture，不要重复执行。" : `操作失败：${error.message}`;
    }
  } finally {
    busy = false;
    refresh.disabled = false;
    updateActions();
    showMessage(notice, keepNotice);
    notice.scrollIntoView({ block: "nearest" });
  }
}

function displayActive() {
  byId("cis-status").hidden = true;
}

async function listVariants() {
  designPath = active = "";
  variants.replaceChildren();
  const cisStatus = byId('cis-status');
  showMessage(cisStatus, true);
  cisStatus.textContent = '正在读取变种…';
  const data = await invoke('nc_variant_list').finally(() => {
    cisStatus.hidden = true;
  });
  if (!data.designPath || !Array.isArray(data.variants) || typeof data.activeVariant !== "string") throw new Error("变种列表不完整。");
  designPath = data.designPath;
  active = data.activeVariant;
  for (const name of data.variants) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'variant';
    radio.value = name;
    radio.checked = name === active;
    label.append(radio, name);
    variants.append(label);
  }
  displayActive();
  return data.variants.length ? "点击列表中的变种即可启用。" : "当前设计没有变种，可创建新变种。";
}

function autoRead() {
  if (busy || refresh.disabled) return;
  const step = byId('startup-step');
  run(async () => {
    step.textContent = '1/2 · 正在读取变种 BOM 列表…';
    try { return await listVariants(); }
    finally {
      step.textContent = '2/2 · 正在读取器件属性…';
      await loadProperties();
    }
  }).finally(() => { byId('startup').hidden = true; });
}
autoRead();

byId("confirm-create").addEventListener("click", () => {
  const name = byId("new-name");
  name.value = name.value.trim();
  if (!name.checkValidity()) {
    createError.textContent = "名称须以英文字母开头，只能包含英文字母、数字和短横线，最多 24 个字符。";
    showMessage(createError);
    name.focus();
    return;
  }
  const variant = name.value;
  createDialog.close();
  run(async () => {
    await invoke("nc_variant_bom", { designPath, variant });
    const message = `已创建变种 ${variant}`;
    try { await listVariants(); }
    catch (error) { return `${message}。刷新失败：${error.message}`; }
    return message;
  });
});

variants.addEventListener('change', () => {
  const variant = selectedVariant();
  if (!variant || variant === active) return;
  run(async () => {
    try {
      const data = await invoke('nc_variant_activate', { designPath, variant });
      if (data.activeVariant !== variant) throw new Error('CIS 未确认启用目标变种。');
      active = data.activeVariant;
    } catch (error) {
      await listVariants();
      throw error;
    }
    displayActive();
    selectionPath = '';
    refsInput.value = '';
    status.textContent = '已切换设计。请在原理图页选中器件，点击操作时将自动读取。';
    showMessage(status);
    return '变种已切换。';
  });
});

byId("export").addEventListener("click", () => run(async () => {
  const variant = selectedVariant();
  const args = { designPath, variant };
  if (propertyDesignPath) {
    if (pathKey(propertyDesignPath) !== pathKey(designPath)) return "属性和变种来自不同工程，请重新获取变种和属性。";
    args.exportProperties = JSON.stringify(selectedColumns);
    if (args.exportProperties.length > 16384) return "导出列过多，请减少属性后再导出。";
  }
  const data = await invoke("nc_variant_export", args);
  return `已导出 ${variant}：贴装 ${data.mountedCount}，已排除 NC ${data.ncCount}。${data.outputPath}`;
}));

const hotkeys = byId("nc-hotkeys");
const keyHint = byId("binding-hint");
const bindings = [...ncForm.querySelectorAll('[data-bind]')];
const defaults = bindings.map(button => button.textContent);
let keys = [...defaults];
let recording = -1;
let edited = false;
const storageKey = 'ncBindings';
function renderKeys(message = '') {
  bindings.forEach((button, index) => {
    button.disabled = !hotkeys.checked;
    button.textContent = index === recording ? '请按组合键' : keys[index];
  });
  keyHint.textContent = message || (hotkeys.checked ? '点击按键后按下新组合：Ctrl、Alt、Shift 可组合使用，搭配字母、数字或 F1–F12。Esc 取消。' : '');
}
let saving = Promise.resolve();
function saveKeys() {
  edited = true;
  recording = -1;
  renderKeys();
  const data = { enabled: hotkeys.checked, keys: [...keys] };
  saving = saving.then(() => bf.storage.set(storageKey, data)).catch(() => {
    keyHint.textContent = '设置未能保存，仅本次打开有效。';
  });
}
bf.ready().then(() => bf.storage.get(storageKey)).then(data => {
  if (edited || !Array.isArray(data?.keys) || data.keys.length !== bindings.length ||
      new Set(data.keys).size !== bindings.length || !data.keys.every(key => /^(?:(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?F(?:[1-9]|1[0-2])|(?:Ctrl\+(?:Alt\+)?(?:Shift\+)?|Alt\+(?:Shift\+)?|Shift\+)[A-Z0-9])$/.test(key))) return;
  keys = data.keys;
  hotkeys.checked = data.enabled === true;
  renderKeys();
}).catch(() => {});
hotkeys.addEventListener('change', saveKeys);
ncForm.addEventListener('reset', () => {
  keys = [...defaults];
  hotkeys.checked = false;
  saveKeys();
});
bindings.forEach((button, index) => {
  button.addEventListener('click', () => {
    recording = index;
    renderKeys();
  });
  button.addEventListener('blur', () => {
    if (recording === index) { recording = -1; renderKeys(); }
  });
});
window.addEventListener('focus', () => {
  if (hotkeys.checked && !byId('panel-nc').hidden && !busy && !refresh.disabled && recording < 0) {
    byId('capture-selection').setAttribute('tabindex', '-1');
    status.focus({ preventScroll: true });
  }
});
document.addEventListener('keydown', event => {
  if (!hotkeys.checked || byId('panel-nc').hidden || event.isComposing || event.defaultPrevented ||
      document.querySelector('dialog[open]') || event.target.closest?.('input[type=text],textarea,select,[contenteditable]')) return;
  if (event.key === 'Escape' && recording !== -1) {
    recording = -1;
    renderKeys();
    return;
  }
  if (event.metaKey) return;
  const code = /^(?:Key([A-Z])|Digit([0-9])|(F(?:[1-9]|1[0-2])))$/.exec(event.code);
  if (!code) return;
  const modifiers = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift'].filter(Boolean);
  if (!modifiers.length && !code[3]) {
    if (recording >= 0) renderKeys('字母或数字需要搭配 Ctrl、Alt 或 Shift。');
    return;
  }
  const key = [...modifiers, code[1] || code[2] || code[3]].join('+');
  const index = keys.indexOf(key);
  if (recording < 0 && index < 0) return;
  event.preventDefault();
  if (event.repeat || busy) return;
  if (recording >= 0) {
    if (index >= 0 && index !== recording) return renderKeys('该快捷键已占用，请换一个。');
    keys[recording] = key;
    saveKeys();
    return;
  }
  const action = [...marks].find(button => button.dataset.mark === bindings[index].dataset.bind);
  if (!action.disabled) action.click();
});

for (const button of [...marks, ...assembly]) {
  button.addEventListener("click", async () => {
    const mode = button.dataset.cis || button.dataset.mark;
    const syncResult = byId('sync-result');
    syncResult.hidden = mode !== 'sync';
    const appearance = { width: ncCross.checked ? byId('nc-width').value : 'OFF',
      partNumberPrefix: byId('nc-part-number').checked ? '1' : '0',
      valuePrefix: ncPrefix.value || 'NC/', greyPart: byId('nc-grey').checked ? '1' : '0' };
    if (mode === 'sync') {
      const expectedPath = designPath;
      await run(async () => {
        syncResult.textContent = '正在读取当前变种并同步全工程标记…';
        showMessage(syncResult, true);
        await listVariants();
        if (!active || selectedVariant() !== active) {
          activate(byId('tab-bom'));
          return variantPrompt();
        }
        if (expectedPath && pathKey(expectedPath) !== pathKey(designPath)) throw new Error('活动工程已切换，请核对当前工程和变种后再同步。');
        const data = await invoke('nc_variant_nc', { designPath, variant: active, mode: 'syncAll', ...appearance });
        const summary = `${active}：全工程 NC ${data.markedCount}，贴装 ${data.clearedCount}，叉号变更 ${data.crossChangedCount}。`;
        return summary + (data.crossWarning ? `部分标记未同步：${data.crossWarning}` : '同步完成，未修改 CIS 装配状态。');
      });
      syncResult.textContent = notice.textContent;
      showMessage(syncResult);
      syncResult.scrollIntoView({ block: 'nearest' });
      return;
    }
    await refreshSelection();
    const refs = refsInput.value;
    if (!selectionPath || !refs) {
      showMessage(status);
      status.scrollIntoView({ block: "nearest" });
      return;
    }
    if (pathKey(selectionPath) !== pathKey(designPath)) {
      status.textContent = "选区和变种不属于同一工程。请重新获取目标工程的变种。";
      showMessage(status);
      status.scrollIntoView({ block: "nearest" });
      return;
    }
    const params = { designPath, variant: active, mode, refs, ...appearance };
    await run(async () => {
      if (pathKey(await resolveDesignPath()) !== pathKey(selectionPath) ||
          partIdentity(await readSelection()) !== selectionIdentity) throw new Error("设计或选区已变化，请重新刷新。");
      const data = await invoke("nc_variant_nc", params);
      const result = `${active}：Do Not Stuff ${data.markedCount}，贴装 ${data.clearedCount}，叉号变更 ${data.crossChangedCount}。`;
      return data.crossWarning ? `${result}标记未完全同步，请勿重复切换。${data.crossWarning}` : result;
    });
  });
}
