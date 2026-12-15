/**
 * 전천(all-sky) quad 해시 인덱스 — scripts/build_catalogs.py 가 만든 public/catalogs/index/allsky/* 를 사용
 *
 * astrometry.net 방식 블라인드 솔빙 (Lang et al. 2010):
 *  1. 검출 별을 밝은 순서로 늘려 가며 quad(4개) 를 만들고 기하 코드 (xC, yC, xD, yD) 를 계산
 *  2. 인덱스 quad 코드 해시에서 허용오차 안의 후보를 찾음 (패리티 ±1 모두)
 *  3. 후보마다 상사변환 가설 → 주변 인덱스 별을 영상에 투영 → verify.c 방식 log-odds (quad 별 제외)
 *  4. log-odds ≥ ln(1e9) 인 첫 가설을 최소제곱 TAN WCS 로 다듬고 다시 검증
 */
import type { AstrometryCalibration as AstroCalibration } from '../types/astronomy';
import type { CatalogStar } from '../data/celestialCatalog';
import { fetchCatalogBinary, fetchCatalogJson } from './catalogStore';
import {
  computeQuadFrom4Points,
  computeVerifyLogOdds,
  fitWcsFromMatchedPairs,
  skyToTangentPlane,
  skyCoordsToPixel,
  LOG_ODDS_TO_SOLVE,
  yieldToBrowserIfNeeded,
  computeClockMs,
  type DetectedStarXY,
} from './localPlateSolver';

export interface AllSkyIndexMeta {
  version: number;
  source: string;
  epoch: string;
  starCount: number;
  quadCount: number;
  magLimit: number;
  uniformize: { healpixNside: number; starsPerCell: number; dedupArcsec: number };
  quadBandsArcmin: [number, number][];
  decBandOffsets: number[];
  /** 4MB 이하 조각 파일 이름 (없으면 옛 단일 파일 stars.bin / ids.bin / quads.bin) */
  files?: { stars: string[]; ids?: string[]; quads: string[] };
}

export interface AllSkyIndex {
  meta: AllSkyIndexMeta;
  n: number;
  ra: Float64Array;
  dec: Float64Array;
  mag: Float32Array;
  hip: Uint32Array;
  ids: BigInt64Array | null;
  quads: Uint32Array; // 4 × M
  // 해시용 quad 코드 (xC, yC, xD, yD) 와 AB 각거리(도)
  codes: Float32Array; // 4 × M
  abDeg: Float32Array; // M
  /** 코드 격자 (xC, xD 칸, CSR). 칸 안의 quad 는 yC 순서로 정렬되어 있어 yC 범위를 이분 탐색한다. */
  grid: CodeGrid;
}

interface CodeGrid {
  bin: number;
  x0: number;
  y0: number;
  nx: number;
  ny: number;
  /** 칸 c 의 quad 는 items[start[c] .. start[c+1]) */
  start: Int32Array;
  items: Int32Array;
  /** items 와 같은 순서의 yC */
  yC: Float32Array;
}

/** 허용오차(기본 0.012)와 같은 크기의 칸: 이웃 ±1 칸만 보면 된다 */
const CODE_BIN = 0.012;

