import { makeBackup, makeResults, maxFileBytes, maxNoteLength, newProgress, readBackup, readTask, taskNamespace } from "./major-requirements.js";
import { loadWorkspace, openStorage, saveWorkspace, StaleWorkspaceError } from "./storage.js";

const element = (id) => document.getElementById(id);
const note = element("note");
const radios = [...document.querySelectorAll('input[name="category"]')];
const message = element("message");
const shareButton = element("share-backup");

let db;
let workspace = null;
let savedRevision = 0;
let saving = false;
let busy = false;
let saveError = null;
let storageError = false;

function renderStatus() {
  const dirty = Boolean(workspace && workspace.revision !== savedRevision);
  const metadata = workspace?.backup;
  const canExport = Boolean(workspace && !busy && (!dirty || saveError));

  if (storageError) {
    element("save-status").textContent = "无法读取本地数据";
  } else if (saveError instanceof StaleWorkspaceError) {
    element("save-status").textContent = "另一页面已更新，当前修改未保存";
  } else if (saveError) {
    element("save-status").textContent = "保存失败";
  } else if (dirty) {
    element("save-status").textContent = "正在保存";
  } else {
    element("save-status").textContent = workspace ? "已保存到此设备" : "暂无本地任务";
  }
  element("retry-save").hidden = !saveError || saveError instanceof StaleWorkspaceError;
  element("backup-status").textContent = metadata?.current
    ? (metadata.source === "import" ? "当前进度来自已导入备份" : "已发起导出，请确认文件已保存")
    : workspace ? (metadata ? "上次备份后有改动" : "尚未导出完整备份") : "暂无任务";

  element("file-actions").disabled = !db || busy || dirty;
  // 写入出错时仍可导出内存里的最新进度。
  if (db && !busy && saveError) element("file-actions").disabled = false;
  element("import-task").disabled = dirty;
  element("import-backup").disabled = dirty;
  element("export-results").disabled = !canExport;
  element("export-backup").disabled = !canExport;
  shareButton.disabled = !canExport;
  element("answers").disabled = busy || saveError instanceof StaleWorkspaceError;
  if (workspace) {
    const { index, task } = workspace.progress;
    element("previous").disabled = busy || dirty || index === 0;
    element("next").disabled = busy || dirty || index === task.ads.length - 1;
  }
}

function showProgress() {
  element("editor").hidden = !workspace;
  element("empty").hidden = Boolean(workspace);
  if (workspace) {
    const { index, task, answers } = workspace.progress;
    const ad = task.ads[index];
    element("task-title").textContent = task.title;
    element("position").textContent = (index + 1) + " / " + task.ads.length;
    element("ad-title").textContent = ad.title;
    element("ad-id").textContent = ad.id;
    element("ad-text").textContent = ad.text;
    note.value = answers[index].note;
    for (const radio of radios) radio.checked = radio.value === answers[index].category;
  }
  renderStatus();
}

async function flush() {
  if (saving || !workspace || workspace.revision === savedRevision) return;
  saving = true;
  saveError = null;
  renderStatus();
  try {
    while (workspace.revision !== savedRevision) {
      const snapshot = workspace;
      await saveWorkspace(db, taskNamespace, savedRevision, snapshot);
      savedRevision = snapshot.revision;
    }
  } catch (error) {
    saveError = error;
    if (error instanceof StaleWorkspaceError) {
      message.textContent = "可先导出此页的完整备份，再重新打开应用读取已保存的进度。";
    }
  } finally {
    saving = false;
    renderStatus();
  }
}

function updateWorkspace(progress, backup) {
  workspace = { revision: (workspace?.revision ?? 0) + 1, progress, backup };
  void flush();
}

function updateProgress(progress) {
  const backup = workspace.backup;
  updateWorkspace(progress, backup ? { ...backup, current: false } : null);
}

function updateAnswer(changes) {
  const { progress } = workspace;
  const answers = [...progress.answers];
  const answer = { ...answers[progress.index], ...changes };
  if (answer.category === answers[progress.index].category && answer.note === answers[progress.index].note) return;
  answers[progress.index] = answer;
  updateProgress({ ...progress, answers });
}

function move(offset) {
  if (saving || busy) return;
  const { progress } = workspace;
  updateProgress({ ...progress, index: progress.index + offset });
  showProgress();
}

async function importFile(input, isBackup) {
  const file = input.files[0];
  input.value = "";
  if (!file || busy || saving) return;
  busy = true;
  renderStatus();
  try {
    if (file.size > maxFileBytes) throw new Error("JSON 文件超过 12 MiB。");
    let payload;
    try {
      payload = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("无法读取 JSON 文件。");
    }
    const backup = isBackup ? readBackup(payload) : null;
    const progress = backup ? backup.progress : newProgress(readTask(payload));
    if (workspace && !window.confirm(
      "导入「" + progress.task.title + "」会替换当前任务和进度。确认当前进度已备份后继续？"
    )) return;

    // 确保本工具生成的完整备份仍能由同一个文件入口读回。
    const date = new Date().toISOString();
    const emptyBackup = makeBackup(newProgress(progress.task), date);
    const baseSize = new Blob([JSON.stringify(emptyBackup)]).size;
    // 预留答案的最长 JSON 转义、位置编号和末尾换行。
    if (baseSize + progress.task.ads.length * maxNoteLength * 6 + 3 > maxFileBytes) {
      throw new Error("任务正文过长，请拆分任务后导入。");
    }
    updateWorkspace(progress, backup ? { current: true, source: "import" } : null);
    message.textContent = backup ? "已载入备份，等待本地保存状态更新。" : "已载入任务，等待本地保存状态更新。";
  } catch (error) {
    message.textContent = error.message;
  } finally {
    busy = false;
    showProgress();
  }
}

