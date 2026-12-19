/**
 * 对局记录插件 —— 本机存储
 *
 * 首选 IndexedDB（容量与异步写入都优于 localStorage），在 IndexedDB 不可用
 * （例如个别 file:// 环境、隐私模式）时自动降级为 localStorage 的最近 10 局。
 * 所有数据只在本机，不发起任何网络请求。
 */
import type { RecordStore, RunRecord } from './types';

const DB_NAME = 'tetris-roguelite-recorder';
const DB_VERSION = 1;
const STORE_NAME = 'records';
const FALLBACK_KEY = 'tetris-roguelite/recorder/records/v1';
const ENABLED_KEY = 'tetris-roguelite/recorder/enabled/v1';
const FALLBACK_MAX = 10;

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 请求失败'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
  });
}

function sortNewestFirst(records: RunRecord[]): RunRecord[] {
  return records.slice().sort((a, b) => (b.finishedAt || b.createdAt).localeCompare(a.finishedAt || a.createdAt));
}

class IndexedDbRecordStore implements RecordStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB 不可用'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          // finishedAt 索引用于按完成时间取最新记录，避免启动时把全部大对象读进内存。
          store.createIndex('finishedAt', 'finishedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
      req.onblocked = () => reject(new Error('IndexedDB 被其他页面占用'));
    });
    return this.dbPromise;
  }

  async probe(): Promise<void> {
    await this.open();
  }

  async save(record: RunRecord): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    await txDone(tx);
  }

  async all(): Promise<RunRecord[]> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const out = await reqToPromise(tx.objectStore(STORE_NAME).getAll() as IDBRequest<RunRecord[]>);
    await txDone(tx);
    return sortNewestFirst(out);
  }

  async count(): Promise<number> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const n = await reqToPromise(tx.objectStore(STORE_NAME).count());
    await txDone(tx);
    return n;
  }

  async latest(): Promise<RunRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const result = await new Promise<RunRecord | null>((resolve, reject) => {
      let found: RunRecord | null = null;
      const req = store.index('finishedAt').openCursor(null, 'prev');
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          found = cursor.value as RunRecord;
          resolve(found);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => reject(req.error ?? new Error('读取最新记录失败'));
    });
    await txDone(tx);
    return result;
  }

  async get(id: string): Promise<RunRecord | null> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const out = await reqToPromise(tx.objectStore(STORE_NAME).get(id) as IDBRequest<RunRecord | undefined>);
    await txDone(tx);
    return out ?? null;
  }

  async updateNote(id: string, note: string): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const rec = await reqToPromise(store.get(id) as IDBRequest<RunRecord | undefined>);
    if (!rec) {
      await txDone(tx);
      return false;
    }
    rec.note = note;
    store.put(rec);
    await txDone(tx);
    return true;
  }

  async clear(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).clear();
    await txDone(tx);
  }

  /** 只保留最新的 maxRecords 条；用 finishedAt 索引跳过需要保留的部分，避免读全量。 */
  async prune(maxRecords: number): Promise<number> {
    const db = await this.open();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    let removed = 0;
    await new Promise<void>((resolve, reject) => {
      const req = store.index('finishedAt').openCursor(null, 'prev');
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(); return; }
        removed += 1;
        if (removed > maxRecords) cursor.delete();
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error('清理旧记录失败'));
    });
    await txDone(tx);
    return Math.max(0, removed - maxRecords);
  }
}

/** localStorage 降级实现：只保留最近 10 条，说明会通过错误回调提示用户。 */
class LocalStorageRecordStore implements RecordStore {
  private read(): RunRecord[] {
    try {
      const raw = localStorage.getItem(FALLBACK_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as RunRecord[]) : [];
    } catch {
      return [];
    }
  }

  private write(records: RunRecord[]): void {
    const sorted = sortNewestFirst(records).slice(0, FALLBACK_MAX);
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(sorted));
  }

  async save(record: RunRecord): Promise<void> {
    const records = this.read().filter((r) => r.id !== record.id);
    records.push(record);
    this.write(records);
  }

  async all(): Promise<RunRecord[]> {
    return sortNewestFirst(this.read());
  }

  async count(): Promise<number> {
    return this.read().length;
  }

  async latest(): Promise<RunRecord | null> {
    return sortNewestFirst(this.read())[0] ?? null;
  }

  async get(id: string): Promise<RunRecord | null> {
    return this.read().find((r) => r.id === id) ?? null;
  }

  async updateNote(id: string, note: string): Promise<boolean> {
    const records = this.read();
    const rec = records.find((r) => r.id === id);
    if (!rec) return false;
    rec.note = note;
    this.write(records);
    return true;
  }

  async clear(): Promise<void> {
    localStorage.removeItem(FALLBACK_KEY);
  }

  async prune(maxRecords: number): Promise<number> {
    const records = sortNewestFirst(this.read());
    const limit = Math.min(maxRecords, FALLBACK_MAX);
    if (records.length <= limit) return 0;
    this.write(records.slice(0, limit));
    return records.length - limit;
  }
}

/**
 * 对外统一入口：首次操作时尝试 IndexedDB，不可用则固定降级到 localStorage。
 * 两种后端的失败都会向上抛出，由 RunRecorder 通过 onError 报告，而不是静默丢记录。
 */
export class ResilientRecordStore implements RecordStore {
  private idb: IndexedDbRecordStore | null = null;
  private fallback: LocalStorageRecordStore | null = null;
  private mode: 'pending' | 'idb' | 'local' = 'pending';

  private async backend(): Promise<RecordStore> {
    if (this.mode === 'idb' && this.idb) return this.idb;
    if (this.mode === 'local' && this.fallback) return this.fallback;
    try {
      const idb = new IndexedDbRecordStore();
      await idb.probe();
      this.idb = idb;
      this.mode = 'idb';
      return idb;
    } catch {
      const fallback = new LocalStorageRecordStore();
      // 再探测一次 localStorage，完全不可用时让错误显式冒出来。
      localStorage.setItem(FALLBACK_KEY + '.probe', '1');
      localStorage.removeItem(FALLBACK_KEY + '.probe');
      this.fallback = fallback;
      this.mode = 'local';
      return fallback;
    }
  }

  /** 供 UI 状态提示用：当前实际使用的存储后端。 */
  async storageKind(): Promise<'indexeddb' | 'localstorage'> {
    await this.backend();
    return this.mode === 'idb' ? 'indexeddb' : 'localstorage';
  }

  async save(record: RunRecord): Promise<void> { return (await this.backend()).save(record); }
  async all(): Promise<RunRecord[]> { return (await this.backend()).all(); }
  async count(): Promise<number> { return (await this.backend()).count(); }
  async latest(): Promise<RunRecord | null> { return (await this.backend()).latest(); }
  async get(id: string): Promise<RunRecord | null> { return (await this.backend()).get(id); }
  async updateNote(id: string, note: string): Promise<boolean> { return (await this.backend()).updateNote(id, note); }
  async clear(): Promise<void> { return (await this.backend()).clear(); }
  async prune(maxRecords: number): Promise<number> { return (await this.backend()).prune(maxRecords); }
}

// ---------------------------------------------------------------------------
// 开关偏好：默认关；一旦用户主动打开，记住选择（本机 localStorage），下次启动继续生效。
// 这是用户显式选择的功能偏好，不属于对局数据。
// ---------------------------------------------------------------------------

export function readRecorderEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeRecorderEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(ENABLED_KEY, '1');
    else localStorage.removeItem(ENABLED_KEY);
  } catch {
    // 偏好写失败不影响本次运行；下一次仍回到默认关。
  }
}
