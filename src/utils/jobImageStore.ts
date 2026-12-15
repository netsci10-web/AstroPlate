/**
 * 작업 기록의 사진 보관함 (브라우저 IndexedDB).
 *
 * localStorage 는 약 5MB 라 사진(data URL)을 몇 장만 넣어도 가득 차서 기록 전체가 저장되지 않았다.
 * 사진은 여기(용량 수백 MB~GB)에 Blob 으로 두고, localStorage 기록에는 'idb:<작업번호>:<종류>' 표시만 남긴다.
 *
 * 종류
 *  - raw: 화면용 사진 (분석에 쓴 축소 JPEG)
 *  - annotated: 주석을 그려 넣은 사진
 *  - original: 처음 올린 파일 그대로 (FITS·TIFF 포함) — '다시 분석' 때 원본으로 다시 계산
 */

const DB_NAME = 'astroplate';
// v2: 작업 기록 저장소(job_records) 추가 — 기록과 사진을 같은 보관함에, 초기화 전까지 지우지 않는다
const DB_VERSION = 2;
const STORE = 'job_images';
const RECORDS = 'job_records';

export type JobImageKind = 'raw' | 'annotated' | 'original';

export interface StoredJobImage {
  key: string; // `${jobId}:${kind}`
  jobId: string;
  kind: JobImageKind;
  blob: Blob;
  name?: string;
  savedAt: number;
}

export const IDB_PREFIX = 'idb:';

export function idbRef(jobId: string | number, kind: JobImageKind): string {
  return `${IDB_PREFIX}${jobId}:${kind}`;
}

export function parseIdbRef(ref: string): { jobId: string; kind: JobImageKind } | null {
  if (!ref.startsWith(IDB_PREFIX)) return null;
  const body = ref.slice(IDB_PREFIX.length);
  const i = body.lastIndexOf(':');
  if (i <= 0) return null;
  const kind = body.slice(i + 1) as JobImageKind;
  if (kind !== 'raw' && kind !== 'annotated' && kind !== 'original') return null;
  return { jobId: body.slice(0, i), kind };
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB 를 쓸 수 없는 브라우저입니다.'));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const st = db.createObjectStore(STORE, { keyPath: 'key' });
          st.createIndex('jobId', 'jobId', { unique: false });
        }
        if (!db.objectStoreNames.contains(RECORDS)) {
          db.createObjectStore(RECORDS, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
    // 저장 공간을 브라우저가 임의로 비우지 않도록 요청 (거절돼도 동작에는 문제 없음)
    try {
      void navigator.storage?.persist?.();
    } catch {}
  }
  return dbPromise;
}

function tx<T>(
  mode: IDBTransactionMode,
  fn: (st: IDBObjectStore) => IDBRequest<T> | void,
  storeName: string = STORE
): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const t = db.transaction(storeName, mode);
        const st = t.objectStore(storeName);
        const req = fn(st);
        let result: T | undefined;
        if (req) req.onsuccess = () => (result = req.result);
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      })
  );
}

async function toBlob(src: Blob | string): Promise<Blob | null> {
  if (src instanceof Blob) return src;
  if (!src || src.startsWith(IDB_PREFIX)) return null;
  if (!src.startsWith('data:') && !src.startsWith('blob:')) return null;
  try {
    return await (await fetch(src)).blob();
  } catch {
    return null;
  }
}

/** 사진 하나를 보관. data:·blob: 주소나 Blob 만 저장하고, http 주소 등은 그대로 둔다 */
export async function putJobImage(jobId: string | number, kind: JobImageKind, src: Blob | string, name?: string): Promise<boolean> {
  const blob = await toBlob(src);
  if (!blob || blob.size === 0) return false;
  const rec: StoredJobImage = { key: `${jobId}:${kind}`, jobId: String(jobId), kind, blob, name, savedAt: Date.now() };
  try {
    await tx('readwrite', (st) => st.put(rec));
    return true;
  } catch (e) {
    console.warn('사진 보관 실패', e);
    return false;
  }
}

