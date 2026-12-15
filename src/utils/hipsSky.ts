/**
 * 하이브리드 실사 배경 (HiPS) — 단일 서베이 일관성 + 빠른 반응성 + 배경 얼룩 억제
 *
 *  - 전천(360°)부터 정밀 확대까지 동일한 서베이(DSS2 / 2MASS / AllWISE)와 동일한 고정 톤 곡선을 사용해
 *    광시야와 확대 구간 사이의 이질감·밝기 튐이 없다.
 *  - 사진 건판 배경 얼룩(청색/갈색/녹색 사각 패치)을 키우던 과도한 저휘도 감마·채도 증폭을 제거하고,
 *    사전 계산된 256단계 LUT로 어두운 배경의 잡음과 색 편차만 부드럽게 중화한다.
 *  - 드래그/이동 중에는 초고속 프리뷰(nearest + LUT), 정지 시에는 이중선형 보간(bilinear) + 상위 타일 폴백으로 그린다.
 */

export type HipsSurveyId = 'dss2' | '2mass' | 'allwise';

export const HIPS_SURVEYS: Record<HipsSurveyId, { label: string; urls: string[]; maxOrder: number }> = {
  dss2: {
    label: 'DSS2 컬러 (가시광)',
    urls: ['https://cdn.skies.esac.esa.int/DSSColor', 'https://alasky.cds.unistra.fr/DSS/DSSColor'],
    maxOrder: 9,
  },
  '2mass': {
    label: '2MASS 컬러 (근적외선)',
    urls: ['https://cdn.skies.esac.esa.int/2MASSColor', 'https://alasky.cds.unistra.fr/2MASS/Color'],
    maxOrder: 9,
  },
  allwise: {
    label: 'AllWISE 컬러 (중적외선)',
    urls: ['https://cdn.skies.esac.esa.int/AllWISEColor', 'https://alasky.cds.unistra.fr/AllWISE/RGB-W4-W2-W1'],
    maxOrder: 8,
  },
};

const D2R = Math.PI / 180;
const HALF_PI = Math.PI / 2;
const TILE = 512;
const ALLSKY_CELL = 64;
const ALLSKY_COLS = 27;

/** 연속 HEALPix NESTED 좌표 */
export function angToFaceXY(raDeg: number, decDeg: number, nside: number): { face: number; ix: number; iy: number } {
  const z = Math.sin(decDeg * D2R);
  const za = Math.abs(z);
  const tt = ((((raDeg * D2R) / HALF_PI) % 4) + 4) % 4;
  let face: number;
  let ix: number;
  let iy: number;
  if (za <= 2 / 3) {
    const temp1 = nside * (0.5 + tt);
    const temp2 = nside * z * 0.75;
    const jp = temp1 - temp2;
    const jm = temp1 + temp2;
    const ifp = Math.floor(jp / nside);
    const ifm = Math.floor(jm / nside);
    if (ifp === ifm) face = (((ifp % 4) + 4) % 4) + 4;
    else if (ifp < ifm) face = ((ifp % 4) + 4) % 4;
    else face = (((ifm % 4) + 4) % 4) + 8;
    ix = ((jm % nside) + nside) % nside;
    iy = nside - (((jp % nside) + nside) % nside);
  } else {
    const ntt = Math.min(3, Math.floor(tt));
    const tp = tt - ntt;
    const tmp = nside * Math.sqrt(3 * Math.max(0, 1 - za));
    const jp = Math.min(nside - 1e-4, Math.max(0, tp * tmp));
    const jm = Math.min(nside - 1e-4, Math.max(0, (1 - tp) * tmp));
    if (z >= 0) {
      face = ntt;
      ix = nside - jm;
      iy = nside - jp;
    } else {
      face = ntt + 8;
      ix = jp;
      iy = jm;
    }
  }
  ix = Math.min(nside - 1e-4, Math.max(0, ix));
  iy = Math.min(nside - 1e-4, Math.max(0, iy));
  return { face, ix, iy };
}

function interleave(ix: number, iy: number, order: number): number {
  let local = 0;
  for (let b = 0; b < order; b++) {
    if (ix & (1 << b)) local += 2 ** (2 * b);
    if (iy & (1 << b)) local += 2 ** (2 * b + 1);
  }
  return local;
}

