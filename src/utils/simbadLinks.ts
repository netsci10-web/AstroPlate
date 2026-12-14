/**
 * SIMBAD 서버 목록 (본 서버 + 공식 미러).
 * CDS 본 서버가 점검·장애 중이면 "This page is currently unavailable"(404) 가 뜨므로,
 * 다른 서버로 열 수 있게 하고, 마지막으로 고른 서버를 기억한다.
 *  - CDS 스트라스부르: https://simbad.cds.unistra.fr (본 서버)
 *  - CfA 하버드: https://simbad.cfa.harvard.edu (CDS 가 장애 때 안내하는 미러)
 *  - IDIA 남아공: https://simbad.idia.ac.za
 * 주소 형식은 모두 같다: /simbad/sim-id?Ident=…, /simbad/sim-tap/sync
 */

export interface SimbadMirror {
  id: 'cds' | 'cfa' | 'idia';
  label: string;
  base: string;
}

export const SIMBAD_MIRRORS: SimbadMirror[] = [
  { id: 'cds', label: 'CDS 스트라스부르 (본 서버)', base: 'https://simbad.cds.unistra.fr' },
  { id: 'cfa', label: 'CfA 하버드 (미국 미러)', base: 'https://simbad.cfa.harvard.edu' },
  { id: 'idia', label: 'IDIA (남아공 미러)', base: 'https://simbad.idia.ac.za' },
];

const PREF_KEY = 'astroplate_simbad_mirror';

export function getPreferredMirror(): SimbadMirror {
  try {
    const id = localStorage.getItem(PREF_KEY);
    const m = SIMBAD_MIRRORS.find((x) => x.id === id);
    if (m) return m;
  } catch {
    /* 저장소를 못 쓰면 기본 서버 */
  }
  return SIMBAD_MIRRORS[0];
}

export function setPreferredMirror(id: SimbadMirror['id']): void {
  try {
    localStorage.setItem(PREF_KEY, id);
  } catch {
    /* 무시 */
  }
}

/** 선호 서버를 맨 앞에 둔 순서 */
export function mirrorsInOrder(): SimbadMirror[] {
  const first = getPreferredMirror();
  return [first, ...SIMBAD_MIRRORS.filter((m) => m.id !== first.id)];
}

export function simbadObjectUrl(ident: string, mirror: SimbadMirror = getPreferredMirror()): string {
  return `${mirror.base}/simbad/sim-id?Ident=${encodeURIComponent(ident.trim())}`;
}

export function simbadHomeUrl(mirror: SimbadMirror = getPreferredMirror()): string {
  return `${mirror.base}/simbad/`;
}

/**
 * TAP(ADQL) 조회를 선호 서버부터 차례로 시도. 성공한 서버를 함께 돌려준다.
 * 서버마다 4~8초 안에 응답이 없으면 다음 서버로.
 */
export async function fetchSimbadTap(adql: string, timeoutMs = 8000): Promise<{ json: unknown; mirror: SimbadMirror } | null> {
  for (const mirror of mirrorsInOrder()) {
    const url = `${mirror.base}/simbad/sim-tap/sync?request=doQuery&lang=adql&format=json&query=${encodeURIComponent(adql)}`;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const resp = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
      if (!resp.ok) continue;
      const json = await resp.json();
      return { json, mirror };
    } catch {
      // 연결 실패·시간 초과·CORS → 다음 서버
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return null;
}
