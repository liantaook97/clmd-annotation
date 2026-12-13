export const account = "liantaook97";
const repository = "clmd-annotation-sync-test";
const api = "https://api.github.com";
const root = "/repos/" + account + "/" + repository;

export class ApiError extends Error {
  constructor(response) {
    super("GitHub 返回 " + response.status);
    this.status = response.status;
    const retryAfter = Number(response.headers.get("Retry-After")) || 0;
    const quotaReset = response.headers.get("X-RateLimit-Remaining") === "0"
      ? Number(response.headers.get("X-RateLimit-Reset")) * 1000 - Date.now() : 0;
    this.delay = Math.max(retryAfter * 1000, quotaReset, 0);
  }
}

function fromBase64(value) {
  return Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
}

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function createClient(token, request = fetch) {
  async function send(path, options = {}) {
    const response = await request(api + path, {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "X-GitHub-Api-Version": "2022-11-28",
        ...options.headers,
      },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok && response.status !== 304) throw new ApiError(response);
    return response;
  }

  return {
    async verify() {
      const [identity, repo] = await Promise.all([
        send("/user").then((response) => response.json()),
        send(root).then((response) => response.json()),
      ]);
      if (identity.login !== account || repo.full_name !== account + "/" + repository || !repo.private) {
        throw new Error("测试版仅允许指定账号与私有测试库。");
      }
    },

    async read(path, etag) {
      const response = await send(root + "/contents/" + path, {
        headers: etag ? { "If-None-Match": etag } : {},
      });
      if (response.status === 304) return null;
      const data = await response.json();
      if (data.type !== "file" || data.encoding !== "base64" || typeof data.sha !== "string") {
        throw new Error("同步文件格式有误。");
      }
      return {
        value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64(data.content))),
        sha: data.sha,
        etag: response.headers.get("ETag"),
      };
    },

    async write(path, value, sha) {
      // 每次写入前验证目标仍是同一个私有仓库。
      const repo = await send(root).then((response) => response.json());
      if (repo.full_name !== account + "/" + repository || !repo.private) {
        throw new Error("同步目标已变化，已暂停上传。");
      }
      const response = await send(root + "/contents/" + path, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Save synthetic annotation progress",
          content: toBase64(new TextEncoder().encode(JSON.stringify(value) + "\n")),
          sha,
        }),
      });
      const data = await response.json();
      if (typeof data.content?.sha !== "string") throw new Error("GitHub 未确认同步版本。");
      return data.content.sha;
    },
  };
}

export function readQueue(value) {
  if (value?.kind !== "clmd-sync-queue" || value.version !== 1 || value.login !== account
      || !Array.isArray(value.tasks) || !value.tasks.length) throw new Error("任务队列格式有误。");
  const keys = new Set();
  for (const task of value.tasks) {
    if (typeof task?.id !== "string" || !/^fictional-[a-z0-9-]{1,75}$/.test(task.id)
        || !Number.isSafeInteger(task.revision) || task.revision < 1
        || typeof task.title !== "string" || !task.title.trim()) throw new Error("任务队列条目有误。");
    const key = taskKey(task);
    if (keys.has(key)) throw new Error("任务队列存在重复条目。");
    keys.add(key);
  }
  return value.tasks;
}

export function taskKey(task) {
  return task.id + "-r" + task.revision;
}

export function initialProgress(task, ads) {
  return {
    kind: "clmd-sync-progress",
    version: 1,
    task: taskKey(task),
    index: 0,
    submitted: false,
    answers: ads.map(() => ({ category: null, note: "" })),
  };
}

export function readProgress(value, initial) {
  if (value?.kind !== initial.kind || value.version !== initial.version || value.task !== initial.task
      || !Number.isInteger(value.index) || value.index < 0 || value.index >= initial.answers.length
      || typeof value.submitted !== "boolean" || !Array.isArray(value.answers)
      || value.answers.length !== initial.answers.length
      || !value.answers.every((answer) => answer && [null, "A", "B", "C"].includes(answer.category)
        && typeof answer.note === "string" && answer.note.length <= 2000)
      || (value.submitted && value.answers.some(({ category }) => category === null))) {
    throw new Error("远程进度格式或任务版本有误。");
  }
  return {
    ...initial,
    index: value.index,
    submitted: value.submitted,
    answers: value.answers.map(({ category, note }) => ({ category, note })),
  };
}

export const equalProgress = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function mergeProgress(base, local, remote, preference = "local") {
  if (equalProgress(local, base)) return { value: remote, conflicts: [] };
  if (equalProgress(remote, base) || equalProgress(local, remote)) return { value: local, conflicts: [] };

  if (local.submitted || remote.submitted) {
    return { value: preference === "local" ? local : remote, conflicts: ["提交状态及答案"] };
  }

  const conflicts = [];
  function merge(original, here, there, label) {
    if (here === original) return there;
    if (there === original || there === here) return here;
    conflicts.push(label);
    return preference === "local" ? here : there;
  }

  return {
    value: {
      ...base,
      index: merge(base.index, local.index, remote.index, "当前位置"),
      answers: base.answers.map((answer, index) => ({
        category: merge(answer.category, local.answers[index].category, remote.answers[index].category,
          "第 " + (index + 1) + " 条分类"),
        note: merge(answer.note, local.answers[index].note, remote.answers[index].note,
          "第 " + (index + 1) + " 条文本"),
      })),
    },
    conflicts,
  };
}

const encoder = new TextEncoder();
const vaultContext = encoder.encode("CLMD Annotation synthetic sync test v1");

async function deriveKey(passphrase, salt) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export async function seal(token, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: vaultContext }, key, encoder.encode(token),
  );
  return { salt: toBase64(salt), iv: toBase64(iv), data: toBase64(new Uint8Array(encrypted)) };
}

export async function unseal(vault, passphrase) {
  const key = await deriveKey(passphrase, fromBase64(vault.salt));
  const clear = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(vault.iv), additionalData: vaultContext }, key, fromBase64(vault.data),
  );
  return new TextDecoder().decode(clear);
}
