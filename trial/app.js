import { openStorage, loadWorkspace, saveWorkspace, StaleWorkspaceError } from "./storage.js";
import { categories, modes, cases, principles, rulesVersion } from "./rules.js";
import {
  csvRows, emptyRecord, issues, maxInputBytes, readTask,
  readRecord, resultRows, taskKey, validateSpan,
} from "./model.js";
import { graphemeOffsets, locateManual, splitText, wholeSpan } from "./picker.js";

const at = (id) => document.getElementById(id);
const nodes = { title: at("ad-title"), text: at("ad-text") };
const catalogKey = "coding:catalog";
const taskStorage = (id) => "coding:task:" + id;
const progressStorage = (id) => "coding:progress:" + id;
const now = () => new Date().toISOString();
const blankProgress = () => ({
  revision: 0, index: 0, records: {}, scroll: {}, lockedAt: null,
});
let db;
let catalog = { revision: 0, tasks: [], selected: null };
let current;
let progress;
let savedRevision = 0;
let writes = Promise.resolve();
let writeError;
let catalogBusy = false;
let mode = "raw";
let granularity = "sentence";
let selection;
let anchor;
let nativeSpan;
let renderGeneration = 0;
let lastInteraction = 0;
let timeStart = 0;
let elapsedPending = 0;
let scrollTimeout;
let navigationEpoch = 0;
let viewReady = false;

const row = () => progress.records[progress.index] ?? emptyRecord();
const ad = () => current.task.ads[progress.index];
const editing = () => current && !at("work").hidden && !progress.lockedAt && !writeError;

function flash(message) {
  at("banner").textContent = message;
  at("banner").hidden = !message;
}

function showStatus() {
  let message = "仅本机保存 · 可离线编码";
  if (writeError instanceof StaleWorkspaceError) message = "同一任务已在另一页面更新 · 此页修改未覆盖已有记录";
  else if (writeError) message = "本机保存失败 · 请备份此页进度";
  else if (progress && progress.revision !== savedRevision) message = "正在保存到本机";
  else if (progress && at("tasks").hidden) message = "已保存到本机";
  at("status").textContent = message;
}

function saveProgress(changes) {
  if (writeError) return;
  elapsedPending ||= 0;
  let snapshot = { ...progress, ...changes, revision: progress.revision + 1 };
  if (elapsedPending >= 1 && !progress.lockedAt) {
    const existing = snapshot.records[progress.index] ?? emptyRecord();
    snapshot = {
      ...snapshot, records: { ...snapshot.records, [progress.index]: {
        ...existing, activeMs: existing.activeMs + Math.floor(elapsedPending),
      } },
    };
    elapsedPending = 0;
  }
  const key = progressStorage(current.id);
  const epoch = navigationEpoch;
  const expected = progress.revision;
  progress = snapshot;
  showStatus();
  writes = writes.then(async () => {
    if (writeError) return;
    try {
      await saveWorkspace(db, key, expected, snapshot);
      if (epoch === navigationEpoch) {
        savedRevision = snapshot.revision;
      }
    } catch (error) {
      writeError = error ?? new Error("保存失败");
      flash("本页有未写入的进度。请先下载本机备份。");
    }
    if (epoch === navigationEpoch) {
      showStatus();
      if (writeError) refreshControls();
    }
  });
}

function activeTime() {
  const clock = performance.now();
  if (editing() && timeStart && document.visibilityState === "visible" && document.hasFocus()) {
    elapsedPending += Math.max(0, Math.min(clock - timeStart, 5000, lastInteraction + 45000 - timeStart));
  }
  timeStart = clock;
}

function interact() {
  activeTime();
  lastInteraction = performance.now();
}

function persistReading() {
  if (!editing() || !viewReady) return;
  const y = Math.round(window.scrollY);
  if ((progress.scroll[progress.index] ?? 0) !== y || elapsedPending >= 1) {
    saveProgress({ scroll: { ...progress.scroll, [progress.index]: y } });
  }
}

