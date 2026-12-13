import { readTask } from "./major-requirements.js";
import { loadWorkspace, openStorage, saveWorkspace } from "./storage.js";
import {
  account, ApiError, createClient, equalProgress, initialProgress, mergeProgress,
  readProgress, readQueue, seal, taskKey, unseal,
} from "./sync.js";

const at = (id) => document.getElementById(id);
const profileKey = "synthetic-sync-pilot";
const radios = [...document.querySelectorAll('input[name="category"]')];

let db;
let profile = { revision: 0, vault: null, queue: [], selected: null, work: {} };
let client;
let busy = false;
let storageError = false;
let pending = Promise.resolve();
let conflict;
let scheduled;
let blockedUntil = 0;
let lastWrite = 0;
let notice = "";

const active = () => profile.work[profile.selected];
const dirty = (entry = active()) => entry && !equalProgress(entry.progress, entry.base);

function show() {
  const entry = active();
  at("auth").hidden = Boolean(client);
  at("token").hidden = Boolean(profile.vault);
  at("token").required = !profile.vault;
  at("token-label").hidden = Boolean(profile.vault);
  at("connect").textContent = profile.vault ? "解锁并继续" : "连接测试工作区";
  at("connect").disabled = !db || busy || storageError;
  at("forget").hidden = !profile.vault;
  at("forget").disabled = busy || storageError;
  at("queue").disabled = !client || busy || storageError || Boolean(conflict);
  at("editor").hidden = !client || !entry;
  at("status").textContent = notice || (entry && client
    ? (dirty(entry) ? "本机有待同步进度" : "已同步") : "连接后自动获取任务");
  at("conflict").hidden = !conflict;
  if (!entry || !client) return;
  const locked = busy || storageError || Boolean(conflict);
  const { progress, task } = entry;
  at("position").textContent = task.title + " · " + (progress.index + 1) + " / " + task.ads.length
    + " · 已分类 " + progress.answers.filter(({ category }) => category !== null).length + " 条";
  at("answers").disabled = locked || progress.submitted;
  at("prev").disabled = locked || progress.submitted || progress.index === 0;
  at("next").disabled = locked || progress.submitted || progress.index === task.ads.length - 1;
  at("sync").disabled = locked;
  at("submit").disabled = locked || progress.submitted
    || progress.answers.some(({ category }) => category === null);
  at("submit").textContent = progress.submitted
    ? (dirty(entry) ? "已提交到本机，等待同步" : "已提交并同步") : "提交测试任务";
  for (const id of ["choose-local", "choose-remote"]) at(id).disabled = busy || storageError;
}

function draw() {
  const entry = active();
  if (entry) {
    const { task, progress } = entry;
    const ad = task.ads[progress.index];
    at("title").textContent = ad.title;
    at("text").textContent = ad.text;
    const answer = progress.answers[progress.index];
    at("note").value = answer.note;
    for (const radio of radios) radio.checked = radio.value === answer.category;
  }
  show();
}

function fillQueue() {
  const empty = new Option("请选择已分配任务", "");
  at("queue").replaceChildren(empty);
  for (const task of profile.queue) at("queue").add(new Option(task.title, taskKey(task)));
  at("queue").value = profile.selected ?? "";
}

function persist(changes) {
  const previous = profile.revision;
  const snapshot = { ...profile, ...changes, revision: previous + 1 };
  profile = snapshot;
  const operation = pending.then(() => saveWorkspace(db, profileKey, previous, snapshot));
  pending = operation.catch(() => {
    storageError = true;
    notice = "本机保存失败，请保留此页并检查站点存储或关闭其他测试标签页。";
    show();
    throw new Error(notice);
  });
  pending.catch(() => {});
  return pending;
}

function persistEntry(entry) {
  return persist({ work: { ...profile.work, [profile.selected]: entry } });
}

function describe(error) {
  if (error instanceof ApiError && error.status === 401) {
    return "GitHub 授权已失效。已保存的本机进度仍可在更新授权后同步。";
  }
  if (error instanceof ApiError && (error.status === 403 || error.status === 429)) {
    return "GitHub 暂时限制请求或当前令牌权限不足。本机改动保留。";
  }
  if (error instanceof ApiError && (error.status === 409 || error.status === 422)) {
    return "云端版本已变化或拒绝写入。本机改动保留，将重新读取确认。";
  }
  if (error instanceof TypeError || error.name === "TimeoutError") {
    return "暂时无法连接 GitHub。本机改动保留，回到应用后会重试。";
  }
  return error.message;
}