/** 한 점의 타일 번호와 타일 안 화소 위치 */
export function locateInTile(raDeg: number, decDeg: number, order: number): { ipix: number; col: number; row: number } {
  const nside = 2 ** order;
  const { face, ix, iy } = angToFaceXY(raDeg, decDeg, nside);
  const ixi = Math.floor(ix);
  const iyi = Math.floor(iy);
  const ipix = face * nside * nside + interleave(ixi, iyi, order);
  return { ipix, col: (iy - iyi) * TILE, row: (ix - ixi) * TILE };
}

// ─── 타일 저장소 ──────────────────────────────────────────────────────────────
interface Raster {
  w: number;
  h: number;
  data: Uint8ClampedArray;
}

type Listener = () => void;

export class HipsTileStore {
  private allsky = new Map<HipsSurveyId, Raster | 'loading' | 'error'>();
  private tiles = new Map<string, Raster | 'loading' | 'error'>();
  private order: string[] = [];
  private listeners = new Set<Listener>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  /** 서베이별로 성공한 서버 */
  private baseIdx = new Map<HipsSurveyId, number>();
  lastError: string | null = null;

  constructor(private maxTiles = 180) {}

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    if (this.notifyTimer) return;
    // 여러 타일이 잇달아 도착하면 한 번만 다시 그리게
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.listeners.forEach((l) => l());
    }, 60);
  }

  private load(urls: string[], onOk: (r: Raster, idx: number) => void, onFail: () => void, idx = 0) {
    if (idx >= urls.length || typeof Image === 'undefined') {
      onFail();
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no 2d context');
        ctx.drawImage(img, 0, 0);
        onOk({ w: c.width, h: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data }, idx);
      } catch (e) {
        this.lastError = `실사 배경 화소를 읽지 못했습니다 (CORS): ${(e as Error).message}`;
        this.load(urls, onOk, onFail, idx + 1);
      }
    };
    img.onerror = () => this.load(urls, onOk, onFail, idx + 1);
    img.src = urls[idx];
  }

  private bases(survey: HipsSurveyId): string[] {
    const all = HIPS_SURVEYS[survey].urls;
    const first = this.baseIdx.get(survey) ?? 0;
    return [...all.slice(first), ...all.slice(0, first)];
  }

  getAllsky(survey: HipsSurveyId): Raster | null {
    const v = this.allsky.get(survey);
    if (v && v !== 'loading' && v !== 'error') return v;
    if (!v) {
      this.allsky.set(survey, 'loading');
      const bases = this.bases(survey);
      this.load(
        bases.map((b) => `${b}/Norder3/Allsky.jpg`),
        (r, i) => {
          this.allsky.set(survey, r);
          this.baseIdx.set(survey, HIPS_SURVEYS[survey].urls.indexOf(bases[i]));
          this.lastError = null;
          this.notify();
        },
        () => {
          this.allsky.set(survey, 'error');
          this.lastError = this.lastError ?? '실사 배경 서버(ESA·CDS)에 연결하지 못했습니다.';
          this.notify();
        }
      );
    }
    return null;
  }

  allskyFailed(survey: HipsSurveyId): boolean {
    return this.allsky.get(survey) === 'error';
  }

  /** 캐시에 이미 있는 타일만 조회 (추가 네트워크 요청 없음 — 상위 차수 폴백용) */
  peekTile(survey: HipsSurveyId, order: number, ipix: number): Raster | null {
    const v = this.tiles.get(`${survey}/${order}/${ipix}`);
    return v && v !== 'loading' && v !== 'error' ? v : null;
  }

  /** 있으면 바로, 없으면 내려받기 시작하고 null */
  getTile(survey: HipsSurveyId, order: number, ipix: number): Raster | null {
    const key = `${survey}/${order}/${ipix}`;
    const v = this.tiles.get(key);
    if (v && v !== 'loading' && v !== 'error') {
      const i = this.order.indexOf(key);
      if (i >= 0) this.order.splice(i, 1);
      this.order.push(key);
      return v;
    }
    if (!v) {
      this.tiles.set(key, 'loading');
      const dir = Math.floor(ipix / 10000) * 10000;
      this.load(
        this.bases(survey).map((b) => `${b}/Norder${order}/Dir${dir}/Npix${ipix}.jpg`),
        (r) => {
          this.tiles.set(key, r);
          this.order.push(key);
          while (this.order.length > this.maxTiles) {
            const old = this.order.shift();
            if (old) this.tiles.delete(old);
          }
          this.notify();
        },
        () => {
          this.tiles.set(key, 'error');
        }
      );
    }
    return null;
  }
}