function updateAnswer(change, rerender = false) {
  if (!editing()) return;
  interact();
  const before = row();
  const answer = { ...before.answer, ...change };
  const firstAt = before.firstAt ?? now();
  const edits = before.state === "complete"
    ? [...before.edits, { at: now(), event: "reopen" }] : before.edits;
  const updated = { ...before, answer, state: "draft", firstAt, lastAt: now(), edits };
  saveProgress({ records: { ...progress.records, [progress.index]: updated } });
  if (rerender) renderAnswer();
  else refreshControls();
}

function errors(messages = []) {
  const box = at("errors");
  box.hidden = messages.length === 0;
  box.replaceChildren(...messages.map((message) => element("p", message)));
  if (messages.length) box.scrollIntoView({ block: "nearest" });
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, label) {
  const control = element("button", text);
  control.type = "button";
  control.addEventListener("click", action);
  if (label) control.setAttribute("aria-label", label);
  return control;
}

function openTaskList() {
  at("work").hidden = true;
  at("tasks").hidden = false;
  document.title = "CLMD Annotation · 个人试编码";
  showStatus();
}

function renderSelection() {
  for (const node of Object.values(nodes)) {
    node.querySelectorAll(".picked").forEach((entry) => entry.classList.remove("picked"));
  }
  if (selection && mode === "split") {
    nodes[selection.source].querySelectorAll(".token").forEach((token) => {
      if (Number(token.dataset.end) > selection.start && Number(token.dataset.start) < selection.end) {
        token.classList.add("picked");
      }
    });
  }
  at("selection").hidden = !selection;
  at("selected-text").textContent = selection?.text ?? "";
  const valid = Boolean(selection?.text.trim()) && editing();
  at("pick-evidence").disabled = !valid;
  at("pick-major").disabled = !valid || row().answer.category !== "hard";
}

function selectToken(source, token) {
  if (!editing()) return;
  interact();
  if (!anchor || anchor.source !== source) {
    anchor = { source, ...token };
    selection = wholeSpan(ad(), source, token.start, token.end);
  } else {
    selection = wholeSpan(ad(), source, Math.min(anchor.start, token.start), Math.max(anchor.end, token.end));
    anchor = null;
  }
  renderSelection();
}

function fragmentNode(source, token) {
  const node = element("span", token.text, token.text.trim() ? "token" : "token blank");
  node.dataset.start = token.start;
  node.dataset.end = token.end;
  node.setAttribute("role", "button");
  node.tabIndex = token.text.trim() ? 0 : -1;
  node.onclick = () => selectToken(source, token);
  node.onkeydown = (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectToken(source, token);
    }
  };
  if (selection?.source === source && token.end > selection.start && token.start < selection.end) {
    node.classList.add("picked");
  }
  return node;
}

function drawSource() {
  const generation = ++renderGeneration;
  at("toggle-split").textContent = mode === "raw" ? "拆分文本" : "恢复原文";
  at("granularity").hidden = mode === "raw";
  at("pick-help").hidden = mode === "raw";
  at("work").dataset.mode = mode === "raw" ? "raw" : granularity;
  for (const [source, node] of Object.entries(nodes)) {
    const text = ad()[source];
    if (mode === "raw") {
      node.textContent = text;
    } else {
      node.replaceChildren();
      const tokens = splitText(text, granularity);
      function append(start) {
        if (generation !== renderGeneration) return;
        const limit = Math.min(start + 1200, tokens.length);
        node.append(...tokens.slice(start, limit).map((token) => fragmentNode(source, token)));
        if (limit < tokens.length) requestAnimationFrame(() => append(limit));
      }
      append(0);
    }
  }
  renderSelection();
}

function nativeSelection() {
  const native = window.getSelection();
  if (!current || !editing() || !native?.rangeCount || native.isCollapsed) return;
  const range = native.getRangeAt(0);
  const source = Object.keys(nodes).find((key) =>
    nodes[key].contains(range.startContainer) && nodes[key].contains(range.endContainer));
  if (!source) return;
  const preceding = document.createRange();
  preceding.selectNodeContents(nodes[source]);
  preceding.setEnd(range.startContainer, range.startOffset);
  const start = preceding.toString().length;
  const text = range.toString();
  const candidate = wholeSpan(ad(), source, start, start + text.length);
  if (text.trim() && candidate.text === text) nativeSpan = candidate;
}

