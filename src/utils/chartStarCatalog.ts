/**
 * 전천성도 배경 별 목록 로더 (HYG named_stars + Tycho-2 광각 인덱스 병합)
 *  - 약 3,760개의 실제 육안·성도 별(J2000 적경·적위·등급 + B-V 색지수)을 한 번만 내려받아 캐시한다.
 *  - 번들에 포함하지 않고 public/catalogs/ 에서 지연 로드한다.
 */
import { fetchCatalogJson } from './catalogStore';

export interface ChartBgStar {
  ra: number;
  dec: number;
  mag: number;
  r: number;
  g: number;
  b: number;
}

interface NamedStarRaw {
  hip?: number | null;
  ra: number;
  dec: number;
  mag: number;
}

interface TychoStarRaw {
  hipId?: string | null;
  raDeg: number;
  decDeg: number;
  vtMag?: number;
  btMag?: number;
}

/** B-V 색지수를 자연스러운 천문 성도 별 색상(RGB)으로 변환 */
export function bvToStarRgb(bv: number | null | undefined): [number, number, number] {
  if (bv === null || bv === undefined || !Number.isFinite(bv)) {
    return [226, 238, 255];
  }
  if (bv < -0.05) return [182, 216, 255]; // O/B형 청백색
  if (bv < 0.25) return [214, 232, 255];  // A형 순백·청백
  if (bv < 0.55) return [246, 248, 255];  // F형 백색
  if (bv < 0.85) return [255, 242, 214];  // G형 담황색
  if (bv < 1.25) return [255, 218, 172];  // K형 주황빛
  return [255, 186, 138];                 // M형 적황색
}

let cachedPromise: Promise<ChartBgStar[]> | null = null;
let cachedStars: ChartBgStar[] | null = null;

export function getCachedChartStars(): ChartBgStar[] | null {
  return cachedStars;
}

export function loadChartStarCatalog(): Promise<ChartBgStar[]> {
  if (cachedStars) return Promise.resolve(cachedStars);
  if (!cachedPromise) {
    cachedPromise = (async () => {
      const [namedRes, tychoRes] = await Promise.allSettled([
        fetchCatalogJson<{ stars: NamedStarRaw[] }>('stars/named_stars.json'),
        fetchCatalogJson<{ stars: TychoStarRaw[] }>('index/tycho2_wide_index.json'),
      ]);

      const namedStars = namedRes.status === 'fulfilled' && Array.isArray(namedRes.value?.stars) ? namedRes.value.stars : [];
      const tychoStars = tychoRes.status === 'fulfilled' && Array.isArray(tychoRes.value?.stars) ? tychoRes.value.stars : [];

      // Tycho-2 에서 HIP → B-V 색지수 매핑 구축
      const hipBv = new Map<number, number>();
      const tychoParsed: { hip: number; ra: number; dec: number; mag: number; bv: number | null }[] = [];
      for (const s of tychoStars) {
        const m = s.hipId ? String(s.hipId).match(/(\d+)/) : null;
        const hip = m ? Number(m[1]) : 0;
        const mag = typeof s.vtMag === 'number' && Number.isFinite(s.vtMag) ? s.vtMag : 5.5;
        const bv =
          typeof s.btMag === 'number' && typeof s.vtMag === 'number' && Number.isFinite(s.btMag) && Number.isFinite(s.vtMag)
            ? (s.btMag - s.vtMag) * 0.85
            : null;
        if (hip > 0 && bv !== null && !hipBv.has(hip)) hipBv.set(hip, bv);
        if (Number.isFinite(s.raDeg) && Number.isFinite(s.decDeg)) {
          tychoParsed.push({ hip, ra: s.raDeg, dec: s.decDeg, mag, bv });
        }
      }

      const seenHip = new Set<number>();
      const out: ChartBgStar[] = [];

      for (const s of namedStars) {
        if (!Number.isFinite(s.ra) || !Number.isFinite(s.dec) || !Number.isFinite(s.mag)) continue;
        const hip = typeof s.hip === 'number' && s.hip > 0 ? s.hip : 0;
        if (hip > 0) seenHip.add(hip);
        const [r, g, b] = bvToStarRgb(hip > 0 ? hipBv.get(hip) : null);
        out.push({ ra: s.ra, dec: s.dec, mag: s.mag, r, g, b });
      }

      for (const s of tychoParsed) {
        if (s.hip > 0 && seenHip.has(s.hip)) continue;
        const [r, g, b] = bvToStarRgb(s.bv);
        out.push({ ra: s.ra, dec: s.dec, mag: s.mag, r, g, b });
      }

      // 밝은 별이 먼저 오도록 정렬 (시야별 등급 컷오프를 O(k) 로 끊기 위해)
      out.sort((a, b) => a.mag - b.mag);
      cachedStars = out;
      return out;
    })();
    cachedPromise.catch(() => {
      cachedPromise = null;
    });
  }
  return cachedPromise;
}
