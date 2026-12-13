export const taskNamespace = "major-requirements";
export const categories = Object.freeze(["A", "B", "C"]);
export const maxFileBytes = 12 * 1024 * 1024;
export const maxNoteLength = 2000;

function requireFields(value, fields, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).length !== fields.length
      || !fields.every((key) => Object.hasOwn(value, key))) {
    throw new Error(label + "的字段格式有误。");
  }
}

function requireText(value, limit, label) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw new Error(label + "须为 1 至 " + limit + " 字的非空文本。");
  }
}

export function readTask(task) {
  requireFields(task, ["kind", "version", "taskId", "title", "ads"], "任务");
  if (task.kind !== "clmd-annotation-task" || task.version !== 1) {
    throw new Error("请选择版本 1 的 CLMD 任务文件。");
  }
  requireText(task.taskId, 120, "任务编号");
  requireText(task.title, 120, "任务名称");
  if (!Array.isArray(task.ads) || task.ads.length < 1 || task.ads.length > 500) {
    throw new Error("任务须包含 1 至 500 条广告。");
  }
  const ids = new Set();
  for (const ad of task.ads) {
    requireFields(ad, ["id", "title", "text"], "广告");
    requireText(ad.id, 120, "广告编号");
    requireText(ad.title, 200, "广告标题");
    requireText(ad.text, 16000, "广告正文");
    if (ids.has(ad.id)) throw new Error("广告编号重复。");
    ids.add(ad.id);
  }
  return task;
}

export function newProgress(task) {
  return { task, index: 0, answers: task.ads.map(() => ({ category: null, note: "" })) };
}

export function readBackup(backup) {
  requireFields(backup, ["kind", "version", "exportedAt", "progress"], "备份");
  if (backup.kind !== "clmd-annotation-backup" || backup.version !== 1) {
    throw new Error("请选择版本 1 的 CLMD 完整备份。");
  }
  if (typeof backup.exportedAt !== "string" || !Number.isFinite(Date.parse(backup.exportedAt))) {
    throw new Error("备份时间格式有误。");
  }
  const { progress } = backup;
  requireFields(progress, ["task", "index", "answers"], "进度");
  const { task, index, answers } = progress;
  readTask(task);
  if (!Number.isInteger(index) || index < 0 || index >= task.ads.length
      || !Array.isArray(answers) || answers.length !== task.ads.length) {
    throw new Error("备份中的位置或答案数量有误。");
  }
  for (const answer of answers) {
    requireFields(answer, ["category", "note"], "答案");
    if ((answer.category !== null && !categories.includes(answer.category))
        || typeof answer.note !== "string" || answer.note.length > maxNoteLength) {
      throw new Error("备份中的分类或文本有误。");
    }
  }
  return backup;
}

export function makeBackup(progress, exportedAt) {
  return { kind: "clmd-annotation-backup", version: 1, exportedAt, progress };
}

export function makeResults(progress, exportedAt) {
  return {
    kind: "clmd-annotation-results",
    version: 1,
    exportedAt,
    taskId: progress.task.taskId,
    answers: progress.task.ads.map(({ id }, index) => ({
      adId: id,
      ...progress.answers[index],
    })),
  };
}