function shift(boundary, amount) {
  if (!selection) return;
  const offsets = graphemeOffsets(ad()[selection.source]);
  const currentOffset = selection[boundary];
  const index = amount > 0
    ? offsets.findIndex((offset) => offset > currentOffset)
    : offsets.findLastIndex((offset) => offset < currentOffset);
  if (index < 0) return;
  const start = boundary === "start" ? offsets[index] : selection.start;
  const end = boundary === "end" ? offsets[index] : selection.end;
  if (start < end) selection = wholeSpan(ad(), selection.source, start, end);
  anchor = null;
  renderSelection();
}

function resetSelection() {
  anchor = null;
  selection = null;
  nativeSpan = null;
  if (current) renderSelection();
}

function addSpan(kind, span) {
  if (!editing()) return false;
  try {
    validateSpan(span, ad());
    const answer = row().answer;
    if (kind === "requiredMajors" && answer.category !== "hard") return false;
    const removeDuplicate = (entry) => {
      const original = kind === "evidence" ? entry : entry.original;
      return original.source === span.source && original.start === span.start && original.end === span.end;
    };
    if (answer[kind].some(removeDuplicate)) throw new Error("这段原文已经添加。");
    if (answer[kind].length >= 1000) throw new Error("单项最多可记录 1,000 个片段。");
    if (kind === "requiredMajors" && span.text.length > 5000) throw new Error("请将专业名称缩小到 5,000 字符以内。");
    const entry = kind === "evidence" ? span : { name: span.text, original: span };
    updateAnswer({ [kind]: [...answer[kind], entry] }, true);
    flash("");
    resetSelection();
    return true;
  } catch (error) {
    flash(error.message);
    return false;
  }
}

function manual(kind, field) {
  try {
    const source = locateManual(ad(), at(field).value);
    if (addSpan(kind, source)) at(field).value = "";
  } catch (error) {
    flash(error.message);
  }
}

function renderEntries(key, target) {
  const entries = row().answer[key];
  target.replaceChildren();
  entries.forEach((entry, index) => {
    const item = element("li");
    const span = key === "evidence" ? entry : entry.original;
    const content = key === "evidence" ? entry.text : entry.name;
    item.append(element("div", content));
    const source = span.source === "title" ? "标题" : "正文";
    const location = content === span.text ? source : source + "原文 · " + span.text;
    item.append(element("p", location, "muted"));
    if (!editing()) { target.append(item); return; }
    const controls = element("div", undefined, "item-actions");
    if (key === "requiredMajors") {
      controls.append(button("修正", () => {
        const input = element("input");
        input.value = entry.name;
        input.maxLength = 5000;
        input.setAttribute("aria-label", "修正专业名称");
        controls.replaceChildren(input, button("保存修正", () => {
          if (!input.value.trim()) { flash("必需专业名称不能为空。"); return; }
          updateAnswer({ [key]: entries.map((term, position) => position === index
            ? { ...term, name: input.value.trim() } : term) }, true);
        }), button("取消", renderAnswer));
        input.focus();
      }, "修正专业 " + (index + 1)));
    }
    controls.append(button("移除", () => updateAnswer(
      { [key]: entries.filter((_, position) => position !== index) }, true,
    ), "移除第 " + (index + 1) + (key === "evidence" ? "段证据" : "项专业")));
    item.append(controls);
    target.append(item);
  });
}

const completeCount = (value) => Object.values(value.records).filter(({ state }) => state === "complete").length;

