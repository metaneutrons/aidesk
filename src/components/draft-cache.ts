"use client";
import type { OperatorDraft, OperatorDraftWrite } from "../domain/operator-drafts";

export interface PendingDraft {
  write: OperatorDraftWrite;
  discarded: boolean;
  attachmentRejected?: boolean;
  editedAt?: string;
  conflict?: OperatorDraft;
}
export interface DraftCache {
  remote: Record<string, OperatorDraft | undefined>;
  pending: Record<string, PendingDraft | undefined>;
}
export const emptyDraftCache: DraftCache = { remote: {}, pending: {} };
const storeName = "drafts";

function openCache(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("aidesk-operator-workspace", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(storeName);
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error("draft_cache_unavailable"));
    };
    request.onblocked = () => {
      reject(new Error("draft_cache_unavailable"));
    };
  });
}
async function cacheTransaction<T>(
  mode: IDBTransactionMode,
  edit: (store: IDBObjectStore, setResult: (value: T) => void) => void,
): Promise<T> {
  const database = await openCache();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      let result: T;
      transaction.oncomplete = () => {
        resolve(result);
      };
      transaction.onerror = () => {
        reject(transaction.error ?? new Error("draft_cache_unavailable"));
      };
      transaction.onabort = () => {
        reject(transaction.error ?? new Error("draft_cache_unavailable"));
      };
      edit(transaction.objectStore(storeName), (value) => {
        result = value;
      });
    });
  } finally {
    database.close();
  }
}

function cacheFrom(record: unknown): DraftCache {
  if (
    typeof record !== "object" ||
    record === null ||
    !("remote" in record) ||
    !("pending" in record)
  )
    return emptyDraftCache;
  return record as DraftCache;
}

export function readDraftCache(operator: string): Promise<DraftCache> {
  return cacheTransaction("readonly", (store, setResult) => {
    const read = store.get(operator);
    read.onsuccess = () => {
      setResult(cacheFrom(read.result));
    };
  });
}

function differences<T>(before: Record<string, T>, next: Record<string, T>) {
  return [...new Set([...Object.keys(before), ...Object.keys(next)])].filter(
    (id) => before[id] !== next[id],
  );
}

export async function writeDraftCache(
  operator: string,
  before: DraftCache,
  next: DraftCache,
): Promise<void> {
  const pendingIds = differences(before.pending, next.pending);
  const remoteIds = differences(before.remote, next.remote);
  if (!pendingIds.length && !remoteIds.length) return;
  await cacheTransaction<undefined>("readwrite", (store) => {
    const read = store.get(operator);
    read.onsuccess = () => {
      const saved = cacheFrom(read.result);
      const pending = new Map(Object.entries(saved.pending));
      const remote = new Map(Object.entries(saved.remote));
      for (const id of pendingIds) {
        const value = next.pending[id];
        if (value) pending.set(id, value);
        else if (JSON.stringify(pending.get(id)) === JSON.stringify(before.pending[id]))
          pending.delete(id);
      }
      for (const id of remoteIds) {
        const value = next.remote[id];
        const version = remote.get(id)?.version;
        if (value && value.version >= (version ?? 0)) remote.set(id, value);
        else if (!value && version === before.remote[id]?.version) remote.delete(id);
      }
      store.put(
        { pending: Object.fromEntries(pending), remote: Object.fromEntries(remote) },
        operator,
      );
    };
  });
}
