/**
 * 천체 대상·항성 이름 목록 (public/catalogs/objects, public/catalogs/stars) — 필요할 때만 내려받는다.
 *
 *  - objects/dso.json        : Messier·Caldwell·NGC·IC·Barnard·Sharpless·LBN·LDN·Collinder·Melotte 등 약 2만 개
 *  - stars/named_stars.json  : IAU 고유명·바이어·플램스티드 별 약 3,400개 (한국어 고유명 포함)
 *  - stars/hip_hd.json       : HIP → HD 번호 약 9.9만 쌍
 *
 * 쓰임: 솔빙된 사진 속 천체 주석, 별 이름 붙이기, 대상 이름 힌트 → 좌표 찾기
 */
import type { AstrometryCalibration, AstrometryAnnotationItem } from '../types/astronomy';
import { fetchCatalogJson } from './catalogStore';

export interface DsoRecord {
  ra: number;
  dec: number;
  mag: number | null;
  type: string;
  maj: number; // arcmin
  min: number;
  pa: number;
  ids: string[]; // 'M 31', 'NGC 224', 'C 14', 'Sh2-155' …
  names: string[];
  namesKo: string[];
}

export interface NamedStarRecord {
  hip: number | null;
  hd: number | null;
  hr: number | null;
  ra: number;
  dec: number;
  mag: number;
  con: string;
  proper: string | null;
  properKo: string | null;
  bayer: string | null;
  flamsteed: string | null;
}

let dsoList: DsoRecord[] | null = null;
let typeKo: Record<string, string> = {};
/** 여러 천체가 함께 쓰는 Messier·Caldwell 번호 (예: C 14 = NGC 869 와 NGC 884 이중성단) */
let sharedPrimaryIds = new Set<string>();
let namedStars: NamedStarRecord[] | null = null;
let starByHip = new Map<number, NamedStarRecord>();
let hipToHd: Map<number, number> | null = null;
let dsoPromise: Promise<DsoRecord[] | null> | null = null;
let starPromise: Promise<NamedStarRecord[] | null> | null = null;
let hipPromise: Promise<Map<number, number> | null> | null = null;

export function loadDsoCatalog(): Promise<DsoRecord[] | null> {
  if (dsoList) return Promise.resolve(dsoList);
  if (!dsoPromise) {
    dsoPromise = fetchCatalogJson<{ fields: string[]; rows: any[][]; typeKo: Record<string, string> }>('objects/dso.json')
      .then((d) => {
        const f = d.fields;
        dsoList = d.rows.map((r) => Object.fromEntries(f.map((k, i) => [k, r[i]])) as unknown as DsoRecord);
        typeKo = d.typeKo || {};
        const cnt = new Map<string, number>();
        for (const rec of dsoList) {
          const id = rec.ids[0];
          if (id && /^(M|C) /.test(id)) cnt.set(id, (cnt.get(id) ?? 0) + 1);
        }
        sharedPrimaryIds = new Set([...cnt].filter(([, n]) => n > 1).map(([k]) => k));
        return dsoList;
      })
      .catch(() => {
        dsoPromise = null;
        return null;
      });
  }
  return dsoPromise;
}

export function loadNamedStars(): Promise<NamedStarRecord[] | null> {
  if (namedStars) return Promise.resolve(namedStars);
  if (!starPromise) {
    starPromise = fetchCatalogJson<{ stars: NamedStarRecord[] }>('stars/named_stars.json')
      .then((d) => {
        namedStars = d.stars;
        starByHip = new Map(d.stars.filter((s) => s.hip).map((s) => [s.hip as number, s]));
        return namedStars;
      })
      .catch(() => {
        starPromise = null;
        return null;
      });
  }
  return starPromise;
}

export function loadHipHd(): Promise<Map<number, number> | null> {
  if (hipToHd) return Promise.resolve(hipToHd);
  if (!hipPromise) {
    hipPromise = fetchCatalogJson<{ pairs: [number, number][] }>('stars/hip_hd.json')
      .then((d) => (hipToHd = new Map(d.pairs)))
      .catch(() => {
        hipPromise = null;
        return null;
      });
  }
  return hipPromise;
}

/** 주석에 필요한 목록 전부 (실패해도 솔빙 결과에는 영향 없음) */
export async function ensureObjectCatalogs(): Promise<boolean> {
  const [a, b, c] = await Promise.all([loadDsoCatalog(), loadNamedStars(), loadHipHd()]);
  return Boolean(a && b && c);
}

const D2R = Math.PI / 180;
function sepDeg(ra1: number, dec1: number, ra2: number, dec2: number): number {
  const c =
    Math.sin(dec1 * D2R) * Math.sin(dec2 * D2R) + Math.cos(dec1 * D2R) * Math.cos(dec2 * D2R) * Math.cos((ra1 - ra2) * D2R);
  return Math.acos(Math.max(-1, Math.min(1, c))) / D2R;
}

