import {
  ruleGroups,
  reportGroups,
  choiceList,
  toggleChoice,
  ercLabels,
  ercKeys,
  cycleErc,
  readMatrix,
  exceptionCodes,
  settingsDiff,
  initialOptions,
  validReportPath
} from "./rules.js";

const create = (tag, title, cls) => {
  const el = document.createElement(tag);
  if (title != null) el.textContent = title;
  if (cls) el.className = cls;
  return el;
};
function checkbox(title, current, set, disabled = false) {
  const input = create("input");
  input.type = "checkbox";
  input.checked = current;
  input.disabled = disabled;
  input.setAttribute("aria-label", title);
  input.onchange = () => set(input.checked);
  return input;
}
export function settings(el, snapshot, onDone, submit) {
  if (!snapshot?.config || !snapshot.revision) throw Error("当前版本未返回原生配置。");
  const draft = initialOptions(snapshot.config, snapshot.path);
  const tabs = create("div", null, "line tabs"),
    body = create("div", null, "settingsBody"),
    footer = create("div", null, "line settingsFooter"),
    note = create("small");
  const actions = [
    ["运行选项", options],
    ["规则设置", () => rules(false)],
    ["报告设置", () => rules(true)],
    ["ERC 矩阵", matrix],
    ["例外设置", exceptions]
  ];
  let active = 1;
  const change = (k, v) => {
    draft[k] = v;
    refresh();
  };
  function refresh() {
    const delta = settingsDiff(snapshot.config, draft);
    const count = Object.keys(delta).length;
    note.textContent =
      (count ? count + " 项待保存" : "与 Capture 一致") +
      (delta.ReportFileName ? " · 请核对报告路径" : "");
    save.disabled = !count;
    run.disabled = draft.Action === "1";
  }
  const button = (s, click, cls) => {
    const b = create("button", s, cls);
    b.onclick = click;
    return b;
  };
  function request(run) {
    if (!validReportPath(String(draft.ReportFileName)) && draft.Action !== "1") {
      show(0);
      note.textContent = "请选择有效的 .DRC 文件路径。";
      return;
    }
    submit(settingsDiff(snapshot.config, draft), run);
  }
  const save = button("应用设置", () => request(false));
  const run = button("转到原生运行", () => request(true), "primary");
  footer.append(note, button("返回结果", onDone), save, run);
  function show(idx) {
    active = idx;
    tabs.replaceChildren(
      ...actions.map(([name], i) => button(name, () => show(i), i === active ? "selected" : ""))
    );
    body.replaceChildren();
    actions[idx][1]();
    body.scrollTop = 0;
    refresh();
  }
  function options() {
    const list = create("div", null, "optionList");
    const choice = (label, key, choices) => {
      if (!(key in draft)) return;
      const row = create("label", label),
        select = create("select");
      choices.forEach((s, i) => select.append(new Option(s, String(i))));
      select.value = String(draft[key]);
      select.onchange = () => change(key, select.value);
      row.append(select);
      list.append(row);
    };
    choice("实时 DRC", "RunOnlineRules", ["关闭", "打开"]);
    choice("运行范围", "Scope", ["整个设计", "所选对象"]);
    choice("执行操作", "Action", ["运行原生检查", "清除标记（仅在 Capture 中确认）"]);
    choice("属性读取", "Mode", ["层次实例 Occurrence", "器件实例 Instance"]);
    choice("警告", "DRCMarkerForWarnings", ["只记录", "生成 DRC 标记"]);
    choice("已豁免项", "PreserveWaivedDRC", ["不保留", "保留"]);
    const label = create("label", "附加输出"),
      sel = create("select");
    ["不显示", "报告文件", "DRC 窗口", "报告和窗口"].forEach((s, i) =>
      sel.append(new Option(s, String(i)))
    );
    sel.value = draft.ShowDRCOutput === "0" ? "0" : draft.ShowDRCOutputType;
    sel.onchange = () => {
      change("ShowDRCOutput", sel.value === "0" ? "0" : "1");
      if (sel.value !== "0") change("ShowDRCOutputType", sel.value);
    };
    label.append(sel);
    list.append(label);
    const path = create("label", "报告路径"),
      file = create("input");
    file.type = "text";
    file.value = String(draft.ReportFileName || "");
    file.oninput = () => change("ReportFileName", file.value);
    path.append(file);
    list.append(path);
    list.append(
      create(
        "p",
        "设置由 Capture 保存。正式运行、标记清除和报告覆盖均以 Capture 的最终确认为准。生成后可在检查页导入 .DRC 文件。",
        "sub"
      )
    );
    body.append(list);
  }
  function rules(reports) {
    const container = create("div", null, "groups");
    for (const group of reports ? reportGroups : ruleGroups) {
      const col = create("div", null, "ruleCard"),
        enabled = draft[group.key] === "1";
      const row = create("div", null, "ruleHead");
      row.append(
        checkbox(
          group.title,
          enabled,
          (v) => {
            change(group.key, v ? "1" : "0");
            show(active);
          },
          !(group.key in draft)
        ),
        create("strong", group.title)
      );
      row.append(create("small", reports ? "启用" : "批量"));
      if (!reports) row.append(create("small", "实时"));
      col.append(row);
      for (const spec of group.rules) {
        const item = create("div", null, "ruleItem");
        item.append(create("span", spec.label));
        for (const mode of reports ? ["batch"] : ["batch", "online"]) {
          const key = spec[mode],
            title = spec.label + " · " + (reports ? "报告" : mode === "batch" ? "批量" : "实时");
          const cell = create("span");
          if (!key || !(key in draft)) cell.textContent = "—";
          else
            cell.append(
              checkbox(
                title,
                spec.custom ? choiceList(draft[key]).includes(spec.custom) : draft[key] === "1",
                (v) => {
                  change(
                    key,
                    spec.custom ? toggleChoice(draft[key], spec.custom, v) : v ? "1" : "0"
                  );
                },
                !enabled
              )
            );
          item.append(cell);
        }
        col.append(item);
      }
      container.append(col);
    }
    body.append(container);
  }
  function matrix() {
    const data = readMatrix(draft.ERCMatrix),
      fallback = readMatrix(draft.DefaultERCMatrix);
    if (!data) {
      body.append(create("p", "未读取到完整 ERC 矩阵。"));
      return;
    }
    const heading = create("div", null, "line");
    heading.append(create("span", "双向同步。单击在允许、W 警告、E 错误之间切换。"));
    if (fallback)
      heading.append(
        button("恢复默认", () => {
          change("ERCMatrix", fallback);
          show(active);
        })
      );
    const hover = create("p", "选择引脚和端口类型", "sub");
    const table = create("table", null, "matrix"),
      head = create("tr");
    head.append(create("th", "引脚类型"));
    for (let i = 0; i < 16; i++) head.append(create("th", String(i + 1)));
    table.append(head);
    ercKeys.forEach((key, r) => {
      const row = create("tr");
      row.append(create("th", ercLabels[r] + " · " + (r + 1)));
      for (let c = 0; c <= r; c++) {
        const cell = create("td"),
          title = ercLabels[r] + " × " + ercLabels[c],
          v = data[key][c];
        const control = button(
          v === "-" ? "·" : v,
          () => {
            draft.ERCMatrix = cycleErc(draft.ERCMatrix, r, c);
            const val = draft.ERCMatrix[key][c];
            control.textContent = val === "-" ? "·" : val;
            control.className = val;
            control.setAttribute("aria-label", title + " " + val);
            refresh();
          },
          v
        );
        control.title = title;
        control.setAttribute("aria-label", title + " " + v);
        control.onfocus = control.onmouseenter = () => (hover.textContent = title);
        cell.append(control);
        row.append(cell);
      }
      table.append(row);
    });
    body.append(heading, hover, table);
  }
  function exceptions() {
    body.append(create("p", "勾选仅需忽略的警告编号，保留其他规则。"));
    const activeCodes = choiceList(draft.IgnoreWarnings, ";");
    const container = create("div", null, "exceptions");
    for (const code of new Set([...exceptionCodes, ...activeCodes])) {
      const label = create("label", code);
      label.prepend(
        checkbox(code, activeCodes.includes(code), (v) =>
          change("IgnoreWarnings", toggleChoice(draft.IgnoreWarnings, code, v, ";"))
        )
      );
      container.append(label);
    }
    body.append(container);
  }
  show(active);
  el.replaceChildren(tabs, body, footer);
}