function refreshControls() {
  if (!current) return;
  const record = row();
  const completed = completeCount(progress);
  const total = current.task.ads.length;
  at("position").textContent = "第 " + (progress.index + 1) + " 条 / " + total + " 条 · 已完成 " + completed + " 条";
  at("record-state").textContent = progress.lockedAt ? "已锁定" : record.state === "complete" ? "已完成" : "草稿";
  at("answer-fields").disabled = !editing();
  at("prev").disabled = progress.index === 0 || Boolean(writeError);
  at("jump").disabled = completed >= total || Boolean(writeError);
  at("next").disabled = Boolean(writeError) || (Boolean(progress.lockedAt) && progress.index === total - 1);
  at("next").textContent = progress.lockedAt ? "下一条" : progress.index === total - 1 ? "保存本条" : "保存并继续";
  at("submit").disabled = Boolean(progress.lockedAt || writeError) || completed !== total;
  at("submit").textContent = progress.lockedAt ? "已锁定" : "提交并锁定";
  at("hard-fields").hidden = record.answer.category !== "hard";
  at("note-label").textContent = record.answer.category === "uncertain" ? "备注（需说明无法判断的原因）" : "备注";
  renderSelection();
}

function renderAnswer() {
  const record = row();
  for (const radio of at("category").querySelectorAll("input")) radio.checked = radio.value === record.answer.category;
  at("unnamed").checked = record.answer.unnamedRequired;
  at("note").value = record.answer.note;
  renderEntries("evidence", at("evidence"));
  renderEntries("requiredMajors", at("majors"));
  const reference = current.task.mode === "training" && record.state === "complete" && ad().reference;
  at("reference").hidden = !reference;
  at("reference-text").textContent = reference ? reference.judgment + "\n" + reference.explanation : "";
  refreshControls();
}

function drawAd({ restore = true } = {}) {
  viewReady = false;
  clearTimeout(scrollTimeout);
  mode = "raw";
  resetSelection();
  at("ad-id").textContent = ad().id;
  at("task-name").textContent = current.task.title;
  at("manual-evidence").value = "";
  at("manual-major").value = "";
  drawSource();
  renderAnswer();
  errors();
  timeStart = performance.now();
  lastInteraction = timeStart;
  const y = restore ? progress.scroll[progress.index] ?? 0 : 0;
  requestAnimationFrame(() => {
    window.scrollTo(0, y);
    viewReady = true;
  });
}

async function setCatalog(changes) {
  const value = { ...catalog, ...changes, revision: catalog.revision + 1 };
  await saveWorkspace(db, catalogKey, catalog.revision, value);
  catalog = value;
}

async function renderList() {
  const list = at("task-list");
  list.replaceChildren();
  if (!catalog.tasks.length) list.append(element("p", "暂无任务。", "task-info"));
  for (const task of catalog.tasks) {
    const value = await loadWorkspace(db, progressStorage(task.id)) ?? blankProgress();
    const count = completeCount(value);
    const card = element("article", undefined, "panel task-card");
    card.append(
      element("h2", task.title + (task.restored ? "（恢复副本）" : "")),
      element("p", "招聘广告专业要求 · " + modes[task.mode] + " · " + count + " / " + task.total, "task-info"),
      element("p", value.lockedAt ? "已锁定 · 本机" : "本机保存 · 版本 " + task.version, "task-info"),
    );
    const bar = document.createElement("progress");
    bar.max = task.total;
    bar.value = count;
    bar.setAttribute("aria-label", "任务完成进度");
    card.append(bar);
    const action = button(value.lockedAt ? "查看" : count || value.revision ? "继续编码" : "开始编码", () => void openEntry(task.id));
    action.className = "open-task";
    card.append(action);
    list.append(card);
  }
}

async function openEntry(id, { remember = true } = {}) {
  if (catalogBusy || writeError) return;
  catalogBusy = true;
  try {
    await writes;
    const loaded = await loadWorkspace(db, taskStorage(id));
    if (!loaded) throw new Error("本机找不到任务内容。");
    const value = await loadWorkspace(db, progressStorage(id)) ?? blankProgress();
    if (remember && catalog.selected !== id) await setCatalog({ selected: id });
    navigationEpoch++;
    current = { ...loaded, id };
    progress = value;
    savedRevision = value.revision;
    elapsedPending = 0;
    at("tasks").hidden = true;
    at("work").hidden = false;
    flash("");
    drawAd();
  } catch (error) {
    flash(error.message);
  } finally {
    catalogBusy = false;
  }
}