export function dsoTypeKo(type: string): string {
  return typeKo[type] || typeKo[type?.toUpperCase?.()] || type || '천체';
}

/** 대표 이름: 'M 31 안드로메다 은하' 처럼 번호 + (한국어 이름 > 영어 이름) */
/** 여러 천체가 나눠 쓰는 Messier·Caldwell 번호인지 (예: 'C 14', 'C14') */
export function isSharedDsoId(id: string): boolean {
  const m = /^(M|C)\s?(\d+)$/.exec(id.trim());
  return !!m && sharedPrimaryIds.has(`${m[1]} ${m[2]}`);
}

export function dsoDisplayName(d: DsoRecord): string {
  const id = d.ids[0];
  const nm = d.namesKo.find((n) => !/^(NGC|IC|M|C)\s?\d/.test(n)) || d.names[0];
  // 번호 하나를 두 천체가 나눠 쓰면(C 14 → NGC 869·NGC 884) NGC/IC 번호를 앞세워 구분
  if (sharedPrimaryIds.has(id)) {
    const own = d.ids.find((x) => /^(NGC|IC) /.test(x));
    if (own) return `${own} · ${id}${nm && nm !== id ? ` ${nm}` : ''}`;
  }
  if (nm && nm !== id) return `${id} ${nm}`;
  // 이름이 없으면 두 번째 번호를 함께 (예: 'C 28 · NGC 752')
  const second = d.ids.find((x, i) => i > 0 && /^(NGC|IC) /.test(x));
  return second && (id.startsWith('C ') || id.startsWith('M ')) ? `${id} · ${second}` : id;
}

export function dsoAnnotationType(d: DsoRecord): 'messier' | 'ngc' | 'ic' | 'dso' {
  const p = d.ids[0];
  if (p.startsWith('M ')) return 'messier';
  if (d.ids.some((i) => i.startsWith('NGC '))) return 'ngc';
  if (d.ids.some((i) => i.startsWith('IC '))) return 'ic';
  return 'dso';
}

/**
 * 사진 화각 안의 심우주 천체를 주석으로 만든다.
 * 너무 작거나 어두운 천체로 사진이 덮이지 않도록: Messier·Caldwell·이름 있는 천체는 항상,
 * 그 밖에는 사진에서 지름 6픽셀 이상이거나 (사진 화각에 비해) 충분히 밝은 것만, 최대 maxCount 개.
 */
export function findDsosInField(
  cal: AstrometryCalibration,
  width: number,
  height: number,
  project: (ra: number, dec: number) => { x: number; y: number } | null,
  maxCount = 40
): { record: DsoRecord; ann: AstrometryAnnotationItem }[] {
  if (!dsoList || !cal.pixscale) return [];
  const radius = (Math.hypot(width, height) / 2) * (cal.pixscale / 3600) * 1.05;
  const fovDeg = (Math.max(width, height) * cal.pixscale) / 3600;
  // 화각이 넓을수록 밝은 천체만 (2° → 12등, 20° → 9등 정도)
  const magLimit = Math.max(7.5, Math.min(13.5, 13 - 3 * Math.log10(Math.max(0.3, fovDeg))));
  const out: { record: DsoRecord; ann: AstrometryAnnotationItem; pri: number }[] = [];
  const diag = Math.hypot(width, height);
  for (const d of dsoList) {
    const sizePx = (d.maj * 60) / cal.pixscale;
    const rx = sizePx / 2;
    // 중심이 사진 밖이어도 천체가 사진에 걸치면 포함 (큰 성운)
    const reachDeg = radius + Math.min(d.maj / 120, radius);
    if (Math.abs(d.dec - cal.dec) > reachDeg) continue;
    if (sepDeg(d.ra, d.dec, cal.ra, cal.dec) > reachDeg) continue;
    const p = project(d.ra, d.dec);
    if (!p) continue;
    const outside = Math.max(0, -p.x, p.x - width, -p.y, p.y - height);
    if (outside > 0 && (rx < 30 || outside > Math.min(rx, diag))) continue;
    const famous = d.ids[0].startsWith('M ') || d.ids[0].startsWith('C ') || d.names.length > 0;
    const brightEnough = d.mag !== null && d.mag <= magLimit;
    if (!famous && !(sizePx >= 6 && (brightEnough || d.mag === null)) && !(brightEnough && sizePx >= 2)) continue;
    // 화각보다 훨씬 큰 천체(예: 지름 5° 성운을 2° 사진에)는 윤곽이 사진 밖이라 의미가 없으므로 이름만 남기고 우선순위를 낮춘다
    const oversize = rx > diag;
    const pri =
      (oversize ? 400 : 0) +
      (d.ids[0].startsWith('M ') ? 0 : d.ids[0].startsWith('C ') ? 1 : d.names.length ? 2 : 3) * 100 +
      (d.mag ?? 20);
    // 장축 방향: 카탈로그 PA(북→동)를 WCS 로 투영해 영상 각도로
    let angleDeg = 0;
    if (d.min > 0 && d.min < d.maj) {
      const step = Math.min(0.05, Math.max(0.002, d.maj / 120));
      const pa = (d.pa * Math.PI) / 180;
      const cosDec = Math.max(0.01, Math.cos((d.dec * Math.PI) / 180));
      const q = project(d.ra + (step * Math.sin(pa)) / cosDec, d.dec + step * Math.cos(pa));
      if (q) angleDeg = (Math.atan2(q.y - p.y, q.x - p.x) * 180) / Math.PI;
    }
    const ry = d.min > 0 ? ((d.min * 60) / cal.pixscale) / 2 : rx;
    out.push({
      record: d,
      pri,
      ann: {
        type: dsoAnnotationType(d),
        names: [dsoDisplayName(d), ...d.ids, ...d.names, ...d.namesKo],
        label: dsoDisplayName(d),
        pixelx: Number(p.x.toFixed(1)),
        pixely: Number(p.y.toFixed(1)),
        radius: Number(Math.max(4, rx).toFixed(1)),
        ellipse: { rx: Number(Math.max(4, rx).toFixed(1)), ry: Number(Math.max(4, ry).toFixed(1)), angleDeg: Number(angleDeg.toFixed(1)) },
        vmag: d.mag ?? undefined,
      },
    });
  }
  out.sort((a, b) => a.pri - b.pri);
  return out.slice(0, maxCount).map(({ record, ann }) => ({ record, ann }));
}