/** 표시 해상도(도/화소)에 맞는 타일 차수. 0 이면 Allsky(약 6.9′/화소)로 충분 */
export function pickTileOrder(degPerPx: number, maxOrder: number): number {
  const allskyRes = 58.6323 / (ALLSKY_CELL * 8);
  if (degPerPx >= allskyRes * 0.9) return 0;
  for (let k = 3; k <= maxOrder; k++) {
    if (58.6323 / (TILE * 2 ** k) <= degPerPx * 1.1) return k;
  }
  return maxOrder;
}

// ─── 서베이별 고정 톤 매핑 LUT (배경 얼룩·건판 색편차 억제, 광시야↔확대 100% 일관) ──
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

interface ToneProfile {
  lut: Float32Array;
  satLut: Float32Array;
}

function buildToneProfile(floor: number, shadowGamma: number, midGain: number, isDss2: boolean): ToneProfile {
  const lut = new Float32Array(256);
  const satLut = new Float32Array(256);
  const invSpan = 1 / Math.max(0.05, 1 - floor);
  const low = isDss2 ? 0.04 : 0.02;
  const high = isDss2 ? 0.32 : 0.18;
  const baseSat = isDss2 ? 0.12 : 0.45;
  const peakSat = isDss2 ? 1.06 : 1.08;

  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    if (v <= floor) {
      lut[i] = 0;
    } else {
      const x = Math.min(1, (v - floor) * invSpan);
      // 어두운 배경은 부드럽게 눌러 사진 건판 얼룩을 잠재우고, 은하수·성운·별은 또렷하게 살린다
      const shadowRoll = Math.pow(x, shadowGamma);
      const brightLift = Math.pow(x, 0.76);
      const blend = smoothstep(0.05, 0.34, x);
      lut[i] = Math.min(1, Math.max(0, (shadowRoll * (1 - blend) + brightLift * blend) * midGain));
    }
    satLut[i] = baseSat + (peakSat - baseSat) * smoothstep(low, high, v);
  }
  return { lut, satLut };
}

const TONE_PROFILES: Record<HipsSurveyId, ToneProfile> = {
  // DSS2 건판 배경 편차(10~23/255)는 균일하게 누르고 별·성운 신호는 또렷하게 살림
  dss2: buildToneProfile(0.088, 1.24, 1.18, true),
  '2mass': buildToneProfile(0.035, 1.06, 1.12, false),
  allwise: buildToneProfile(0.035, 1.06, 1.12, false),
};

function sampleBilinear(
  raster: Raster,
  baseX: number,
  baseY: number,
  cellW: number,
  cellH: number,
  col: number,
  row: number,
  out: [number, number, number]
) {
  const u = Math.max(0, Math.min(cellW - 1.0001, col - 0.5));
  const v = Math.max(0, Math.min(cellH - 1.0001, row - 0.5));
  const x0 = u | 0;
  const y0 = v | 0;
  const x1 = x0 + 1 < cellW ? x0 + 1 : x0;
  const y1 = y0 + 1 < cellH ? y0 + 1 : y0;
  const fx = u - x0;
  const fy = v - y0;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  const rw = raster.w;
  const d = raster.data;
  const i00 = 4 * ((baseY + y0) * rw + (baseX + x0));
  const i10 = 4 * ((baseY + y0) * rw + (baseX + x1));
  const i01 = 4 * ((baseY + y1) * rw + (baseX + x0));
  const i11 = 4 * ((baseY + y1) * rw + (baseX + x1));

  out[0] = d[i00] * w00 + d[i10] * w10 + d[i01] * w01 + d[i11] * w11;
  out[1] = d[i00 + 1] * w00 + d[i10 + 1] * w10 + d[i01 + 1] * w01 + d[i11 + 1] * w11;
  out[2] = d[i00 + 2] * w00 + d[i10 + 2] * w10 + d[i01 + 2] * w01 + d[i11 + 2] * w11;
}

