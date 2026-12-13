import { categories, modes, rulesVersion } from "./rules.js";

export const maxInputBytes = 32 * 1024 * 1024;
const maxAds = 10000;
const maxText = 250000;
const maxItems = 1000;
const type = "major-requirements";
export const toolVersion = "0.2.0";

function object(value, fields, description, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !fields.every((key) => Object.hasOwn(value, key))
      || Object.keys(value).some((key) => !fields.includes(key) && !optional.includes(key))) {
    throw new Error(description + "的字段有误，请检查格式。");
  }
}

function nonblank(value, max, label) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(label + "必须是非空文本，最多 " + max + " 个 UTF-16 字符。");
  }
}

export const taskKey = (task) => JSON.stringify([task.taskId, task.taskVersion]);
export const emptyAnswer = () => ({
  category: null, evidence: [], requiredMajors: [], unnamedRequired: false, note: "",
});

export function readTask(input, { pilotOnly = false } = {}) {
  if (input?.kind === "clmd-annotation-task" && input.version === 1) {
    object(input, ["kind", "version", "taskId", "title", "ads"], "旧版任务");
    input = { ...input, version: 2, taskVersion: 1, type, mode: "pilot", rulesVersion };
  }
  object(input, ["kind", "version", "taskId", "taskVersion", "title", "type", "mode", "rulesVersion", "ads"], "任务");
  if (input.kind !== "clmd-annotation-task" || input.version !== 2 || input.type !== type
      || !Object.hasOwn(modes, input.mode) || input.rulesVersion !== rulesVersion
      || !Number.isSafeInteger(input.taskVersion) || input.taskVersion < 1) {
    throw new Error("任务的格式、编码类型或规则版本不受支持。");
  }
  if (pilotOnly && input.mode !== "pilot") throw new Error("该入口仅可导入个人试编码任务。");
  nonblank(input.taskId, 200, "任务 ID");
  nonblank(input.title, 300, "任务名称");
  if (!Array.isArray(input.ads) || input.ads.length < 1 || input.ads.length > maxAds) {
    throw new Error("任务须包含 1 至 " + maxAds + " 条广告。");
  }
  const ids = new Set();
  input.ads.forEach((ad, index) => {
    const label = "第 " + (index + 1) + " 条广告";
    object(ad, ["id", "title", "text"], label, input.mode === "training" ? ["reference"] : []);
    nonblank(ad.id, 200, label + "的 ID");
    nonblank(ad.title, 5000, label + "的标题");
    nonblank(ad.text, maxText, label + "的正文");
    if (ids.has(ad.id)) throw new Error(label + "的 ID 重复。");
    ids.add(ad.id);
    if (Object.hasOwn(ad, "reference")) {
      object(ad.reference, ["judgment", "explanation"], label + "的教学参考");
      nonblank(ad.reference.judgment, 500, label + "的参考判断");
      nonblank(ad.reference.explanation, 5000, label + "的参考解释");
    }
  });
  return input;
}

export function makePilotTask({ taskId, title, ads }) {
  return readTask({
    kind: "clmd-annotation-task", version: 2, taskId, taskVersion: 1,
    title, type, rulesVersion, mode: "pilot", ads,
  });
}

export function validateSpan(span, ad) {
  object(span, ["source", "start", "end", "text"], "原文片段");
  if (!["title", "text"].includes(span.source)) throw new Error("原文片段的来源有误。");
  const value = ad[span.source];
  if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0
      || span.end > value.length || span.end <= span.start || typeof span.text !== "string"
      || !span.text.trim() || value.slice(span.start, span.end) !== span.text) {
    throw new Error("原文片段与广告文字或位置不一致。");
  }
}

export function canonicalAnswer(answer) {
  return answer.category === "hard" ? answer : { ...answer, requiredMajors: [], unnamedRequired: false };
}

export function readAnswer(answer, ad) {
  object(answer, ["category", "evidence", "requiredMajors", "unnamedRequired", "note"], "编码记录");
  if ((answer.category !== null && !Object.hasOwn(categories, answer.category))
      || !Array.isArray(answer.evidence) || answer.evidence.length > maxItems
      || !Array.isArray(answer.requiredMajors) || answer.requiredMajors.length > maxItems
      || typeof answer.unnamedRequired !== "boolean" || typeof answer.note !== "string"
      || answer.note.length > 20000) throw new Error("编码记录格式不受支持。");
  answer.evidence.forEach((span) => validateSpan(span, ad));
  answer.requiredMajors.forEach((term) => {
    object(term, ["name", "original"], "专业名称");
    nonblank(term.name, 5000, "专业名称");
    validateSpan(term.original, ad);
  });
  return answer;
}

export function issues(answer) {
  const problems = [];
  if (answer.category === null) problems.push("请选择专业限制类型。");
  if (["hard", "soft", "unrestricted"].includes(answer.category) && answer.evidence.length === 0) {
    problems.push("请记录支持判断的原文证据。");
  }
  if (answer.category === "hard"
      && !answer.requiredMajors.some((term) => term.name.trim()) && !answer.unnamedRequired) {
    problems.push("请记录至少一个必需专业名称，或标记未点名的必需专业条件。");
  }
  if (answer.category === "uncertain" && !answer.note.trim()) problems.push("请在备注中说明不确定的原因。");
  return problems;
}

export function emptyRecord() {
  return { answer: emptyAnswer(), state: "draft", firstAt: null, lastAt: null, activeMs: 0, edits: [] };
}

export function readRecord(record, ad, { canonical = false } = {}) {
  object(record, ["answer", "state", "firstAt", "lastAt", "activeMs", "edits"], "广告记录");
  const validTime = (time) => time === null || (typeof time === "string" && Number.isFinite(Date.parse(time)));
  if (!["draft", "complete"].includes(record.state)
      || !validTime(record.firstAt) || !validTime(record.lastAt)
      || !Number.isSafeInteger(record.activeMs) || record.activeMs < 0
      || !Array.isArray(record.edits) || record.edits.length > 10000) {
    throw new Error("广告记录的状态、时间或修改记录有误。");
  }
  record.edits.forEach((edit) => {
    object(edit, ["at", "event"], "修改记录");
    if (!edit.at || !validTime(edit.at)
        || !["save", "reopen", "conflict"].includes(edit.event)) throw new Error("修改事件格式有误。");
  });
  readAnswer(record.answer, ad);
  if (record.state === "complete" && issues(record.answer).length) throw new Error("完成记录缺少必填内容。");
  if (canonical && record.answer.category !== "hard"
      && (record.answer.unnamedRequired || record.answer.requiredMajors.length)) {
    throw new Error("只有硬性限制可提交必需专业字段。");
  }
  return record;
}

export function resultRows(task, records, { coderId, lockedAt = null }) {
  return task.ads.map((ad, index) => {
    const record = records[index] ?? emptyRecord();
    return {
      taskId: task.taskId, taskVersion: task.taskVersion, type: task.type, mode: task.mode,
      coderId, adId: ad.id, ...canonicalAnswer(record.answer),
      state: lockedAt ? "locked" : record.state, lockedAt,
      firstAt: record.firstAt, lastAt: record.lastAt, activeMs: record.activeMs,
      rulesVersion: task.rulesVersion, toolVersion, edits: record.edits,
    };
  });
}

export function csvRows(rows) {
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  const cell = (value) => {
    let text = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");
    if (/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/u.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return [headers.join(","), ...rows.map((row) => headers.map((key) => cell(row[key])).join(","))].join("\r\n") + "\r\n";
}
