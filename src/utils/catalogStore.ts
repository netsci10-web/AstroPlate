/**
 * public/catalogs/ 아래의 항성·천체 목록과 인덱스를 필요할 때만 내려받는 저장소.
 * (앱 본체 JS 번들에는 목록 데이터를 넣지 않는다 → 첫 화면이 느려지지 않음)
 *
 * 폴더 구성은 scripts/build_catalogs.py 와 public/catalogs/README.md 참고.
 * manifest.json 의 version 을 쿼리로 붙여, 목록을 다시 만들면 브라우저 캐시도 자동으로 새로 받는다.
 */

export interface CatalogManifest {
  version: string;
  generatedAt: string;
  sources: Record<string, { url: string; commit?: string; license?: string }>;
  counts: Record<string, number>;
  files: Record<string, { sha256: string; bytes: number }>;
}

type Loader = (relPath: string) => Promise<{ ok: boolean; json(): Promise<any>; arrayBuffer(): Promise<ArrayBuffer> }>;

let customLoader: Loader | null = null;

/** 테스트(Node) 등에서 파일 읽기 방식을 바꿀 때 사용 */
export function setCatalogLoader(loader: Loader | null): void {
  customLoader = loader;
  manifestPromise = null;
  jsonCache.clear();
}

export function catalogBaseUrl(): string {
  const viteBase = ((import.meta as any).env?.BASE_URL as string | undefined) ?? './';
  return `${viteBase.endsWith('/') ? viteBase : `${viteBase}/`}catalogs/`;
}

/** 다운로드 링크 등에 쓰는 실제 주소 */
export function catalogUrl(relPath: string): string {
  return `${catalogBaseUrl()}${relPath}`;
}

async function rawFetch(relPath: string, version?: string) {
  if (customLoader) return customLoader(relPath);
  const url = catalogUrl(relPath) + (version ? `?v=${encodeURIComponent(version)}` : '');
  return fetch(url);
}

let manifestPromise: Promise<CatalogManifest | null> | null = null;
export function loadCatalogManifest(): Promise<CatalogManifest | null> {
  if (!manifestPromise) {
    manifestPromise = (async () => {
      try {
        const res = await rawFetch('manifest.json', String(Date.now()).slice(0, -5));
        return res.ok ? ((await res.json()) as CatalogManifest) : null;
      } catch {
        return null;
      }
    })();
  }
  return manifestPromise;
}

const jsonCache = new Map<string, Promise<any>>();

/** 목록 JSON 한 개를 (한 번만) 받는다 */
export function fetchCatalogJson<T = any>(relPath: string): Promise<T> {
  let p = jsonCache.get(relPath);
  if (!p) {
    p = (async () => {
      const m = await loadCatalogManifest();
      const res = await rawFetch(relPath, m?.version);
      if (!res.ok) throw new Error(`목록 파일을 불러오지 못했습니다: catalogs/${relPath}`);
      return res.json();
    })();
    p.catch(() => jsonCache.delete(relPath));
    jsonCache.set(relPath, p);
  }
  return p as Promise<T>;
}

export async function fetchCatalogBinary(relPath: string): Promise<ArrayBuffer | null> {
  try {
    const m = await loadCatalogManifest();
    const res = await rawFetch(relPath, m?.version);
    return res.ok ? await res.arrayBuffer() : null;
  } catch {
    return null;
  }
}