function buildCodeGrid(codes: Float32Array, m: number): CodeGrid {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let q = 0; q < m; q++) {
    const xC = codes[4 * q];
    if (!Number.isFinite(xC)) continue;
    const xD = codes[4 * q + 2];
    if (xC < minX) minX = xC;
    if (xC > maxX) maxX = xC;
    if (xD < minY) minY = xD;
    if (xD > maxY) maxY = xD;
  }
  if (!Number.isFinite(minX)) {
    return { bin: CODE_BIN, x0: 0, y0: 0, nx: 1, ny: 1, start: new Int32Array(2), items: new Int32Array(0), yC: new Float32Array(0) };
  }
  const x0 = minX - CODE_BIN;
  const y0 = minY - CODE_BIN;
  const nx = Math.floor((maxX - x0) / CODE_BIN) + 2;
  const ny = Math.floor((maxY - y0) / CODE_BIN) + 2;
  const cellOf = new Int32Array(m);
  const counts = new Int32Array(nx * ny + 1);
  for (let q = 0; q < m; q++) {
    const xC = codes[4 * q];
    if (!Number.isFinite(xC)) {
      cellOf[q] = -1;
      continue;
    }
    const c = Math.floor((xC - x0) / CODE_BIN) * ny + Math.floor((codes[4 * q + 2] - y0) / CODE_BIN);
    cellOf[q] = c;
    counts[c + 1]++;
  }
  const start = new Int32Array(nx * ny + 1);
  for (let c = 0; c < nx * ny; c++) start[c + 1] = start[c] + counts[c + 1];
  const fill = start.slice(0, nx * ny);
  const items = new Int32Array(start[nx * ny]);
  for (let q = 0; q < m; q++) {
    const c = cellOf[q];
    if (c >= 0) items[fill[c]++] = q;
  }
  // 칸마다 yC 오름차순 정렬
  const yC = new Float32Array(items.length);
  for (let c = 0; c < nx * ny; c++) {
    const a = start[c];
    const b = start[c + 1];
    if (b - a > 1) {
      const part = Array.from(items.subarray(a, b)).sort((p, q) => codes[4 * p + 1] - codes[4 * q + 1]);
      items.set(part, a);
    }
    for (let i = a; i < b; i++) yC[i] = codes[4 * items[i] + 1];
  }
  return { bin: CODE_BIN, x0, y0, nx, ny, start, items, yC };
}

let cached: AllSkyIndex | null = null;
let loading: Promise<AllSkyIndex | null> | null = null;

export function getLoadedAllSkyIndex(): AllSkyIndex | null {
  return cached;
}

/** 이진 버퍼로 인덱스 구성 (브라우저 fetch / Node 테스트 공용) */
export function buildAllSkyIndexFromBuffers(
  meta: AllSkyIndexMeta,
  starsBuf: ArrayBuffer,
  quadsBuf: ArrayBuffer,
  idsBuf?: ArrayBuffer | null
): AllSkyIndex {
  const n = Math.floor(starsBuf.byteLength / 16);
  const dv = new DataView(starsBuf);
  const ra = new Float64Array(n);
  const dec = new Float64Array(n);
  const mag = new Float32Array(n);
  const hip = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    ra[i] = (dv.getUint32(o, true) / 4294967296) * 360;
    dec[i] = (dv.getInt32(o + 4, true) / 2147483647) * 90;
    mag[i] = dv.getInt16(o + 8, true) / 1000;
    hip[i] = dv.getUint32(o + 12, true);
  }
  const quads = new Uint32Array(quadsBuf.slice(0));
  const m = Math.floor(quads.length / 4);
  const codes = new Float32Array(4 * m);
  const abDeg = new Float32Array(m);

  for (let q = 0; q < m; q++) {
    const s = [quads[4 * q], quads[4 * q + 1], quads[4 * q + 2], quads[4 * q + 3]];
    // quad 중심(첫 두 별 = A,B 의 중점 근사)에서 접평면 투영
    const cRa = ra[s[0]];
    const cDec = dec[s[0]];
    const pts = s.map((i) => {
      const tp = skyToTangentPlane(ra[i], dec[i], cRa, cDec);
      return tp ? { x: tp.xi, y: tp.eta } : { x: NaN, y: NaN };
    });
    const code = computeQuadFrom4Points(pts, [0, 1, 2, 3]);
    if (!code || !Number.isFinite(code.xC)) {
      codes[4 * q] = NaN;
      continue;
    }
    // 코드 계산 과정에서 A/B·C/D 순서가 정해지므로 그 순서로 별 번호를 다시 저장
    for (let k = 0; k < 4; k++) quads[4 * q + k] = s[code.starIndices[k]];
    codes[4 * q] = code.xC;
    codes[4 * q + 1] = code.yC;
    codes[4 * q + 2] = code.xD;
    codes[4 * q + 3] = code.yD;
    abDeg[q] = code.scale;
  }

  return {
    meta,
    n,
    ra,
    dec,
    mag,
    hip,
    ids: idsBuf ? new BigInt64Array(idsBuf.slice(0)) : null,
    quads,
    codes,
    abDeg,
    grid: buildCodeGrid(codes, m),
  };
}

