// BoomFlow managed QuickJS-ng command: boomflow_footprint_compare_run
// Validates two footprint library snapshots (summary level) and returns a
// lightweight classification report. Detailed geometry diffing runs in the
// isolated WebUI iframe (ui/compare.js) to stay inside sandbox budgets.

var SNAPSHOT_SCHEMA = "boomflow.footprint-library-snapshot/v1";
var REPORT_SCHEMA = "boomflow.footprint-compare.report/v1";

function normalizeKey(item) {
  var key = item && typeof item.nameKey === "string" ? item.nameKey : "";
  if (!key && item && typeof item.name === "string") {
    key = item.name.trim().toLowerCase();
  }
  return key;
}

function collectItems(snapshot, label) {
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error(label + " snapshot is missing");
  }
  if (snapshot.schema !== SNAPSHOT_SCHEMA) {
    throw new Error(label + " snapshot schema mismatch: expected " + SNAPSHOT_SCHEMA);
  }
  var entries = Array.isArray(snapshot.items) ? snapshot.items : [];
  var map = {};
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i] || {};
    var item = entry.item || {};
    var key = normalizeKey(item);
    if (!key) continue;
    if (!map[key]) {
      map[key] = {
        name: typeof item.name === "string" ? item.name : key,
        pinCount: typeof item.pinCount === "number" ? item.pinCount : 0,
        widthMm: typeof item.widthMm === "number" ? item.widthMm : 0,
        heightMm: typeof item.heightMm === "number" ? item.heightMm : 0
      };
    }
  }
  return map;
}

function sortedKeys(map) {
  var keys = [];
  for (var k in map) {
    if (Object.prototype.hasOwnProperty.call(map, k)) keys.push(k);
  }
  keys.sort();
  return keys;
}

function num(v) {
  return typeof v === "number" && isFinite(v) ? v : 0;
}

function plan(ctx) {
  var args = (ctx && ctx.args) || {};
  var tolMm = num(args.tolMm);
  if (!(tolMm > 0)) tolMm = 0.01;
  if (tolMm < 0.0001) tolMm = 0.0001;
  if (tolMm > 1) tolMm = 1;

  var oldMap = collectItems(args.oldSnapshot, "old");
  var newMap = collectItems(args.newSnapshot, "new");
  var oldKeys = sortedKeys(oldMap);
  var newKeys = sortedKeys(newMap);
  var seen = {};
  var keys = [];
  var i;
  for (i = 0; i < oldKeys.length; i++) {
    seen[oldKeys[i]] = true;
    keys.push(oldKeys[i]);
  }
  for (i = 0; i < newKeys.length; i++) {
    if (!seen[newKeys[i]]) {
      seen[newKeys[i]] = true;
      keys.push(newKeys[i]);
    }
  }
  keys.sort();

  var added = 0;
  var removed = 0;
  var summaryChanged = 0;
  var sameMeta = 0;
  var addedNames = [];
  var removedNames = [];
  var changed = [];

  for (i = 0; i < keys.length; i++) {
    var key = keys[i];
    var o = oldMap[key];
    var n = newMap[key];
    if (!o && n) {
      added++;
      addedNames.push(n.name);
      continue;
    }
    if (o && !n) {
      removed++;
      removedNames.push(o.name);
      continue;
    }
    if (!o || !n) continue;
    var reasons = [];
    if (o.pinCount !== n.pinCount) {
      reasons.push("引脚数 " + o.pinCount + "→" + n.pinCount);
    }
    if (Math.abs(num(o.widthMm) - num(n.widthMm)) > tolMm) {
      reasons.push("宽度 " + num(o.widthMm).toFixed(2) + "→" + num(n.widthMm).toFixed(2) + " mm");
    }
    if (Math.abs(num(o.heightMm) - num(n.heightMm)) > tolMm) {
      reasons.push("高度 " + num(o.heightMm).toFixed(2) + "→" + num(n.heightMm).toFixed(2) + " mm");
    }
    if (reasons.length > 0) {
      summaryChanged++;
      if (changed.length < 200) {
        changed.push({ name: n.name || o.name || key, reasons: reasons });
      }
    } else {
      sameMeta++;
    }
  }

  var report = {
    schema: REPORT_SCHEMA,
    tolMm: tolMm,
    oldCount: oldKeys.length,
    newCount: newKeys.length,
    total: keys.length,
    added: added,
    removed: removed,
    summaryChanged: summaryChanged,
    sameMeta: sameMeta,
    addedNames: addedNames,
    removedNames: removedNames,
    changed: changed
  };
  console.log("footprint compare summary: added=" + added + " removed=" + removed + " changed=" + summaryChanged + " same=" + sameMeta);
  return { operations: [], report: report };
}

module.exports = { plan: plan };