export interface PhotoLayer {
  data: Uint8ClampedArray;
  w: number;
  h: number;
  /** 하늘 → 사진 화소 (사진 원래 크기 기준) */
  project: (raDeg: number, decDeg: number) => { x: number; y: number } | null;
  opacity: number;
  /** 사진 화각 대략 범위 (빠른 제외용) */
  centerRa: number;
  centerDec: number;
  radiusDeg: number;
}

export interface RenderArgs {
  store: HipsTileStore;
  survey: HipsSurveyId;
  /** 출력 크기 (화소) */
  outW: number;
  outH: number;
  /** 출력 화소 → 하늘 (null 이면 하늘 밖) */
  toSky: (px: number, py: number) => { ra: number; dec: number } | null;
  degPerPx: number;
  opacity: number;
  /** 배경색 (0..255) */
  bg: [number, number, number];
  photo?: PhotoLayer | null;
  /** 이동 중 빠른 프리뷰 여부 (true 이면 nearest-neighbor 사용) */
  fast?: boolean;
}

export interface RenderResult {
  image: ImageData;
  /** 고해상도 타일을 아직 받는 중인 화소 비율 */
  pendingFraction: number;
  usedOrder: number;
  hasSky: boolean;
}

export function renderHybridSky(a: RenderArgs): RenderResult {
  const { outW, outH, store, survey } = a;
  const img = new ImageData(outW, outH);
  const px = img.data;
  const allsky = store.getAllsky(survey);
  const order = Math.min(HIPS_SURVEYS[survey].maxOrder, pickTileOrder(a.degPerPx, HIPS_SURVEYS[survey].maxOrder));
  const alpha = Math.min(1, Math.max(0, a.opacity));
  const useFast = Boolean(a.fast);
  const { lut, satLut } = TONE_PROFILES[survey];
  const rawBuf: [number, number, number] = [0, 0, 0];

  let pending = 0;
  let lastIpix = -1;
  let lastTile: Raster | null = null;
  const ph = a.photo;
  const cosR = ph ? Math.cos(ph.radiusDeg * D2R) : 0;
  const sinPd = ph ? Math.sin(ph.centerDec * D2R) : 0;
  const cosPd = ph ? Math.cos(ph.centerDec * D2R) : 0;

  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const o = 4 * (y * outW + x);
      let r = a.bg[0];
      let g = a.bg[1];
      let b = a.bg[2];
      const s = a.toSky(x + 0.5, y + 0.5);
      if (s) {
        let sampled = false;
        let rawR = 0;
        let rawG = 0;
        let rawB = 0;

        if (order > 0) {
          const loc = locateInTile(s.ra, s.dec, order);
          if (loc.ipix !== lastIpix) {
            lastIpix = loc.ipix;
            lastTile = store.getTile(survey, order, loc.ipix);
          }
          if (lastTile) {
            if (useFast) {
              const ti = 4 * (Math.min(lastTile.h - 1, loc.row | 0) * lastTile.w + Math.min(lastTile.w - 1, loc.col | 0));
              rawR = lastTile.data[ti];
              rawG = lastTile.data[ti + 1];
              rawB = lastTile.data[ti + 2];
            } else {
              sampleBilinear(lastTile, 0, 0, lastTile.w, lastTile.h, loc.col, loc.row, rawBuf);
              rawR = rawBuf[0];
              rawG = rawBuf[1];
              rawB = rawBuf[2];
            }
            sampled = true;
          } else {
            pending++;
            // 상위 차수 캐시 타일이 있으면 Allsky 대신 부드럽게 폴백
            for (let fo = order - 1; fo >= 3; fo--) {
              const fLoc = locateInTile(s.ra, s.dec, fo);
              const fTile = store.peekTile(survey, fo, fLoc.ipix);
              if (fTile) {
                const ti = 4 * (Math.min(fTile.h - 1, fLoc.row | 0) * fTile.w + Math.min(fTile.w - 1, fLoc.col | 0));
                rawR = fTile.data[ti];
                rawG = fTile.data[ti + 1];
                rawB = fTile.data[ti + 2];
                sampled = true;
                break;
              }
            }
          }
        }

        if (!sampled && allsky) {
          const { face, ix, iy } = angToFaceXY(s.ra, s.dec, 8);
          const ixi = Math.floor(ix);
          const iyi = Math.floor(iy);
          const ipix = face * 64 + interleave(ixi, iyi, 3);
          const baseX = (ipix % ALLSKY_COLS) * ALLSKY_CELL;
          const baseY = Math.floor(ipix / ALLSKY_COLS) * ALLSKY_CELL;
          if (useFast) {
            const col = baseX + Math.min(ALLSKY_CELL - 1, ((iy - iyi) * ALLSKY_CELL) | 0);
            const row = baseY + Math.min(ALLSKY_CELL - 1, ((ix - ixi) * ALLSKY_CELL) | 0);
            const ti = 4 * (row * allsky.w + col);
            rawR = allsky.data[ti];
            rawG = allsky.data[ti + 1];
            rawB = allsky.data[ti + 2];
          } else {
            sampleBilinear(
              allsky,
              baseX,
              baseY,
              ALLSKY_CELL,
              ALLSKY_CELL,
              (iy - iyi) * ALLSKY_CELL,
              (ix - ixi) * ALLSKY_CELL,
              rawBuf
            );
            rawR = rawBuf[0];
            rawG = rawBuf[1];
            rawB = rawBuf[2];
          }
          sampled = true;
        }

        if (sampled) {
          const R = lut[(rawR + 0.5) | 0];
          const G = lut[(rawG + 0.5) | 0];
          const B = lut[(rawB + 0.5) | 0];
          const l = 0.299 * R + 0.587 * G + 0.114 * B;
          const sat = satLut[(l * 255 + 0.5) | 0];
          const sr = Math.min(1, Math.max(0, l + (R - l) * sat)) * 255;
          const sg = Math.min(1, Math.max(0, l + (G - l) * sat)) * 255;
          const sb = Math.min(1, Math.max(0, l + (B - l) * sat)) * 255;
          r += (sr - r) * alpha;
          g += (sg - g) * alpha;
          b += (sb - b) * alpha;
        }

        // 내 사진 겹치기
        if (ph) {
          const sd = Math.sin(s.dec * D2R);
          const cd = Math.cos(s.dec * D2R);
          const cosSep = sd * sinPd + cd * cosPd * Math.cos((s.ra - ph.centerRa) * D2R);
          if (cosSep >= cosR) {
            const p = ph.project(s.ra, s.dec);
            if (p && p.x >= 0 && p.y >= 0 && p.x < ph.w - 0.5 && p.y < ph.h - 0.5) {
              const pi = 4 * ((p.y | 0) * ph.w + (p.x | 0));
              r += (ph.data[pi] - r) * ph.opacity;
              g += (ph.data[pi + 1] - g) * ph.opacity;
              b += (ph.data[pi + 2] - b) * ph.opacity;
            }
          }
        }
      }
      px[o] = r;
      px[o + 1] = g;
      px[o + 2] = b;
      px[o + 3] = 255;
    }
  }
  return {
    image: img,
    pendingFraction: pending / (outW * outH),
    usedOrder: order,
    hasSky: Boolean(allsky) || order > 0,
  };
}