async function run(action) {
  if (busy || storageError) return;
  busy = true;
  show();
  try {
    await pending;
    await action();
  } catch (error) {
    if (!storageError) notice = describe(error);
  } finally {
    busy = false;
    fillQueue();
    draw();
  }
}

async function readAssigned(candidate) {
  const result = await candidate.read("queue.json");
  return readQueue(result.value);
}

async function connect(event) {
  event.preventDefault();
  const { vault } = profile;
  const tokenField = at("token");
  const passField = at("passphrase");
  const providedToken = tokenField.value.trim();
  const passphrase = passField.value;
  tokenField.value = "";
  passField.value = "";
  await run(async () => {
    let token = providedToken;
    if (vault) {
      try {
        token = await unseal(vault, passphrase);
      } catch {
        throw new Error("解锁口令不匹配。");
      }
    } else if (!/^github_pat_[A-Za-z0-9_]+$/.test(token) || passphrase.length < 12) {
      throw new Error("请输入测试库 fine-grained PAT 和至少 12 字符的本机口令。");
    }
    const candidate = createClient(token);
    if (!vault || navigator.onLine) {
      try {
        await candidate.verify();
        const queue = await readAssigned(candidate);
        const available = queue.some((task) => taskKey(task) === profile.selected);
        await persist({
          vault: vault ?? await seal(token, passphrase),
          queue,
          selected: available ? profile.selected : null,
        });
      } catch (error) {
        // 已授权设备遇到弱网时仍可解锁其本机任务。
        if (!vault || !(error instanceof TypeError || error.name === "TimeoutError")) throw error;
      }
    }
    client = candidate;
    blockedUntil = 0;
    notice = "已解锁 " + account + (navigator.onLine ? " 的测试工作区" : " · 当前离线");
  });
  if (client && active()) void sync();
}

async function chooseTask() {
  const key = at("queue").value;
  if (!key || key === profile.selected) return;
  await run(async () => {
    if (profile.work[key]) {
      await persist({ selected: key });
      return;
    }
    if (!navigator.onLine) throw new Error("首次打开此任务需要联网。");
    const assignment = profile.queue.find((task) => taskKey(task) === key);
    if (!assignment) throw new Error("任务已从队列移除。");
    const task = readTask((await client.read("tasks/" + key + ".json")).value);
    if (task.taskId !== assignment.id) throw new Error("任务文件与分配记录不一致。");
    const initial = initialProgress(assignment, task.ads);
    const result = await client.read("progress/" + key + ".json");
    const progress = readProgress(result.value, initial);
    await persist({
      selected: key,
      work: {
        ...profile.work,
        [key]: { task, initial, progress, base: progress, sha: result.sha, etag: result.etag },
      },
    });
    notice = "已同步 · 已获取任务和进度";
  });
  if (profile.selected === key) void sync();
}

async function synchronize() {
  if (!client || !active() || conflict || storageError) return;
  if (!navigator.onLine) {
    notice = dirty() ? "已保存到本机 · 当前离线，等待同步" : "当前离线 · 可继续编码";
    show();
    return;
  }
  if (Date.now() < blockedUntil) return;
  await run(async () => {
    const entry = active();
    const path = "progress/" + profile.selected + ".json";
    const result = await client.read(path, entry.etag);
    const remote = result ? readProgress(result.value, entry.initial) : entry.base;
    const remoteEntry = result
      ? { ...entry, base: remote, sha: result.sha, etag: result.etag } : entry;
    const merged = mergeProgress(entry.base, entry.progress, remote);
    if (merged.conflicts.length) {
      conflict = { entry, remoteEntry, remote };
      notice = "发现同步冲突，本机与云端版本均已保留。";
      at("conflict-detail").textContent = merged.conflicts.join("、");
      at("conflict-versions").textContent = "本机版本\n" + JSON.stringify(entry.progress, null, 2)
        + "\n云端版本\n" + JSON.stringify(remote, null, 2);
      return;
    }
    const next = { ...remoteEntry, progress: merged.value };
    if (dirty(next)) {
      if (Date.now() - lastWrite < 30000) {
        await persistEntry(next);
        notice = "已保存到本机 · 等待下一次同步";
        schedule(30000 - (Date.now() - lastWrite));
        return;
      }
      lastWrite = Date.now();
      try {
        const sha = await client.write(path, next.progress, next.sha);
        await persistEntry({ ...next, base: next.progress, sha, etag: null });
      } catch (error) {
        const wait = error instanceof ApiError ? error.delay : 0;
        blockedUntil = Date.now() + Math.max(wait, 60000);
        throw error;
      }
    } else if (result) {
      await persistEntry(next);
    }
    notice = "已同步 · " + new Date().toLocaleTimeString("zh-CN");
  });
}