/** 별 이름: 고유명(한국어) · 바이어 · 플램스티드 · HD 순으로 가장 알기 쉬운 이름 */
export function lookupStarName(
  ra: number,
  dec: number,
  hip?: number | null
): { display: string; names: string[]; star?: NamedStarRecord; hd?: number } | null {
  let s: NamedStarRecord | undefined = hip ? starByHip.get(hip) : undefined;
  if (!s && namedStars) {
    // 위치로 찾기 (20″ 이내)
    for (const c of namedStars) {
      if (Math.abs(c.dec - dec) > 0.006) continue;
      if (sepDeg(c.ra, c.dec, ra, dec) < 20 / 3600) {
        s = c;
        break;
      }
    }
  }
  const hd = s?.hd ?? (hip && hipToHd ? hipToHd.get(hip) : undefined);
  if (!s && !hd) return null;
  const parts: string[] = [];
  if (s?.properKo) parts.push(s.properKo);
  else if (s?.proper) parts.push(s.proper);
  const desig = s?.bayer || s?.flamsteed || (hd ? `HD ${hd}` : '');
  const display = parts.length ? (desig ? `${parts[0]} (${desig})` : parts[0]) : desig;
  const names = [display, s?.proper, s?.properKo, s?.bayer, s?.flamsteed, hd ? `HD ${hd}` : null, hip ? `HIP ${hip}` : null].filter(
    (x): x is string => Boolean(x)
  );
  return { display, names: Array.from(new Set(names)), star: s, hd: hd ?? undefined };
}

/** 'M31', 'ngc 7000', 'Caldwell 14', 'sh2-155', '안드로메다 은하', 'Vega', '베가' → 좌표 */
export function resolveObjectName(
  query: string
): { raDeg: number; decDeg: number; radiusDeg: number; label: string } | null {
  const q = query.trim();
  if (!q) return null;
  const norm = (t: string) => t.toLowerCase().replace(/caldwell/g, 'c').replace(/messier/g, 'm').replace(/[\s_\-·]/g, '');
  const nq = norm(q);
  if (dsoList) {
    for (const d of dsoList) {
      if (d.ids.some((i) => norm(i) === nq) || d.names.some((n) => norm(n) === nq) || d.namesKo.some((n) => norm(n) === nq)) {
        return { raDeg: d.ra, decDeg: d.dec, radiusDeg: Math.max(1.0, (d.maj / 60) * 2), label: dsoDisplayName(d) };
      }
    }
  }
  if (namedStars) {
    for (const s of namedStars) {
      const keys = [s.proper, s.properKo, s.bayer, s.flamsteed, s.hd ? `HD ${s.hd}` : null, s.hip ? `HIP ${s.hip}` : null];
      if (keys.some((k) => k && norm(k) === nq)) {
        return { raDeg: s.ra, decDeg: s.dec, radiusDeg: 2, label: lookupStarName(s.ra, s.dec, s.hip)?.display || q };
      }
    }
  }
  return null;
}