function exportFile(isBackup, useShare = false) {
  if (!workspace || saving || busy) return;
  const { progress } = workspace;
  const timestamp = new Date().toISOString();
  const payload = isBackup ? makeBackup(progress, timestamp) : makeResults(progress, timestamp);
  const suffix = isBackup ? "backup" : "results";
  const filename = "clmd-" + suffix + "-" + timestamp.replace(/[:.]/g, "-") + ".json";
  const file = new File([JSON.stringify(payload) + "\n"], filename, { type: "application/json" });

  function reportExport() {
    message.textContent = "已生成 " + filename + "。请确认文件已保存。";
    if (isBackup && workspace.progress === progress && !saveError) {
      updateWorkspace(progress, { current: true, source: "export" });
    }
  }

  if (useShare) {
    navigator.share({ files: [file] }).then(reportExport).catch((error) => {
      message.textContent = error.name === "AbortError"
        ? "已取消分享。" : "此设备无法分享 JSON，请使用「导出完整备份」。";
    });
    return;
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  reportExport();
}

async function setupOffline() {
  const status = element("offline-status");
  if (!("serviceWorker" in navigator)) {
    status.textContent = "当前环境无法启用离线";
    return;
  }
  const serviceWorker = navigator.serviceWorker;
  const workerUrl = new URL("./sw.js", location.href);
  let registration;
  let sequence = 0;

  function refresh() {
    const check = ++sequence;
    const controller = serviceWorker.controller;
    if (controller?.scriptURL !== workerUrl.href) {
      status.textContent = registration?.active
        ? "请重新打开以启用离线" : "正在准备离线";
      return;
    }
    const channel = new MessageChannel();
    const timeout = setTimeout(() => {
      channel.port1.close();
      if (check === sequence) status.textContent = "离线状态暂未确认";
    }, 3000);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timeout);
      channel.port1.close();
      if (check !== sequence) return;
      status.textContent = data === true
        ? (navigator.onLine ? "离线可用" : "离线可用 · 当前断网")
        : "离线文件缺失，请联网重新打开";
    };
    controller.postMessage("offline-status", [channel.port2]);
  }

  serviceWorker.addEventListener("controllerchange", refresh);
  window.addEventListener("online", refresh);
  window.addEventListener("offline", refresh);
  window.addEventListener("pageshow", refresh);
  try {
    registration = await serviceWorker.register(workerUrl, { scope: "./", updateViaCache: "none" });
    function checkInstall() {
      const worker = registration.installing;
      worker?.addEventListener("statechange", () => {
        if (worker.state === "redundant" && !registration.active) {
          status.textContent = "离线准备失败，请联网重试";
        }
      });
    }
    registration.addEventListener("updatefound", checkInstall);
    checkInstall();
    refresh();
  } catch {
    if (serviceWorker.controller?.scriptURL === workerUrl.href) refresh();
    else status.textContent = "尚未启用离线，请联网重试";
  }
}

radios.forEach((radio) => radio.addEventListener("change", () => updateAnswer({ category: radio.value })));
element("clear-category").addEventListener("click", () => {
  for (const radio of radios) radio.checked = false;
  updateAnswer({ category: null });
});
note.addEventListener("input", () => updateAnswer({ note: note.value }));
element("previous").addEventListener("click", () => move(-1));
element("next").addEventListener("click", () => move(1));
element("retry-save").addEventListener("click", flush);
for (const type of ["task", "backup"]) {
  const input = element(type + "-file");
  element("import-" + type).addEventListener("click", () => input.click());
  input.addEventListener("change", () => importFile(input, type === "backup"));
}
element("export-results").addEventListener("click", () => exportFile(false));
element("export-backup").addEventListener("click", () => exportFile(true));
shareButton.addEventListener("click", () => exportFile(true, true));
shareButton.hidden = !navigator.canShare?.({
  files: [new File(["{}"], "clmd-backup.json", { type: "application/json" })],
});
window.addEventListener("beforeunload", (event) => {
  if (workspace && workspace.revision !== savedRevision) {
    event.preventDefault();
    event.returnValue = true;
  }
});

void setupOffline();
try {
  const storage = await openStorage();
  workspace = await loadWorkspace(storage, taskNamespace);
  savedRevision = workspace?.revision ?? 0;
  db = storage;
  showProgress();
} catch {
  storageError = true;
  renderStatus();
  message.textContent = "请检查浏览器是否允许站点存储，然后重新打开应用。";
}