export async function getJobImage(jobId: string | number, kind: JobImageKind): Promise<StoredJobImage | null> {
  try {
    return ((await tx<StoredJobImage>('readonly', (st) => st.get(`${jobId}:${kind}`))) as StoredJobImage | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function deleteJobImages(jobId: string | number): Promise<void> {
  try {
    await tx('readwrite', (st) => {
      for (const k of ['raw', 'annotated', 'original'] as JobImageKind[]) st.delete(`${jobId}:${k}`);
    });
  } catch {}
}

export async function clearJobImages(): Promise<void> {
  try {
    await tx('readwrite', (st) => st.clear());
  } catch {}
}

/** 보관한 사진 수와 크기 */
export async function jobImageUsage(): Promise<{ count: number; bytes: number; jobs: number }> {
  try {
    const all = ((await tx<StoredJobImage[]>('readonly', (st) => st.getAll())) as StoredJobImage[] | undefined) ?? [];
    return { count: all.length, bytes: all.reduce((a, r) => a + (r.blob?.size ?? 0), 0), jobs: new Set(all.map((r) => r.jobId)).size };
  } catch {
    return { count: 0, bytes: 0, jobs: 0 };
  }
}

// ─── 화면용 주소 ───────────────────────────────────────────────────────────────
const urlCache = new Map<string, string>();

/** 'idb:…' 표시를 화면에 쓸 수 있는 주소(blob:)로. 없으면 null */
export async function resolveIdbUrl(ref: string): Promise<string | null> {
  const p = parseIdbRef(ref);
  if (!p) return ref;
  const cached = urlCache.get(ref);
  if (cached) return cached;
  const rec = await getJobImage(p.jobId, p.kind);
  if (!rec) return null;
  const url = URL.createObjectURL(rec.blob);
  urlCache.set(ref, url);
  return url;
}

/** 원본 파일을 File 로 (다시 분석용) */
export async function getOriginalFile(jobId: string | number): Promise<File | null> {
  const rec = await getJobImage(jobId, 'original');
  if (!rec) return null;
  return new File([rec.blob], rec.name || `astroplate_${jobId}`, { type: rec.blob.type || 'application/octet-stream' });
}

// ─── 작업 기록 (사진과 같은 보관함) ────────────────────────────────────────────
// localStorage(약 5MB)는 가득 차면 오래된 기록을 덜어 내야 했다. 기록 전체(분석값 포함)를 여기 두고,
// 사용자가 '초기화'(또는 그 작업의 '삭제')를 누를 때만 지운다.

interface StoredJobRecord<T> {
  key: string; // jobId
  record: T;
  savedAt: number;
}

/** 기록 여러 개를 덮어쓴다 (없는 것은 추가). 목록에서 빠진 기록을 지우지는 않는다. */
export async function putJobRecords<T extends { jobId: string | number }>(records: T[]): Promise<boolean> {
  if (records.length === 0) return true;
  try {
    await tx(
      'readwrite',
      (st) => {
        const now = Date.now();
        for (const r of records) {
          if (r && r.jobId !== undefined && r.jobId !== null && r.jobId !== '') {
            st.put({ key: String(r.jobId), record: r, savedAt: now } as StoredJobRecord<T>);
          }
        }
      },
      RECORDS
    );
    return true;
  } catch (e) {
    console.warn('작업 기록 보관 실패', e);
    return false;
  }
}

export async function getAllJobRecords<T>(): Promise<T[]> {
  try {
    const all = ((await tx<StoredJobRecord<T>[]>('readonly', (st) => st.getAll(), RECORDS)) ?? []) as StoredJobRecord<T>[];
    return all.map((x) => x.record).filter(Boolean);
  } catch {
    return [];
  }
}

export async function deleteJobRecord(jobId: string | number): Promise<void> {
  try {
    await tx('readwrite', (st) => st.delete(String(jobId)), RECORDS);
  } catch {}
}

export async function clearJobRecords(): Promise<void> {
  try {
    await tx('readwrite', (st) => st.clear(), RECORDS);
  } catch {}
}

/** 브라우저가 저장 공간을 임의로 비우지 않도록 허락받았는지 */
export async function isStoragePersisted(): Promise<boolean | null> {
  try {
    if (!navigator.storage?.persisted) return null;
    if (await navigator.storage.persisted()) return true;
    return (await navigator.storage.persist?.()) ?? false;
  } catch {
    return null;
  }
}