/**
 * 사진만 투명 배경 위에 그린다 (사진 밖은 alpha 0).
 * 실사 배경과 따로 그려 두면, '누르는 동안 사진 숨기기' 때 다시 그리지 않고 바로 켜고 끌 수 있다.
 */
export function renderPhotoLayer(a: {
  outW: number;
  outH: number;
  toSky: (px: number, py: number) => { ra: number; dec: number } | null;
  photo: PhotoLayer;
  /** 계산할 범위 (출력 화소). 없으면 전체 */
  bbox?: { x0: number; y0: number; x1: number; y1: number };
}): ImageData {
  const { outW, outH, photo: ph } = a;
  const img = new ImageData(outW, outH);
  const px = img.data;
  const x0 = Math.max(0, Math.floor(a.bbox?.x0 ?? 0));
  const y0 = Math.max(0, Math.floor(a.bbox?.y0 ?? 0));
  const x1 = Math.min(outW, Math.ceil(a.bbox?.x1 ?? outW));
  const y1 = Math.min(outH, Math.ceil(a.bbox?.y1 ?? outH));
  const alpha = Math.round(Math.min(1, Math.max(0, ph.opacity)) * 255);
  const cosR = Math.cos(ph.radiusDeg * D2R);
  const sinPd = Math.sin(ph.centerDec * D2R);
  const cosPd = Math.cos(ph.centerDec * D2R);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const s = a.toSky(x + 0.5, y + 0.5);
      if (!s) continue;
      const cosSep =
        Math.sin(s.dec * D2R) * sinPd + Math.cos(s.dec * D2R) * cosPd * Math.cos((s.ra - ph.centerRa) * D2R);
      if (cosSep < cosR) continue;
      const p = ph.project(s.ra, s.dec);
      if (!p || p.x < 0 || p.y < 0 || p.x >= ph.w - 0.5 || p.y >= ph.h - 0.5) continue;
      const pi = 4 * ((p.y | 0) * ph.w + (p.x | 0));
      const o = 4 * (y * outW + x);
      px[o] = ph.data[pi];
      px[o + 1] = ph.data[pi + 1];
      px[o + 2] = ph.data[pi + 2];
      px[o + 3] = alpha;
    }
  }
  return img;
}