async function leave() {
  activeTime();
  persistReading();
  await writes;
  if (writeError) return;
  try {
    await setCatalog({ selected: null });
    current = null;
    progress = null;
    openTaskList();
    await renderList();
    window.scrollTo(0, 0);
  } catch (error) { flash(error.message); }
}

function visit(index) {
  if (index < 0 || index >= current.task.ads.length || writeError) return;
  if (index === progress.index) return;
  activeTime();
  persistReading();
  if (progress.lockedAt) {
    progress = { ...progress, index };
  } else {
    saveProgress({ index });
  }
  flash("");
  drawAd();
}

function saveAndContinue() {
  if (progress.lockedAt) { visit(progress.index + 1); return; }
  if (!editing()) return;
  const record = row();
  let problems = issues(record.answer);
  try { readRecord(record, ad()); } catch (error) { problems = [...new Set([...problems, error.message])]; }
  if (problems.length) { errors(problems); return; }
  interact();
  if (record.state !== "complete") {
    const time = now();
    const updated = {
      ...record, state: "complete", firstAt: record.firstAt ?? time, lastAt: time,
      edits: [...record.edits, { at: time, event: "save" }],
    };
    saveProgress({ records: { ...progress.records, [progress.index]: updated } });
  }
  errors();
  if (current.task.mode === "training" && ad().reference && at("next").dataset.reviewed !== ad().id) {
    at("next").dataset.reviewed = ad().id;
    renderAnswer();
    at("reference").scrollIntoView({ block: "nearest" });
    return;
  }
  if (progress.index + 1 < current.task.ads.length) visit(progress.index + 1);
  else {
    renderAnswer();
    flash(completeCount(progress) === current.task.ads.length
      ? "本条已保存。全部完成后可提交并锁定。"
      : "本条已保存。可跳转到尚未完成的广告。");
  }
}

