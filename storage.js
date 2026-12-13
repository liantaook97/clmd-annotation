// GitHub Pages 的多个项目可能共用一个 origin。
const databaseName = "clmd-annotation:" + new URL("./", import.meta.url).pathname;
const storeName = "workspace";

export function openStorage() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 2);
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion === 0) {
        request.result.createObjectStore(storeName);
        return;
      }
      // 旧版只有专业要求原型，原子迁移其唯一活动任务。
      const store = request.transaction.objectStore(storeName);
      const previous = store.get("active");
      previous.onsuccess = () => {
        if (previous.result === undefined) return;
        store.put(previous.result, "major-requirements");
        store.delete("active");
      };
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("请关闭本应用的其他页面后重新打开。"));
  });
}

export function loadWorkspace(db, namespace) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName);
    const request = transaction.objectStore(storeName).get(namespace);
    transaction.oncomplete = () => resolve(request.result ?? null);
    transaction.onabort = () => reject(transaction.error);
  });
}

export class StaleWorkspaceError extends Error {}

export function saveWorkspace(db, namespace, expectedRevision, workspace) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, "readwrite", { durability: "strict" });
    const store = transaction.objectStore(storeName);
    const request = store.get(namespace);
    let conflict = false;
    request.onsuccess = () => {
      if ((request.result?.revision ?? 0) !== expectedRevision) {
        conflict = true;
        transaction.abort();
        return;
      }
      store.put(workspace, namespace);
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(conflict ? new StaleWorkspaceError() : transaction.error);
  });
}