/**
 * 사진 여러 장을 한 장의 투명 층에 그린다 (분석한 사진 모두 보기).
 * 사진마다 화면에서 차지하는 범위(bbox)만 계산하고, 겹치면 목록 뒤쪽 사진이 위에 온다.
 */
export function renderPhotoLayers(a: {
  outW: number;
  outH: number;
  toSky: (px: number, py: number) => { ra: number; dec: number } | null;
  photos: { photo: PhotoLayer; bbox: { x0: number; y0: number; x1: number; y1: number } }[];
}): ImageData {
  const { outW, outH } = a;
  const img = new ImageData(outW, outH);
  const px = img.data;
  for (const { photo: ph, bbox } of a.photos) {
    const x0 = Math.max(0, Math.floor(bbox.x0));
    const y0 = Math.max(0, Math.floor(bbox.y0));
    const x1 = Math.min(outW, Math.ceil(bbox.x1));
    const y1 = Math.min(outH, Math.ceil(bbox.y1));
    if (x1 <= x0 || y1 <= y0) continue;
    const alpha = Math.round(Math.min(1, Math.max(0, ph.opacity)) * 255);
    const cosR = Math.cos(ph.radiusDeg * D2R);
    const sinPd = Math.sin(ph.centerDec * D2R);
    const cosPd = Math.cos(ph.centerDec * D2R);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const s = a.toSky(x + 0.5, y + 0.5);
        if (!s) continue;
        const cosSep =
          Math.sin(s.dec * D2R) * sinPd + Math.cos(s.dec * D2R) * cosPd * Math.cos((s.ra - ph.centerRa) * D2R);
        if (cosSep < cosR) continue;
        const p = ph.project(s.ra, s.dec);
        if (!p || p.x < 0 || p.y < 0 || p.x >= ph.w - 0.5 || p.y >= ph.h - 0.5) continue;
        const pi = 4 * ((p.y | 0) * ph.w + (p.x | 0));
        const o = 4 * (y * outW + x);
        px[o] = ph.data[pi];
        px[o + 1] = ph.data[pi + 1];
        px[o + 2] = ph.data[pi + 2];
        px[o + 3] = alpha;
      }
    }
  }
  return img;
}

// ─── 앱 전체가 함께 쓰는 실사 타일 보관소 ─────────────────────────────────────
let sharedStore: HipsTileStore | null = null;
export function getSharedHipsStore(): HipsTileStore {
  if (!sharedStore) sharedStore = new HipsTileStore(200);
  return sharedStore;
}

/**
 * '실시간 전천성도' 탭을 누르기 전에 전천 실사 배경을 미리 받아 둔다.
 * 탭을 열면 기다리지 않고 바로 사진 배경 위에 별자리가 그려진다.
 */
export function preloadHipsAllsky(): void {
  let survey: HipsSurveyId = 'dss2';
  try {
    const v = localStorage.getItem('astroplate_chart_survey');
    const parsed = v ? (JSON.parse(v) as HipsSurveyId) : null;
    if (parsed && parsed in HIPS_SURVEYS) survey = parsed;
  } catch {}
  getSharedHipsStore().getAllsky(survey);
}