/** 마지막 인덱스 불러오기 실패 이유 (실패 안내용) */
let lastLoadError: string | null = null;
export function getAllSkyLoadError(): string | null {
  return lastLoadError;
}

/** 조각 파일들을 받아 하나로 잇는다 */
async function fetchParts(names: string[]): Promise<ArrayBuffer | null> {
  const bufs = await Promise.all(names.map((fn) => fetchCatalogBinary(`index/allsky/${fn}`)));
  if (bufs.some((b) => !b)) return null;
  const total = bufs.reduce((a, b) => a + b!.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const b of bufs) {
    out.set(new Uint8Array(b!), o);
    o += b!.byteLength;
  }
  return out.buffer;
}

/** public/catalogs/index/allsky/ 에서 인덱스를 받아 메모리에 올린다 (최초 1회, 약 28MB) */
export function loadAllSkyIndex(): Promise<AllSkyIndex | null> {
  if (cached) return Promise.resolve(cached);
  if (loading) return loading;
  loading = (async () => {
    try {
      const meta = await fetchCatalogJson<AllSkyIndexMeta>('index/allsky/meta.json');
      if (!meta) {
        lastLoadError = 'meta.json 을 받지 못함';
        return null;
      }
      const f = meta.files ?? { stars: ['stars.bin'], ids: ['ids.bin'], quads: ['quads.bin'] };
      const [sb, qb, ib] = await Promise.all([fetchParts(f.stars), fetchParts(f.quads), f.ids ? fetchParts(f.ids) : null]);
      if (!sb || !qb) {
        lastLoadError = '인덱스 파일을 받지 못함';
        return null;
      }
      // 파일 크기가 meta.json 의 개수와 맞는지 — 옛 파일이 섞이면 quad 가 엉뚱한 별을 가리켜 조용히 실패한다
      const bad: string[] = [];
      if (sb.byteLength !== meta.starCount * 16) bad.push(`stars ${sb.byteLength}B ≠ ${meta.starCount * 16}B`);
      if (qb.byteLength !== meta.quadCount * 16) bad.push(`quads ${qb.byteLength}B ≠ ${meta.quadCount * 16}B`);
      if (ib && ib.byteLength !== meta.starCount * 8) bad.push(`ids ${ib.byteLength}B ≠ ${meta.starCount * 8}B`);
      if (bad.length) {
        lastLoadError = `전천 인덱스 파일이 서로 맞지 않음 (${bad.join(', ')}) — 옛 파일이 섞였습니다`;
        console.error('[AstroPlate] ' + lastLoadError);
        return null;
      }
      lastLoadError = null;
      cached = buildAllSkyIndexFromBuffers(meta, sb, qb, ib);
      return cached;
    } catch (e) {
      lastLoadError = `불러오기 오류: ${e instanceof Error ? e.message : String(e)}`;
      return null;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

export function setAllSkyIndex(idx: AllSkyIndex | null): void {
  cached = idx;
}

/** 원뿔 검색 (적위 1° 띠 + 띠 안 적경 이진탐색). 반환: 별 번호 (밝기순) */
export function queryAllSkyCone(idx: AllSkyIndex, raDeg: number, decDeg: number, radiusDeg: number): number[] {
  const out: number[] = [];
  const d2r = Math.PI / 180;
  const cosR = Math.cos(radiusDeg * d2r);
  const s0 = Math.sin(decDeg * d2r);
  const c0 = Math.cos(decDeg * d2r);
  const b0 = Math.max(0, Math.floor(decDeg - radiusDeg + 90));
  const b1 = Math.min(179, Math.floor(decDeg + radiusDeg + 90));
  const offs = idx.meta.decBandOffsets;
  // 극 근처이거나 반경이 크면 띠 전체를 검사
  const cosDecMax = Math.cos(Math.min(89.9, Math.max(Math.abs(decDeg - radiusDeg), Math.abs(decDeg + radiusDeg))) * d2r);
  const raHalf = Math.abs(decDeg) + radiusDeg >= 89.5 ? 180 : Math.min(180, radiusDeg / Math.max(1e-3, cosDecMax));
  for (let b = b0; b <= b1; b++) {
    const lo = offs[b];
    const hi = offs[b + 1];
    const ranges: [number, number][] =
      raHalf >= 180
        ? [[0, 360]]
        : raDeg - raHalf < 0
        ? [[raDeg - raHalf + 360, 360], [0, raDeg + raHalf]]
        : raDeg + raHalf >= 360
        ? [[raDeg - raHalf, 360], [0, raDeg + raHalf - 360]]
        : [[raDeg - raHalf, raDeg + raHalf]];
    for (const [r0, r1] of ranges) {
      // 이진탐색으로 r0 위치
      let a = lo;
      let z = hi;
      while (a < z) {
        const mid = (a + z) >> 1;
        if (idx.ra[mid] < r0) a = mid + 1;
        else z = mid;
      }
      for (let i = a; i < hi && idx.ra[i] <= r1; i++) {
        const sd = Math.sin(idx.dec[i] * d2r);
        const cd = Math.cos(idx.dec[i] * d2r);
        if (s0 * sd + c0 * cd * Math.cos((idx.ra[i] - raDeg) * d2r) >= cosR) out.push(i);
      }
    }
  }
  out.sort((p, q) => idx.mag[p] - idx.mag[q]);
  return out;
}

export function allSkyStarToCatalogStar(idx: AllSkyIndex, i: number, constellation = ''): CatalogStar {
  const gid = idx.ids ? idx.ids[i] : 0n;
  const hip = idx.hip[i];
  const name = hip ? `HIP ${hip}` : gid && gid !== 0n ? `Gaia DR3 ${gid.toString()}` : `별 V=${idx.mag[i].toFixed(1)}`;
  return {
    id: hip ? `hip_${hip}` : gid && gid !== 0n ? `gaia_${gid.toString()}` : `allsky_${i}`,
    nameKo: name,
    nameEn: name,
    bayer: gid && gid !== 0n && hip ? `${name} · Gaia DR3 ${gid.toString()}` : name,
    constellation,
    raDeg: idx.ra[i],
    decDeg: idx.dec[i],
    mag: Number(idx.mag[i].toFixed(2)),
  };
}

export interface AllSkySolveResult {
  calibration: AstroCalibration;
  matchedPairs: { imgIdx: number; catStar: CatalogStar }[];
  logOdds: number;
  rmsPx: number;
  hypothesesTested: number;
  quadsTried: number;
  referencePool: CatalogStar[];
  /** 힌트가 있을 때 해를 찾은 탐색 반경 (도) */
  searchRingDeg?: number;
}

/**
 * 전천 블라인드 솔빙
 * @param pixscaleRange 픽셀 스케일 범위(″/px, 처리 영상 기준). 모르면 생략 (0.5″ ~ 400″)
 * @param center 지향 좌표 힌트가 있으면 그 주변(radiusDeg 안) 가설만 시험
 */
export async function solveWithAllSkyIndex(
  idx: AllSkyIndex,
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  opts: {
    pixscaleRange?: [number, number];
    /** 힌트 좌표: radiusDeg 안부터 찾고, 실패하면 maxRadiusDeg 까지 두 배씩 넓힌다 */
    center?: { raDeg: number; decDeg: number; radiusDeg: number; maxRadiusDeg?: number };
    maxImageStars?: number;
    codeTolerance?: number;
    timeBudgetMs?: number;
  } = {}
): Promise<AllSkySolveResult | null> {
  const W = imageWidth;
  const H = imageHeight;
  const diagPx = Math.hypot(W, H);
  const nImg = Math.min(detectedStars.length, opts.maxImageStars ?? 40);
  if (nImg < 5) return null;
  const tol = opts.codeTolerance ?? 0.012;
  const tol2 = tol * tol;
  const [psMin, psMax] = opts.pixscaleRange ?? [0.5, 400];
  const sigma0Px = Math.max(1.5, diagPx * 0.0012);
  // 시간 예산은 계산 시간으로 잰다 (탭을 바꿔 브라우저가 기다리게 한 시간은 빼고)
  const t0 = computeClockMs();
  const budget = opts.timeBudgetMs ?? 10000;
  const d2r = Math.PI / 180;

  // astrometry.net 처럼 영상 별 순서를 '공간적으로 고르게' 다시 정렬 (uniformize):
  // 격자 칸마다 밝은 순서로 하나씩 번갈아 뽑아, 성단 중심부의 밝은 별만으로 quad 를 만드는 것을 피한다.
  const gx = W >= H ? 4 : 3;
  const gy = W >= H ? 3 : 4;
  const cells: number[][] = Array.from({ length: gx * gy }, () => []);
  for (let i = 0; i < Math.min(detectedStars.length, nImg * 3); i++) {
    const s = detectedStars[i];
    const cx = Math.min(gx - 1, Math.max(0, Math.floor((s.x / W) * gx)));
    const cy = Math.min(gy - 1, Math.max(0, Math.floor((s.y / H) * gy)));
    cells[cy * gx + cx].push(i);
  }
  const order: number[] = [];
  for (let r = 0; order.length < nImg; r++) {
    let added = false;
    for (const c of cells) {
      if (r < c.length && order.length < nImg) {
        order.push(c[r]);
        added = true;
      }
    }
    if (!added) break;
  }
  const ordered = order.map((i) => detectedStars[i]);
  // 영상 좌표: lx = W/2 − x (패리티 +1 일 때 동쪽=왼쪽), ly = H/2 − y (북쪽=위)
  const L = ordered.map((s) => ({ x: W / 2 - s.x, y: H / 2 - s.y }));
  let hypotheses = 0;
  let quadsTried = 0;

  const sepFrom = (c: { raDeg: number; decDeg: number }, starIdx: number) =>
    Math.acos(
      Math.min(
        1,
        Math.sin(c.decDeg * d2r) * Math.sin(idx.dec[starIdx] * d2r) +
          Math.cos(c.decDeg * d2r) * Math.cos(idx.dec[starIdx] * d2r) * Math.cos((idx.ra[starIdx] - c.raDeg) * d2r)
      )
    ) / d2r;

  /** 한 번의 탐색: 힌트 중심에서 (minR, maxR] 고리 안의 가설만 시험 */
  const runPass = async (minR: number, maxR: number, passBudgetMs: number) => {
    const tp0 = computeClockMs();
    for (let n = 3; n < L.length; n++) {
      // n 번째(0-기준) 별을 가장 어두운 구성원으로 하는 quad 들 (astrometry.net 과 같은 밝기 우선 순서)
      for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++)
          for (let c = b + 1; c < n; c++) {
            const iq = computeQuadFrom4Points(L, [a, b, c, n]);
            if (!iq || iq.scale < diagPx * 0.1) continue;
            quadsTried++;
            const abPx = iq.scale;
            for (let par = 0; par < 2; par++) {
              const parity = par === 0 ? 1 : -1;
              const yC = parity * iq.yC;
              const yD = parity * iq.yD;
              const g = idx.grid;
              const kx0 = Math.floor((iq.xC - g.x0) / g.bin);
              const ky0 = Math.floor((iq.xD - g.y0) / g.bin);
              const yLo = yC - tol;
              const yHi = yC + tol;
              const kr = Math.max(1, Math.ceil(tol / g.bin));
              for (let kx = Math.max(0, kx0 - kr); kx <= Math.min(g.nx - 1, kx0 + kr); kx++)
                for (let ky = Math.max(0, ky0 - kr); ky <= Math.min(g.ny - 1, ky0 + kr); ky++) {
                  const cell = kx * g.ny + ky;
                  const end = g.start[cell + 1];
                  // 칸 안은 yC 순서: yC − tol 이상인 첫 항목부터 yC + tol 까지만 본다
                  let lo = g.start[cell];
                  let hi = end;
                  while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (g.yC[mid] < yLo) lo = mid + 1;
                    else hi = mid;
                  }
                  for (let it = lo; it < end && g.yC[it] <= yHi; it++) {
                    const q = g.items[it];
                    const dxC = idx.codes[4 * q] - iq.xC;
                    const dyC = idx.codes[4 * q + 1] - yC;
                    const dxD = idx.codes[4 * q + 2] - iq.xD;
                    const dyD = idx.codes[4 * q + 3] - yD;
                    if (dxC * dxC + dyC * dyC + dxD * dxD + dyD * dyD > tol2) continue;
                    const scaleArcsec = (idx.abDeg[q] * 3600) / abPx;
                    if (scaleArcsec < psMin || scaleArcsec > psMax) continue;
                    if (opts.center) {
                      const sep = sepFrom(opts.center, idx.quads[4 * q]);
                      if (sep > maxR || sep <= minR) continue;
                    }
                    hypotheses++;
                    const res = testHypothesis(idx, detectedStars, ordered, order, L, W, H, q, iq, parity, sigma0Px, nImg);
                    if (res) return res;
                  }
                }
            }
          }
      await yieldToBrowserIfNeeded(8);
      const now = computeClockMs();
      if (now - tp0 > passBudgetMs || now - t0 > budget) break;
    }
    return null;
  };

  // 힌트 반경 radiusDeg, ×2, ×4 … maxRadiusDeg (결과의 searchRingDeg 보고용)
  const rings: number[] = [];
  if (opts.center) {
    const maxR = Math.max(opts.center.radiusDeg, opts.center.maxRadiusDeg ?? opts.center.radiusDeg);
    for (let r = opts.center.radiusDeg; ; r *= 2) {
      rings.push(Math.min(r, maxR));
      if (r >= maxR) break;
    }
  }
  // 한 번의 탐색으로 최대 반경 안의 가설을 모두 시험한다.
  // (예전에는 고리마다 시간을 나눠 처음부터 다시 탐색했는데, 시간 대부분이 영상 quad 를 만드는 데
  //  들어가서 고리마다 다시 하면 낭비였다. 첫 고리 몫(10초의 1/4)이 모자라면 맞는 힌트를 줘도
  //  바깥 고리는 안쪽을 빼고 찾으므로 끝내 못 찾았다 — 예: Dec +70° M81·M82, 화각 3.7°.)
  const res = await runPass(-1, opts.center ? rings[rings.length - 1] : 181, budget);
  if (res) {
    let ring: number | undefined;
    if (opts.center) {
      const c = res.calibration;
      const sep =
        Math.acos(
          Math.min(
            1,
            Math.sin(opts.center.decDeg * d2r) * Math.sin(c.dec * d2r) +
              Math.cos(opts.center.decDeg * d2r) * Math.cos(c.dec * d2r) * Math.cos((c.ra - opts.center.raDeg) * d2r)
          )
        ) / d2r;
      ring = rings.find((r) => sep <= r) ?? rings[rings.length - 1];
    }
    return { ...res, hypothesesTested: hypotheses, quadsTried, searchRingDeg: opts.center ? ring : 181 };
  }
  return null;
}

function testHypothesis(
  idx: AllSkyIndex,
  detectedStars: DetectedStarXY[],
  ordered: DetectedStarXY[],
  order: number[],
  L: { x: number; y: number }[],
  W: number,
  H: number,
  q: number,
  iq: NonNullable<ReturnType<typeof computeQuadFrom4Points>>,
  parity: number,
  sigma0Px: number,
  nImg: number
): Omit<AllSkySolveResult, 'hypothesesTested' | 'quadsTried' | 'searchRingDeg'> | null {
  const qs = [idx.quads[4 * q], idx.quads[4 * q + 1], idx.quads[4 * q + 2], idx.quads[4 * q + 3]];
  const A = qs[0];
  const B = qs[1];
  const cRa = idx.ra[A];
  const cDec = idx.dec[A];
  const tB = skyToTangentPlane(idx.ra[B], idx.dec[B], cRa, cDec);
  if (!tB) return null;
  const iA = iq.starIndices[0];
  const iB = iq.starIndices[1];
  const ux0 = L[iA].x * parity;
  const uy0 = L[iA].y;
  const dux = L[iB].x * parity - ux0;
  const duy = L[iB].y - uy0;
  const distImg = Math.hypot(dux, duy);
  const distCat = Math.hypot(tB.xi, tB.eta);
  if (distImg < 1 || distCat <= 0) return null;
  const s = distCat / distImg; // deg/px
  const rot = Math.atan2(tB.eta, tB.xi) - Math.atan2(duy, dux);
  const cosR = Math.cos(rot);
  const sinR = Math.sin(rot);
  const tx = -s * (ux0 * cosR - uy0 * sinR);
  const ty = -s * (ux0 * sinR + uy0 * cosR);

  // 영상 중심(접평면 좌표 tx, ty)의 하늘 좌표 근사 → 주변 인덱스 별 검색
  const fieldRadius = (Math.hypot(W, H) / 2) * s * 1.05;
  const centerApprox = tangentToSkyLocal(tx, ty, cRa, cDec);
  const cone = queryAllSkyCone(idx, centerApprox.ra, centerApprox.dec, fieldRadius);
  if (cone.length < 5) return null;

  const refXY: { x: number; y: number }[] = [];
  const refStar: number[] = [];
  const quadRefLocal: number[] = [];
  for (const i of cone) {
    const tp = skyToTangentPlane(idx.ra[i], idx.dec[i], cRa, cDec);
    if (!tp) continue;
    const rx = (tp.xi - tx) / s;
    const ry = (tp.eta - ty) / s;
    const ux = rx * cosR + ry * sinR;
    const uy = -rx * sinR + ry * cosR;
    const px = W / 2 - ux * parity;
    const py = H / 2 - uy;
    if (px < 0 || py < 0 || px >= W || py >= H) continue;
    if (qs.includes(i)) quadRefLocal.push(refXY.length);
    refXY.push({ x: px, y: py });
    refStar.push(i);
  }
  if (refXY.length < 6) return null;

  const nTest = Math.min(detectedStars.length, Math.max(nImg, refXY.length * 3));
  // quad 별의 원래(밝기순) 번호
  const quadImg = iq.starIndices.map((k) => order[k]);
  const quadCenter = {
    cx: (ordered[iA].x + ordered[iB].x) / 2,
    cy: (ordered[iA].y + ordered[iB].y) / 2,
    radiusPx: distImg / 2,
  };
  const v = computeVerifyLogOdds(
    detectedStars.slice(0, nTest),
    refXY,
    W,
    H,
    sigma0Px,
    quadCenter,
    { testIdx: quadImg, refIdx: quadRefLocal }
  );
  if (v.logOdds < LOG_ODDS_TO_SOLVE || v.matches.length < 3) return null;

  // 일치 쌍(quad 4개 + 검증 일치) 으로 WCS 적합 → 재매칭 → 최종 검증
  const pairs = [
    ...quadImg.map((ti, k) => ({ imgIdx: ti, star: qs[k] })),
    ...v.matches.map((m) => ({ imgIdx: m.ti, star: refStar[m.ri] })),
  ];
  let fit = fitWcsFromMatchedPairs(
    pairs.map((p) => ({ x: detectedStars[p.imgIdx].x, y: detectedStars[p.imgIdx].y, raDeg: idx.ra[p.star], decDeg: idx.dec[p.star] })),
    W,
    H,
    centerApprox.ra,
    centerApprox.dec
  );
  if (!fit) return null;
  let finalPairs = pairs;
  let finalLogOdds = v.logOdds;
  for (let iter = 0; iter < 2; iter++) {
    const ref2: { x: number; y: number }[] = [];
    const star2: number[] = [];
    for (const i of queryAllSkyCone(idx, fit.calibration.ra, fit.calibration.dec, fit.calibration.radius * 1.05)) {
      const p = skyCoordsToPixel(idx.ra[i], idx.dec[i], W, H, fit.calibration);
      if (!p || p.x < 0 || p.y < 0 || p.x >= W || p.y >= H) continue;
      ref2.push(p);
      star2.push(i);
    }
    const nT = Math.min(detectedStars.length, Math.max(30, ref2.length * 3));
    const v2 = computeVerifyLogOdds(detectedStars.slice(0, nT), ref2, W, H, sigma0Px);
    if (v2.matches.length < 5) break;
    finalLogOdds = v2.logOdds;
    finalPairs = v2.matches.map((m) => ({ imgIdx: m.ti, star: star2[m.ri] }));
    const refit = fitWcsFromMatchedPairs(
      finalPairs.map((p) => ({ x: detectedStars[p.imgIdx].x, y: detectedStars[p.imgIdx].y, raDeg: idx.ra[p.star], decDeg: idx.dec[p.star] })),
      W,
      H,
      fit.calibration.ra,
      fit.calibration.dec
    );
    if (!refit) break;
    fit = refit;
  }
  if (finalLogOdds < LOG_ODDS_TO_SOLVE || fit.rmsPx > Math.max(3.4, Math.hypot(W, H) * 0.0024)) return null;

  const pool = queryAllSkyCone(idx, fit.calibration.ra, fit.calibration.dec, fit.calibration.radius * 1.1).map((i) =>
    allSkyStarToCatalogStar(idx, i)
  );
  return {
    calibration: fit.calibration,
    matchedPairs: finalPairs.map((p) => ({ imgIdx: p.imgIdx, catStar: allSkyStarToCatalogStar(idx, p.star) })),
    logOdds: finalLogOdds,
    rmsPx: fit.rmsPx,
    referencePool: pool,
  };
}

function tangentToSkyLocal(xiDeg: number, etaDeg: number, ra0: number, dec0: number) {
  const d2r = Math.PI / 180;
  const xi = xiDeg * d2r;
  const eta = etaDeg * d2r;
  const rho = Math.hypot(xi, eta);
  if (rho < 1e-12) return { ra: ra0, dec: dec0 };
  const c = Math.atan(rho);
  const dec = Math.asin(Math.cos(c) * Math.sin(dec0 * d2r) + (eta * Math.sin(c) * Math.cos(dec0 * d2r)) / rho);
  const ra =
    ra0 * d2r +
    Math.atan2(xi * Math.sin(c), rho * Math.cos(dec0 * d2r) * Math.cos(c) - eta * Math.sin(dec0 * d2r) * Math.sin(c));
  return { ra: (((ra / d2r) % 360) + 360) % 360, dec: dec / d2r };
}