function exportFile(kind) {
  const task = current.task;
  const id = task.taskId.replace(/[^\p{L}\p{N}_-]/gu, "-").slice(0, 70);
  const rows = resultRows(task, progress.records, { coderId: "local-researcher", lockedAt: progress.lockedAt });
  const content = kind === "backup"
    ? JSON.stringify({ kind: "clmd-major-coding-backup", version: 1, task, progress })
    : kind === "csv" ? "\uFEFF" + csvRows(rows)
      : JSON.stringify({ kind: "clmd-major-coding-results", version: 1, exportedAt: now(), rows }, null, 2);
  const file = new Blob([content], { type: kind === "csv" ? "text/csv" : "application/json" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(file);
  link.href = url;
  link.download = id + "-" + kind + "-" + new Date().toISOString().replace(/[:.]/g, "-") + (kind === "csv" ? ".csv" : ".json");
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  flash("已发起下载，请在「文件」或 Downloads 中确认。");
}

async function parseFile(file) {
  if (file.size > maxInputBytes) throw new Error("文件大于 32 MiB，请拆分任务。");
  try { return JSON.parse((await file.text()).replace(/^\uFEFF/u, "")); }
  catch { throw new Error("无法读取任务 JSON。"); }
}

async function installTask(task, backup = null) {
  const baseId = taskKey(task);
  const id = backup ? baseId + ":backup:" + crypto.randomUUID() : baseId;
  const prev = await loadWorkspace(db, taskStorage(id));
  if (prev && JSON.stringify(prev.task) !== JSON.stringify(task)) {
    throw new Error("本机已有同一任务版本。正文变动后，请使用新的任务版本。");
  }
  if (!prev) await saveWorkspace(db, taskStorage(id), 0, { revision: 1, task });
  if (backup) await saveWorkspace(db, progressStorage(id), 0, { ...backup, revision: 1 });
  if (!catalog.tasks.some((entry) => entry.id === id)) {
    await setCatalog({ tasks: [...catalog.tasks, {
      id, title: task.title, total: task.ads.length, mode: task.mode, version: task.taskVersion,
      restored: Boolean(backup),
    }] });
  }
  return id;
}

function readBackup(value) {
  if (value?.kind !== "clmd-major-coding-backup" || value.version !== 1) throw new Error("请选择本工具备份。");
  const task = readTask(value.task, { pilotOnly: true });
  const data = value.progress;
  if (!data || !Number.isInteger(data.index) || data.index < 0 || data.index >= task.ads.length
      || !data.records || typeof data.records !== "object" || Array.isArray(data.records)) {
    throw new Error("备份进度有误。");
  }
  const records = {};
  for (const [key, record] of Object.entries(data.records)) {
    const index = Number(key);
    if (!Number.isInteger(index) || String(index) !== key || !task.ads[index]) throw new Error("备份广告位置有误。");
    records[index] = readRecord(record, task.ads[index]);
  }
  const scroll = {};
  for (const [key, y] of Object.entries(data.scroll ?? {})) {
    const index = Number(key);
    if (String(index) === key && Number.isInteger(index) && task.ads[index] && Number.isFinite(y) && y >= 0) scroll[key] = y;
  }
  if (data.lockedAt !== null && (!Number.isFinite(Date.parse(data.lockedAt)) || completeCount({ records }) !== task.ads.length)) {
    throw new Error("备份中的锁定状态与完成进度不符。");
  }
  return { task, progress: { index: data.index, records, scroll, lockedAt: data.lockedAt } };
}

async function importFrom(getValue, isBackup = false) {
  if (catalogBusy || !db) return;
  catalogBusy = true;
  let id;
  try {
    const value = await getValue();
    if (isBackup) {
      const backup = readBackup(value);
      id = await installTask(backup.task, backup.progress);
    } else {
      id = await installTask(readTask(value, { pilotOnly: true }));
    }
  } catch (error) { flash(error.message); }
  finally { catalogBusy = false; }
  if (id) await openEntry(id);
}

function wireInput(buttonId, inputId, isBackup) {
  at(buttonId).onclick = () => at(inputId).click();
  at(inputId).onchange = () => {
    const file = at(inputId).files[0];
    at(inputId).value = "";
    if (file) void importFrom(() => parseFile(file), isBackup);
  };
}

async function offlineSetup() {
  if (!navigator.serviceWorker) { at("offline").textContent = "当前浏览器未启用离线缓存"; return; }
  const worker = new URL("./sw.js", location.href).href;
  function check() {
    const controller = navigator.serviceWorker.controller;
    if (controller?.scriptURL !== worker) return;
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => {
      at("offline").textContent = data ? "离线可用" : "离线资源不完整，请联网重开";
      channel.port1.close();
    };
    controller.postMessage("offline-status", [channel.port2]);
  }
  navigator.serviceWorker.addEventListener("controllerchange", check);
  try {
    await navigator.serviceWorker.register(worker, { scope: "./", updateViaCache: "none" });
    check();
  } catch {
    at("offline").textContent = "离线准备失败，请联网重开";
  }
}

for (const [key, [name, note]] of Object.entries(categories)) {
  const label = element("label");
  const radio = element("input");
  radio.type = "radio";
  radio.value = key;
  radio.name = "category";
  radio.onchange = () => updateAnswer({ category: key }, true);
  const description = element("span");
  description.append(element("strong", name), element("small", note));
  label.append(radio, description);
  at("category").append(label);
}
principles.forEach((item) => at("principles").append(element("li", item)));
cases.forEach(([caseText, rule]) => at("cases").append(element("dt", caseText), element("dd", rule)));
at("principle").textContent = principles[0] + " " + principles[1];
at("rules-version").textContent = "讨论稿 · " + rulesVersion;
at("guide").onclick = () => at("rules-dialog").showModal();
at("close-rules").onclick = () => at("rules-dialog").close();
at("toggle-split").onclick = () => { mode = mode === "raw" ? "split" : "raw"; drawSource(); };
at("granularity").onchange = (event) => { granularity = event.target.value; anchor = null; drawSource(); };
document.addEventListener("selectionchange", nativeSelection);
at("native-pick").onclick = () => {
  nativeSelection();
  if (!nativeSpan) { flash("先使用系统文本选取在标题或正文中选择文字。"); return; }
  selection = nativeSpan;
  anchor = null;
  flash("");
  renderSelection();
};
for (const [id, edge, direction] of [
  ["start-back", "start", -1], ["start-forward", "start", 1],
  ["end-back", "end", -1], ["end-forward", "end", 1],
]) at(id).onclick = () => shift(edge, direction);
at("cancel-selection").onclick = resetSelection;
at("pick-evidence").onclick = () => addSpan("evidence", selection);
at("pick-major").onclick = () => addSpan("requiredMajors", selection);
at("add-evidence").onclick = () => manual("evidence", "manual-evidence");
at("add-major").onclick = () => manual("requiredMajors", "manual-major");
at("unnamed").onchange = () => updateAnswer({ unnamedRequired: at("unnamed").checked });
at("note").oninput = () => updateAnswer({ note: at("note").value });
at("back").onclick = leave;
at("prev").onclick = () => visit(progress.index - 1);
at("jump").onclick = () => {
  const length = current.task.ads.length;
  for (let offset = 1; offset <= length; offset++) {
    const index = (progress.index + offset) % length;
    if (progress.records[index]?.state !== "complete") { visit(index); return; }
  }
};
at("next").onclick = saveAndContinue;
at("submit").onclick = async () => {
  if (!editing() || completeCount(progress) !== current.task.ads.length) return;
  if (!window.confirm("提交并锁定这份个人试编码结果？锁定后该任务将只读。")) return;
  activeTime();
  saveProgress({ lockedAt: now() });
  await writes;
  renderAnswer();
};
for (const [id, type] of [["export-json", "json"], ["export-csv", "csv"], ["backup", "backup"]]) {
  at(id).onclick = async () => {
    await writes;
    if (writeError && type !== "backup") {
      flash("本页保存失败。请下载包含当前进度的备份。");
      return;
    }
    exportFile(type);
  };
}
wireInput("import-task", "task-file", false);
wireInput("restore", "backup-file", true);
at("example").onclick = () => importFrom(async () => {
  const response = await fetch("./example.json");
  if (!response.ok) throw new Error("无法读取虚构任务。");
  return response.json();
});
for (const name of ["pointerdown", "keydown", "touchmove", "wheel"]) {
  window.addEventListener(name, interact, { passive: true });
}
window.addEventListener("scroll", () => {
  clearTimeout(scrollTimeout);
  scrollTimeout = setTimeout(persistReading, 450);
}, { passive: true });
function stopClock() {
  if (!editing()) return;
  if (timeStart) {
    const clock = performance.now();
    elapsedPending += Math.max(0, Math.min(clock - timeStart, 5000, lastInteraction + 45000 - timeStart));
  }
  timeStart = 0;
  persistReading();
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") stopClock();
  else if (editing()) { timeStart = performance.now(); lastInteraction = timeStart; }
});
window.addEventListener("pagehide", stopClock);
window.addEventListener("blur", stopClock);
window.addEventListener("focus", () => {
  if (editing()) { timeStart = performance.now(); lastInteraction = timeStart; }
});
setInterval(() => {
  if (!editing() || document.visibilityState !== "visible" || !document.hasFocus()) return;
  activeTime();
  if (elapsedPending >= 5000) persistReading();
}, 5000);

void offlineSetup();
try {
  db = await openStorage();
  catalog = await loadWorkspace(db, catalogKey) ?? catalog;
  await renderList();
  showStatus();
  if (catalog.selected) await openEntry(catalog.selected, { remember: false });
} catch (error) {
  writeError = error;
  flash("无法打开本机存储，请检查浏览器设置。");
  showStatus();
}