function sync() {
  if (busy) {
    schedule(2000);
    return;
  }
  return synchronize();
}

function schedule(delay = 20000) {
  clearTimeout(scheduled);
  scheduled = setTimeout(sync, delay);
}

function edit(update, refresh = false) {
  const entry = active();
  if (!entry || busy || storageError || conflict || entry.progress.submitted) return;
  const progress = update(entry.progress);
  if (equalProgress(entry.progress, progress)) return;
  notice = "正在保存到本机";
  const saving = persistEntry({ ...entry, progress });
  if (refresh) draw();
  else show();
  saving.then(() => {
    if (active()?.progress === progress && !busy) {
      notice = "已保存到本机 · 待同步";
      show();
    }
  }, () => {});
  schedule();
}

function updateAnswer(changes) {
  edit((progress) => {
    const answers = [...progress.answers];
    answers[progress.index] = { ...answers[progress.index], ...changes };
    return { ...progress, answers };
  }, changes.category === null);
}

async function resolve(preference) {
  if (!conflict) return;
  await run(async () => {
    const { entry, remoteEntry, remote } = conflict;
    const merged = mergeProgress(entry.base, entry.progress, remote, preference);
    await persistEntry({ ...remoteEntry, progress: merged.value });
    conflict = null;
    notice = "冲突已处理，等待同步。";
  });
  void sync();
}

async function offlineSetup() {
  try {
    await navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" });
    function check() {
      const worker = navigator.serviceWorker.controller;
      if (worker?.scriptURL !== new URL("./sw.js", location.href).href) return;
      const channel = new MessageChannel();
      channel.port1.onmessage = ({ data }) => {
        at("offline").textContent = data ? "离线可用" : "离线资源不完整，请联网重开。";
        channel.port1.close();
      };
      worker.postMessage("offline-status", [channel.port2]);
    }
    navigator.serviceWorker.addEventListener("controllerchange", check);
    check();
  } catch {
    at("offline").textContent = "离线准备失败，请联网重开。";
  }
}

at("auth").addEventListener("submit", connect);
at("queue").addEventListener("change", chooseTask);
for (const radio of radios) radio.addEventListener("change", () => updateAnswer({ category: radio.value }));
at("clear").onclick = () => updateAnswer({ category: null });
at("note").addEventListener("input", (event) => updateAnswer({ note: event.target.value }));
at("prev").onclick = () => edit((progress) => ({ ...progress, index: progress.index - 1 }), true);
at("next").onclick = () => edit((progress) => ({ ...progress, index: progress.index + 1 }), true);
at("sync").onclick = sync;
at("submit").onclick = () => {
  if (confirm("提交这份虚构编码？同步成功后研究者可收取结果。")) {
    edit((progress) => ({ ...progress, submitted: true }), true);
    schedule(0);
  }
};
at("choose-local").onclick = () => resolve("local");
at("choose-remote").onclick = () => resolve("remote");
at("forget").onclick = () => run(async () => {
  if (!confirm("移除此设备存放的加密令牌？本机任务进度会保留。")) return;
  await persist({ vault: null });
  client = null;
  conflict = null;
  notice = "已移除本机授权。GitHub 令牌可在账号设置中撤销。";
});
window.addEventListener("online", sync);
window.addEventListener("offline", () => {
  notice = "当前离线 · 可继续编码";
  show();
});
window.addEventListener("pageshow", () => void sync());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void sync();
});
setInterval(() => {
  if (document.visibilityState === "visible") void sync();
}, 45000);

void offlineSetup();
try {
  db = await openStorage();
  profile = await loadWorkspace(db, profileKey) ?? profile;
  fillQueue();
  draw();
} catch {
  storageError = true;
  notice = "无法读取本机存储。";
  show();
}
