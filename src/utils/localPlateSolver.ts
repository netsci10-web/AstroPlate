/**
 * Browser-Native Local Astrometry Plate Solver Engine
 * dstndstn/astrometry.net 과 Lang et al. (2010, AJ 139, 1782) 의 구조를 따른다:
 * 1. 별 검출(image2xy 유사): 배경 격자 차감, 1-4-6-4-1 이항(≈가우시안 σ≈1px) 평활, 국소 최대, 모멘트 기반 FWHM/타원율 필터
 * 2. Quad 기하 해시: 가장 먼 두 별 A,B 를 기준으로 C,D 의 상대좌표 (xC,yC,xD,yD) — 이동·회전·축척 불변,
 *    대칭 깨기 xC+xD ≤ 1, xC ≤ xD. 패리티(좌우 반전)는 y 부호 반전으로 양쪽 모두 시험
 *    (astrometry.net 은 B 를 (1,1)에 두지만 여기서는 (1,0)에 둔다. 영상·카탈로그에 같은 규약을 쓰므로 동치)
 * 3. 검증: solver/verify.c 방식 Bayesian log-odds (방해성 비율 0.25, 가설을 만든 별 제외),
 *    채택 기준 log-odds ≥ ln(1e9) (astrometry.net 기본값)
 * 4. WCS: TAN(gnomonic) 투영 + 상사변환(축척·회전·패리티) 반복 최소제곱 적합. SIP 왜곡 다항식은 적합하지 않음
 * 5. 기준 카탈로그: Tycho-2 (I/259, ICRS J2000.0 평균위치) 밝은 별 부분집합, Gaia DR3 (I/355, ICRS epoch J2016.0) 대상 필드
 * 방위각(orientation)/패리티 숫자는 nova.astrometry.net API 값과 같은 규약이다 (types/astronomy.ts 주석 참고).
 */

import {
  SolvedAstroData,
  AstrometryAnnotationItem as AstroAnnotation,
  AstrometryCalibration as AstroCalibration,
  DualIndexComparisonTelemetry,
  NebulaPipelineTelemetry,
} from '../types/astronomy';
import { BRIGHT_STARS, CONSTELLATION_FIGURES, CatalogStar } from '../data/celestialCatalog';
import { loadConstellationFigures } from './constellationFigures';
import {
  IAU_CONSTELLATIONS,
  identifyConstellations,
  formatTitleWithCatalogPriority,
  getConstellationObjectTitle,
  getConstellationLinesForImage,
  resolveSpecialNamedStarLabel,
} from './constellations';
import { angularSeparation } from './coordinateMath';
import { downsampleAreaAverage, parseSexagesimal, type FitsPointingHint } from './fitsImage';
import { decodeAstroFile, isAstroRawFile } from './astroImageFiles';
import { solveUltraWideField } from './wideFieldSolver';
import { getAllSkyLoadError, getLoadedAllSkyIndex, loadAllSkyIndex, solveWithAllSkyIndex, queryAllSkyCone } from './allSkyIndex';
import { analyseImageQuality, type MeasurementPlane } from './imageQuality';
import type { ImageQualitySummary } from '../types/astronomy';
import { setFitsDisplayPlane } from './fitsDisplayCache';
import { fitSipFromPairs, sipSkyToPixel } from './wcsSip';
import {
  TYCHO2_WIDE_INDEX_DATA,
  GAIA_DR3_DEEPSKY_INDEX_DATA,
  queryLocalTycho2Cone,
  queryLocalGaiaDr3Field,
  getCustomCachedGaiaFields,
  downloadLiveDualIndexTileFromVizier,
  ensureLocalIndexesLoaded,
} from './dualIndexCatalog';
import { fetchCatalogJson } from './catalogStore';
import { ensureObjectCatalogs, findDsosInField, isSharedDsoId, lookupStarName, resolveObjectName } from './objectCatalog';

export interface DetectedStarXY {
  x: number;        // Sub-pixel centroid X in original image pixels
  y: number;        // Sub-pixel centroid Y in original image pixels
  flux: number;     // Integrated background-subtracted circular aperture flux
  peak: number;     // Peak pixel intensity above local sky background
  radius: number;   // Estimated HFR / star PSF radius in pixels
  instMag: number;  // Instrumental magnitude estimate
  fwhm?: number;    // FWHM in pixels from 2nd central moments
  ellipticity?: number; // Ellipticity e = 1 - b/a
  axisRatio?: number;   // Major/minor axis ratio a/b (roundness cutoff: 0.7 ~ 1.35)
  snr?: number;     // Local signal-to-noise ratio (Peak / sigma_local)
}

export interface DsoCatalogEntry {
  id: string;
  names: string[];
  nameKo: string;
  type: 'messier' | 'ngc' | 'ic';
  constellation: string;
  raDeg: number;
  decDeg: number;
  radiusArcmin: number;
  vmag: number;
}

export interface TelescopicReferenceField {
  id: string;
  nameKo: string;
  nameEn: string;
  constellation: string;
  centerRaDeg: number;
  centerDecDeg: number;
  defaultRadiusDeg: number;
  primaryObjectLabel?: string;
  keywords: string[];
  stars: CatalogStar[];
}

export interface LocalSolveProgress {
  step: 'image2xy' | 'quad_hash' | 'wcs_fit' | 'catalog_match' | 'complete';
  message: string;
  progressPct: number;
  detectedStarsCount?: number;
  matchedQuadsCount?: number;
}

export interface LocalSolveOptions {
  targetHint?: string;       // Optional target name or constellation hint
  fovHintDeg?: number;       // Optional approximate field of view width in degrees
  filename?: string;         // Original filename for metadata hint extraction
  existingJobId?: string | number; // Optional existing Job ID to update in-place when re-analyzing
  calibrationHint?: AstroCalibration; // Known WCS calibration when re-analyzing an already solved photo
  existingAnnotations?: AstroAnnotation[]; // Known annotations when re-analyzing
  existingObjectsInField?: string[]; // Known objects in field when re-analyzing
  /** 촬영 지향 좌표 힌트 (예: NoxChart/DWARF 제어창이 넘겨준 RA/Dec, 도 단위) */
  raHintDeg?: number;
  decHintDeg?: number;
  onProgress?: (progress: LocalSolveProgress) => void;
}

/**
 * 힌트 문자열에서 좌표를 읽는다.
 *  "83.82 -5.39", "RA 83.82 Dec -5.39", "05:35:17 -05:23:28", "5h35m17s -5d23m28s"
 * 소수 형식 두 숫자는 (RA°, Dec°) 로, 콜론/hms 형식의 첫 값은 시(h) 로 해석한다.
 */
export function parseCoordinateHint(text: string): { raDeg: number; decDeg: number } | null {
  if (!text) return null;
  const t = text.replace(/,/g, ' ').replace(/\b(ra|dec|적경|적위)\b\s*[:=]?/gi, ' ').trim();
  const sex = t.match(
    /(\d{1,2}(?:[:h\s]\s*\d{1,2}(?:\.\d+)?)(?:[:m\s]\s*\d{1,2}(?:\.\d+)?)?s?)\s+([+-]?\d{1,2}(?:[:d°\s]\s*\d{1,2}(?:\.\d+)?)(?:[:m′'\s]\s*\d{1,2}(?:\.\d+)?)?)/i
  );
  if (sex && /[:h]/i.test(sex[1])) {
    const ra = parseSexagesimal(sex[1], true);
    const dec = parseSexagesimal(sex[2], false);
    if (ra !== null && dec !== null && dec >= -90 && dec <= 90) return { raDeg: ra, decDeg: dec };
  }
  const six = t.match(/^\s*(\d{1,2})\s+(\d{1,2})\s+(\d{1,2}(?:\.\d+)?)\s+([+-]?)(\d{1,2})\s+(\d{1,2})\s+(\d{1,2}(?:\.\d+)?)\s*$/);
  if (six) {
    const ra = (Number(six[1]) + Number(six[2]) / 60 + Number(six[3]) / 3600) * 15;
    const dec = (six[4] === '-' ? -1 : 1) * (Number(six[5]) + Number(six[6]) / 60 + Number(six[7]) / 3600);
    if (ra < 360 && dec >= -90 && dec <= 90) return { raDeg: ra, decDeg: dec };
  }
  const dec2 = t.match(/^\s*(\d{1,3}(?:\.\d+)?)\s+([+-]?\d{1,2}(?:\.\d+)?)\s*$/);
  if (dec2) {
    const ra = Number(dec2[1]);
    const dec = Number(dec2[2]);
    if (ra >= 0 && ra < 360 && dec >= -90 && dec <= 90) return { raDeg: ra, decDeg: dec };
  }
  return null;
}

/** 좌표 힌트 → 탐색 영역. 가까운 내장 기준 필드가 있으면 그 필드를 함께 쓴다 */
function regionFromCoordinates(
  raDeg: number,
  decDeg: number,
  radiusDeg: number,
  label: string
): NonNullable<ReturnType<typeof resolveSkyRegionFromHint>> {
  let bestField: TelescopicReferenceField | undefined;
  let bestSep = Math.max(0.6, Math.min(1.5, radiusDeg * 0.6));
  for (const tf of getAllDsoSurroundingReferenceFields()) {
    const sep = angularSeparation(raDeg, decDeg, tf.centerRaDeg, tf.centerDecDeg);
    if (sep < bestSep) {
      bestSep = sep;
      bestField = tf;
    }
  }
  const constCode = identifyConstellations([], [], raDeg, decDeg, [])[0]?.code || '';
  if (bestField) {
    return {
      raDeg: bestField.centerRaDeg,
      decDeg: bestField.centerDecDeg,
      radiusDeg: bestField.defaultRadiusDeg,
      matchedLabel: bestField.nameKo,
      constellationCode: bestField.constellation,
      telescopicField: bestField,
    };
  }
  return { raDeg, decDeg, radiusDeg, matchedLabel: label, constellationCode: constCode };
}

// 대표 심우주 천체 목록 (한국어 이름) — public/catalogs/objects/featured_dso.json 에서 ensureSolverCatalogsLoaded() 로 채움
export const LOCAL_DSO_CATALOG: DsoCatalogEntry[] = [];

/**
 * High-Precision Telescopic Reference Index Fields (1° ~ 3° FOV, SIMBAD/Hipparcos/HD/BD/Tycho-2 J2000 coordinates)
 * Acts as local Astrometry.net 4100/5200-series telescopic index tiles for sub-pixel blind & assisted solving
 */
// 대상별 망원 기준 필드 — public/catalogs/index/reference_fields.json 에서 ensureSolverCatalogsLoaded() 로 채움
export const TELESCOPIC_REFERENCE_FIELDS: TelescopicReferenceField[] = [];

// Build unified star catalog combining BRIGHT_STARS, TELESCOPIC_REFERENCE_FIELDS, and constellation figure vertices
function getUnifiedStarCatalog(): CatalogStar[] {
  const stars = [...BRIGHT_STARS];
  let extraIdx = 1;

  for (const field of TELESCOPIC_REFERENCE_FIELDS) {
    for (const s of field.stars) {
      const exists = stars.some((ex) => angularSeparation(ex.raDeg, ex.decDeg, s.raDeg, s.decDeg) < 0.01);
      if (!exists) {
        stars.push(s);
      }
    }
  }

  for (const fig of CONSTELLATION_FIGURES) {
    for (const [ra1, dec1, ra2, dec2] of fig.lines) {
      for (const [ra, dec] of [
        [ra1, dec1],
        [ra2, dec2],
      ]) {
        const exists = stars.some((s) => angularSeparation(s.raDeg, s.decDeg, ra, dec) < 0.25);
        if (!exists) {
          // 별자리 선 꼭짓점은 좌표 정밀도가 낮고 등급 정보가 없으므로, Tycho-2 에서 실제 별(위치·VT 등급)을 찾아 사용
          let tyc: (typeof TYCHO2_WIDE_INDEX_DATA.stars)[number] | undefined;
          let bestSep = 0.2;
          for (const t of TYCHO2_WIDE_INDEX_DATA.stars) {
            if (Math.abs(t.decDeg - dec) > bestSep) continue;
            const sep = angularSeparation(t.raDeg, t.decDeg, ra, dec);
            if (sep < bestSep) {
              bestSep = sep;
              tyc = t;
            }
          }
          if (!tyc) continue; // 실제 별을 확인할 수 없는 꼭짓점은 기준성으로 쓰지 않음 (임의 등급 3.4 부여 금지)
          stars.push({
            id: tyc.id,
            nameKo: tyc.hipId ? `${tyc.tycId} (${tyc.hipId})` : tyc.tycId,
            nameEn: tyc.tycId,
            bayer: `${tyc.tycId} (${fig.code})`,
            constellation: fig.code,
            raDeg: tyc.raDeg,
            decDeg: tyc.decDeg,
            mag: tyc.vtMag,
          });
          extraIdx++;
        }
      }
    }
  }
  return stars;
}

export const UNIFIED_SOLVER_STARS: CatalogStar[] = [];

let solverCatalogsPromise: Promise<boolean> | null = null;
let solverCatalogsReady = false;
export function areSolverCatalogsLoaded(): boolean {
  return solverCatalogsReady;
}

/**
 * 솔버가 쓰는 목록·인덱스를 public/catalogs 에서 내려받아 채운다 (한 번만).
 * 앱 번들에는 이 데이터가 없으므로, 솔빙·검색 전에 반드시 기다려야 한다.
 */
export function ensureSolverCatalogsLoaded(): Promise<boolean> {
  if (solverCatalogsReady) return Promise.resolve(true);
  if (!solverCatalogsPromise) {
    solverCatalogsPromise = (async () => {
      try {
        const [featured, fields, idxOk] = await Promise.all([
          fetchCatalogJson<{ objects: DsoCatalogEntry[] }>('objects/featured_dso.json'),
          fetchCatalogJson<{ fields: TelescopicReferenceField[] }>('index/reference_fields.json'),
          ensureLocalIndexesLoaded(),
        ]);
        if (!idxOk) throw new Error('index');
        LOCAL_DSO_CATALOG.splice(0, LOCAL_DSO_CATALOG.length, ...featured.objects);
        TELESCOPIC_REFERENCE_FIELDS.splice(0, TELESCOPIC_REFERENCE_FIELDS.length, ...fields.fields);
        UNIFIED_SOLVER_STARS.splice(0, UNIFIED_SOLVER_STARS.length, ...getUnifiedStarCatalog());
        // 목록이 바뀌었으므로 파생 캐시 초기화
        cachedDsoSurroundingFields = null;
        cachedEnrichedFieldStarsMap.clear();
        cachedWideFieldStarsMap.clear();
        solverCatalogsReady = true;
        return true;
      } catch {
        solverCatalogsPromise = null;
        return false;
      }
    })();
  }
  return solverCatalogsPromise;
}

/**
 * Cooperative main-thread time-slicing helper.
 * Yields back to the browser event loop whenever `budgetMs` (~8ms) has elapsed,
 * preventing Chrome/Edge from ever displaying the "응답 없는 페이지 (Page Unresponsive)" dialog.
 */
let lastBrowserYieldTimestamp = typeof performance !== 'undefined' ? performance.now() : Date.now();
/** 양보하느라 기다린 시간의 합 (ms) — 계산 시간 예산에서 뺀다 */
let totalYieldWaitMs = 0;

// 다른 탭을 보고 있으면(숨은 탭) 브라우저가 setTimeout 을 1초~1분에 한 번으로 늦춘다.
// MessageChannel 은 이 타이머 제한을 받지 않아, 숨은 탭에서도 계산이 이어진다.
let yieldChannel: MessageChannel | null = null;
const yieldQueue: (() => void)[] = [];
function yieldOnce(): Promise<void> {
  // (Node 에서는 열린 포트가 프로세스를 붙잡으므로 브라우저에서만)
  if (typeof MessageChannel !== 'undefined' && typeof document !== 'undefined') {
    if (!yieldChannel) {
      yieldChannel = new MessageChannel();
      yieldChannel.port1.onmessage = () => yieldQueue.shift()?.();
    }
    return new Promise<void>((resolve) => {
      yieldQueue.push(resolve);
      yieldChannel!.port2.postMessage(0);
    });
  }
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export async function yieldToBrowserIfNeeded(budgetMs: number = 8): Promise<void> {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (now - lastBrowserYieldTimestamp >= budgetMs) {
    await yieldOnce();
    const after = typeof performance !== 'undefined' ? performance.now() : Date.now();
    totalYieldWaitMs += after - now;
    lastBrowserYieldTimestamp = after;
  }
}

/** 기다린 시간을 뺀 '실제 계산 시간' 시계 (ms). 시간 예산은 이것으로 잰다 */
export function computeClockMs(): number {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return now - totalYieldWaitMs;
}

/**
 * 7-Stage Nebula-Resistant Point-Source Star Extractor
 * Pipeline:
 * [1. Grayscale & 3x3 Median Hot-Pixel Removal]
 *      ↓
 * [2. Morphological White Top-Hat Transform: TopHat(I) = I - (I ∘ K) (Nebula Suppression)]
 *      ↓
 * [3. 2D Mesh Background Subtraction (dmedsmooth / Bkg2D) & DoG Band-Pass (σ1=1.0, σ2=2.0)]
 *      ↓
 * [4. Adaptive Local N-σ_local Threshold & Connected Components / 2nd-Order Moments (Mxx, Myy, Mxy)]
 *      ↓
 * [5. FWHM & Roundness/Ellipticity (a/b) Cutoff Filtering (Reject Nebula Blobs & Filaments)]
 *      ↓
 * [6. Brightness-Sorted Top-K Selection & Uniform Quad Pattern Hashing]
 */
export function extractStarsWithNebulaPipelineFromRgbaBuffer(
  imgData: Uint8ClampedArray | Uint8Array | Buffer,
  procW: number,
  procH: number,
  scaleFactor: number = 1.0
): {
  stars: DetectedStarXY[];
  telemetry: NebulaPipelineTelemetry;
} {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const nPixels = procW * procH;
  const lum = new Float32Array(nPixels);
  const chromaDiff = new Float32Array(nPixels);
  const minRgb = new Float32Array(nPixels);

  // =========================================================================
  // STAGE 1: Grayscale Conversion & Isolated Hot-Pixel / Cosmic-Ray Removal
  // =========================================================================
  for (let i = 0, p = 0; i < imgData.length && p < nPixels; i += 4, p++) {
    const r = imgData[i];
    const g = imgData[i + 1];
    const b = imgData[i + 2];
    lum[p] = 0.299 * r + 0.587 * g + 0.114 * b;
    const minC = Math.min(r, g, b);
    chromaDiff[p] = Math.max(r, g, b) - minC;
    minRgb[p] = minC;
  }

  let hotPixelsRemoved = 0;
  for (let y = 1; y < procH - 1; y++) {
    const row = y * procW;
    for (let x = 1; x < procW - 1; x++) {
      const idx = row + x;
      const c = lum[idx];
      if (c < 45) continue;
      const n0 = lum[idx - procW - 1];
      const n1 = lum[idx - procW];
      const n2 = lum[idx - procW + 1];
      const n3 = lum[idx - 1];
      const n4 = lum[idx + 1];
      const n5 = lum[idx + procW - 1];
      const n6 = lum[idx + procW];
      const n7 = lum[idx + procW + 1];
      const maxN = Math.max(n0, n1, n2, n3, n4, n5, n6, n7);
      // Single-pixel spike without PSF wings: replace with neighbor average
      if (c - maxN > 45) {
        lum[idx] = (n0 + n1 + n2 + n3 + n4 + n5 + n6 + n7) * 0.125;
        hotPixelsRemoved++;
      }
    }
  }

  // =========================================================================
  // STAGE 2: Dual-Scale Morphological White Top-Hat Filter: TopHat(I) = I - (I ∘ K)
  // - Fine Opening (R=6px): Erases normal point stars, captures narrow nebula ridges/filaments
  // - Wide Opening (R=20px): Erases giant bloated/saturated bright stars while capturing broad nebula
  // =========================================================================
  const topHatKernelRadiusPx = 6;
  const dsStep = 2;
  const dsW = Math.max(8, Math.ceil(procW / dsStep));
  const dsH = Math.max(8, Math.ceil(procH / dsStep));
  const dsImg = new Float32Array(dsW * dsH);

  // Use 2x2 block minimum when downsampling so single bright star pixels don't inflate the opening
  for (let dy = 0; dy < dsH; dy++) {
    const sy0 = Math.min(procH - 1, dy * dsStep);
    const sy1 = Math.min(procH - 1, sy0 + 1);
    for (let dx = 0; dx < dsW; dx++) {
      const sx0 = Math.min(procW - 1, dx * dsStep);
      const sx1 = Math.min(procW - 1, sx0 + 1);
      dsImg[dy * dsW + dx] = Math.min(
        lum[sy0 * procW + sx0],
        lum[sy0 * procW + sx1],
        lum[sy1 * procW + sx0],
        lum[sy1 * procW + sx1]
      );
    }
  }

  // Helper for separable morphological Opening (Erosion -> Dilation -> 3x3 smoothing) on dsImg
  const computeMorphOpening = (kRad: number): Float32Array => {
    const tmpErode = new Float32Array(dsW * dsH);
    const eroded = new Float32Array(dsW * dsH);
    for (let y = 0; y < dsH; y++) {
      const row = y * dsW;
      for (let x = 0; x < dsW; x++) {
        let mv = 255;
        const x0 = Math.max(0, x - kRad);
        const x1 = Math.min(dsW - 1, x + kRad);
        for (let nx = x0; nx <= x1; nx++) {
          const v = dsImg[row + nx];
          if (v < mv) mv = v;
        }
        tmpErode[row + x] = mv;
      }
    }
    for (let y = 0; y < dsH; y++) {
      const y0 = Math.max(0, y - kRad);
      const y1 = Math.min(dsH - 1, y + kRad);
      for (let x = 0; x < dsW; x++) {
        let mv = 255;
        for (let ny = y0; ny <= y1; ny++) {
          const v = tmpErode[ny * dsW + x];
          if (v < mv) mv = v;
        }
        eroded[y * dsW + x] = mv;
      }
    }

    const tmpDilate = new Float32Array(dsW * dsH);
    const opened = new Float32Array(dsW * dsH);
    for (let y = 0; y < dsH; y++) {
      const row = y * dsW;
      for (let x = 0; x < dsW; x++) {
        let mv = 0;
        const x0 = Math.max(0, x - kRad);
        const x1 = Math.min(dsW - 1, x + kRad);
        for (let nx = x0; nx <= x1; nx++) {
          const v = eroded[row + nx];
          if (v > mv) mv = v;
        }
        tmpDilate[row + x] = mv;
      }
    }
    for (let y = 0; y < dsH; y++) {
      const y0 = Math.max(0, y - kRad);
      const y1 = Math.min(dsH - 1, y + kRad);
      for (let x = 0; x < dsW; x++) {
        let mv = 0;
        for (let ny = y0; ny <= y1; ny++) {
          const v = tmpDilate[ny * dsW + x];
          if (v > mv) mv = v;
        }
        opened[y * dsW + x] = mv;
      }
    }

    // 3x3 box smoothing on opened map to prevent flat morphological step edges
    const smoothOpened = new Float32Array(dsW * dsH);
    for (let y = 0; y < dsH; y++) {
      const y0 = Math.max(0, y - 1);
      const y1 = Math.min(dsH - 1, y + 1);
      for (let x = 0; x < dsW; x++) {
        const x0 = Math.max(0, x - 1);
        const x1 = Math.min(dsW - 1, x + 1);
        let s = 0;
        let cnt = 0;
        for (let ny = y0; ny <= y1; ny++) {
          for (let nx = x0; nx <= x1; nx++) {
            s += opened[ny * dsW + nx];
            cnt++;
          }
        }
        smoothOpened[y * dsW + x] = s / cnt;
      }
    }
    return smoothOpened;
  };

  const openNebula = computeMorphOpening(6); // 6 * 2px = 12px radius (erases even giant saturated stars, isolates diffuse nebula)

  let nebulaSum = 0;
  for (let i = 0; i < openNebula.length; i++) {
    nebulaSum += openNebula[i];
  }

  // =========================================================================
  // STAGE 3: 2D Median/Mode Mesh Background Subtraction (dmedsmooth) & Local Noise σ_local
  // =========================================================================
  const gridN = 24;
  const cellW = Math.ceil(procW / gridN);
  const cellH = Math.ceil(procH / gridN);
  const skyMean = new Float32Array(gridN * gridN);
  const skySigma = new Float32Array(gridN * gridN);

  for (let gy = 0; gy < gridN; gy++) {
    for (let gx = 0; gx < gridN; gx++) {
      const x0 = gx * cellW;
      const y0 = gy * cellH;
      const x1 = Math.min(procW, x0 + cellW);
      const y1 = Math.min(procH, y0 + cellH);

      let sum = 0;
      let sumSq = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const v = lum[y * procW + x];
          sum += v;
          sumSq += v * v;
          count++;
        }
      }
      const rawMean = count > 0 ? sum / count : 20;
      const rawSig = count > 0 ? Math.sqrt(Math.max(1, sumSq / count - rawMean * rawMean)) : 3;

      let clipSum = 0;
      let clipSumSq = 0;
      let clipCount = 0;
      const clipThresh = rawMean + 1.8 * rawSig;
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const v = lum[y * procW + x];
          if (v <= clipThresh) {
            clipSum += v;
            clipSumSq += v * v;
            clipCount++;
          }
        }
      }

      const finalMean = clipCount > 0 ? clipSum / clipCount : rawMean;
      const finalSig =
        clipCount > 0
          ? Math.sqrt(Math.max(1, clipSumSq / clipCount - finalMean * finalMean))
          : rawSig;
      skyMean[gy * gridN + gx] = finalMean;
      skySigma[gy * gridN + gx] = finalSig;
    }
  }

  const sortedMeans = Array.from(skyMean).sort((a, b) => a - b);
  const sortedSigmas = Array.from(skySigma).sort((a, b) => a - b);
  const globalMedianBg = sortedMeans[Math.floor(sortedMeans.length * 0.45)] || 25;
  const globalMedianSigma = sortedSigmas[Math.floor(sortedSigmas.length * 0.5)] || 4;
  const meanNebulaSuppressed = Math.max(
    0,
    nebulaSum / Math.max(1, dsW * dsH) - globalMedianBg * 0.85
  );

  // Bilinearly interpolate 2D mesh background B(x,y) & White Top-Hat opening (I ∘ K)
  const bgSub = new Float32Array(nPixels);
  const nebulaExcessMap = new Float32Array(nPixels);

  for (let y = 0; y < procH; y++) {
    const gfY = Math.max(0, Math.min(gridN - 1, (y + 0.5) / cellH - 0.5));
    const gy0 = Math.floor(gfY);
    const gy1 = Math.min(gridN - 1, gy0 + 1);
    const wy = gfY - gy0;

    const dfY = Math.max(0, Math.min(dsH - 1, (y + 0.5) / dsStep - 0.5));
    const dy0 = Math.floor(dfY);
    const dy1 = Math.min(dsH - 1, dy0 + 1);
    const dwy = dfY - dy0;

    for (let x = 0; x < procW; x++) {
      const gfX = Math.max(0, Math.min(gridN - 1, (x + 0.5) / cellW - 0.5));
      const gx0 = Math.floor(gfX);
      const gx1 = Math.min(gridN - 1, gx0 + 1);
      const wx = gfX - gx0;

      const m00 = skyMean[gy0 * gridN + gx0];
      const m10 = skyMean[gy0 * gridN + gx1];
      const m01 = skyMean[gy1 * gridN + gx0];
      const m11 = skyMean[gy1 * gridN + gx1];
      const interpBg =
        (1 - wy) * ((1 - wx) * m00 + wx * m10) + wy * ((1 - wx) * m01 + wx * m11);

      const dfX = Math.max(0, Math.min(dsW - 1, (x + 0.5) / dsStep - 0.5));
      const dx0 = Math.floor(dfX);
      const dx1 = Math.min(dsW - 1, dx0 + 1);
      const dwx = dfX - dx0;

      const n00 = openNebula[dy0 * dsW + dx0];
      const n10 = openNebula[dy0 * dsW + dx1];
      const n01 = openNebula[dy1 * dsW + dx0];
      const n11 = openNebula[dy1 * dsW + dx1];
      const openNeb =
        (1 - dwy) * ((1 - dwx) * n00 + dwx * n10) + dwy * ((1 - dwx) * n01 + dwx * n11);

      const pIdx = y * procW + x;
      const effectiveBg = Math.max(interpBg * 0.9, openNeb * 0.82);
      nebulaExcessMap[pIdx] = Math.max(0, Math.max(interpBg, openNeb) - globalMedianBg);
      bgSub[pIdx] = Math.max(0, lum[pIdx] - effectiveBg);
    }
  }

  // Separable 5x5 Gaussian PSF matched filter (σ1 ≈ 1.0, astrometry.net dsmooth.c)
  const tmpSmooth = new Float32Array(nPixels);
  const smoothed = new Float32Array(nPixels);
  for (let y = 0; y < procH; y++) {
    const row = y * procW;
    for (let x = 2; x < procW - 2; x++) {
      tmpSmooth[row + x] =
        (bgSub[row + x - 2] +
          4 * bgSub[row + x - 1] +
          6 * bgSub[row + x] +
          4 * bgSub[row + x + 1] +
          bgSub[row + x + 2]) /
        16;
    }
  }
  for (let y = 2; y < procH - 2; y++) {
    const row = y * procW;
    for (let x = 2; x < procW - 2; x++) {
      smoothed[row + x] =
        (tmpSmooth[(y - 2) * procW + x] +
          4 * tmpSmooth[(y - 1) * procW + x] +
          6 * tmpSmooth[row + x] +
          4 * tmpSmooth[(y + 1) * procW + x] +
          tmpSmooth[(y + 2) * procW + x]) /
        16;
    }
  }

  // =========================================================================
  // STAGE 4 & 5: Adaptive N-σ_local Peak Detection + Iterative Peak Recentering
  //              + Centered Ring Prominence + 2nd Moments (FWHM & a/b) Cutoffs
  // =========================================================================
  const rawCandidates: (DetectedStarXY & { satPixels: number })[] = [];
  let rawConnectedComponents = 0;
  let rejectedFwhmBlobs = 0;
  let rejectedElongatedFilaments = 0;

  // Ring offsets for r ≈ 4px (12 pts), r ≈ 6.5px (16 pts), and r ≈ 11px (16 pts for giant saturated stars)
  const ring4Offsets: [number, number][] = [
    [-4, 0], [4, 0], [0, -4], [0, 4],
    [-3, -3], [3, -3], [-3, 3], [3, 3],
    [-4, -2], [4, -2], [-2, 4], [2, 4],
  ];
  const ring6Offsets: [number, number][] = [
    [-6, 0], [6, 0], [0, -6], [0, 6],
    [-5, -4], [5, -4], [-5, 4], [5, 4],
    [-4, -5], [4, -5], [-4, 5], [4, 5],
    [-7, -2], [7, -2], [-2, 7], [2, 7],
  ];
  const ring11Offsets: [number, number][] = [
    [-11, 0], [11, 0], [0, -11], [0, 11],
    [-8, -8], [8, -8], [-8, 8], [8, 8],
    [-10, -4], [10, -4], [-10, 4], [10, 4],
    [-4, -10], [4, -10], [-4, 10], [4, 10],
  ];

  // Dedup visited recentered integer centers so saturated plateaus don't spawn duplicates
  const visitedCenters = new Uint8Array(nPixels);
  const margin = 12;

  for (let y = margin; y < procH - margin; y++) {
    const gy = Math.min(gridN - 1, Math.floor(y / cellH));
    for (let x = margin; x < procW - margin; x++) {
      const gx = Math.min(gridN - 1, Math.floor(x / cellW));
      const baseSig = skySigma[gy * gridN + gx];
      const pIdx = y * procW + x;
      const localNeb = nebulaExcessMap[pIdx];
      const localSig = baseSig + localNeb * 0.1;
      // Noisy (vignetted / gradient) cells are an edge-of-frame problem: a bright star in the
      // middle of the frame also raises its cell's σ, and must not be mistaken for one.
      const nearFrameEdge = gx <= 1 || gy <= 1 || gx >= gridN - 2 || gy >= gridN - 2;
      const isNoisyBorderCell = baseSig > globalMedianSigma * 1.62 && nearFrameEdge;
      const minSmoothThresh = isNoisyBorderCell
        ? localSig * 4.8
        : Math.max(localSig * 2.55, 4.4);

      const initVal = smoothed[pIdx];
      if (initVal < minSmoothThresh) continue;

      // 5x5 local maximum on PSF-smoothed map (allow plateau ties on saturated cores)
      let isMax = true;
      for (let dy = -2; dy <= 2 && isMax; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nVal = smoothed[(y + dy) * procW + (x + dx)];
          if (nVal > initVal) {
            isMax = false;
            break;
          }
        }
      }
      if (!isMax) continue;

      rawConnectedComponents++;

      // Iterative Center-of-Mass Recentering (walks off saturated plateau edges or halo shoulders onto true star center)
      let curX = x;
      let curY = y;
      for (let iter = 0; iter < 4; iter++) {
        const ix = Math.round(curX);
        const iy = Math.round(curY);
        if (ix < margin || ix >= procW - margin || iy < margin || iy >= procH - margin) break;
        let sw = 0;
        let sx = 0;
        let sy = 0;
        const centerV = smoothed[iy * procW + ix];
        const floorV = centerV * 0.15;
        for (let dy = -6; dy <= 6; dy++) {
          for (let dx = -6; dx <= 6; dx++) {
            if (dx * dx + dy * dy > 36) continue;
            const v = Math.max(0, smoothed[(iy + dy) * procW + (ix + dx)] - floorV);
            sw += v;
            sx += (ix + dx) * v;
            sy += (iy + dy) * v;
          }
        }
        if (sw > 0) {
          curX = sx / sw;
          curY = sy / sw;
        }
      }

      const cxInt = Math.round(curX);
      const cyInt = Math.round(curY);
      if (cxInt < margin || cxInt >= procW - margin || cyInt < margin || cyInt >= procH - margin) {
        continue;
      }
      const cIdx = cyInt * procW + cxInt;
      if (visitedCenters[cIdx]) continue;
      visitedCenters[cIdx] = 1;

      const cVal = Math.max(initVal, smoothed[cIdx]);
      const centerLum = Math.max(lum[pIdx], lum[cIdx]);
      // Bright star: saturated core, OR far above the noise. Gently stretched photos (JPEG
      // from a camera or phone) have bright stars peaking well below 220 that are still the
      // most important stars for matching; their wider PSF must not be judged as a blob.
      const isBrightCore = centerLum >= 220 || cVal >= Math.max(40, globalMedianSigma * 18);

      // Reject halo-shoulder candidates if a strictly brighter pixel exists within r <= 5px of recentered peak
      if (!isBrightCore) {
        let onBrighterShoulder = false;
        for (let dy = -5; dy <= 5 && !onBrighterShoulder; dy++) {
          for (let dx = -5; dx <= 5; dx++) {
            if (dx * dx + dy * dy > 25) continue;
            if (smoothed[(cyInt + dy) * procW + (cxInt + dx)] > cVal * 1.03) {
              onBrighterShoulder = true;
              break;
            }
          }
        }
        if (onBrighterShoulder) {
          rejectedFwhmBlobs++;
          continue;
        }
      }

      // Sample concentric rings at r=4px and r=6.5px around recentered (cxInt, cyInt)
      const r4Vals: number[] = [];
      for (let k = 0; k < ring4Offsets.length; k++) {
        const [ox, oy] = ring4Offsets[k];
        r4Vals.push(smoothed[(cyInt + oy) * procW + (cxInt + ox)]);
      }
      r4Vals.sort((a, b) => a - b);
      const r4Med = r4Vals[6];

      const r6Vals: number[] = [];
      const r6MinRgbVals: number[] = [];
      for (let k = 0; k < ring6Offsets.length; k++) {
        const [ox, oy] = ring6Offsets[k];
        const nIdx = (cyInt + oy) * procW + (cxInt + ox);
        r6Vals.push(smoothed[nIdx]);
        r6MinRgbVals.push(minRgb[nIdx]);
      }
      r6Vals.sort((a, b) => a - b);
      r6MinRgbVals.sort((a, b) => a - b);
      const r6Med = r6Vals[8];
      const r6Q75 = r6Vals[12];
      const r6Max = r6Vals[15];

      // Sample r=11px outer ring for bright/saturated stars whose cores fill r <= 6px
      const r11Vals: number[] = [];
      for (let k = 0; k < ring11Offsets.length; k++) {
        const [ox, oy] = ring11Offsets[k];
        r11Vals.push(smoothed[(cyInt + oy) * procW + (cxInt + ox)]);
      }
      r11Vals.sort((a, b) => a - b);
      const r11Med = r11Vals[8];

      // 1. Halo-Skirt & Diffuse Nebula Patch Rejection around recentered peak:
      if (!isBrightCore) {
        // Reject if outer ring has a brighter point than center (sitting on wing of brighter star)
        if (r6Max > cVal * 1.04) {
          rejectedFwhmBlobs++;
          continue;
        }
        // Unsaturated point sources must drop off significantly by r=4px and r=6.5px
        if (r6Med > cVal * 0.44 || r6Q75 > cVal * 0.55 || r4Med > cVal * 0.70) {
          rejectedFwhmBlobs++;
          continue;
        }
      } else {
        // Bright/saturated stars may fill r=6px, so verify drop-off by r=11px median
        if (r11Med > cVal * 0.72) {
          rejectedFwhmBlobs++;
          continue;
        }
        // Unsaturated bright stars still fall to half by r≈6px (even a 8 px FWHM PSF is at ~0.2
        // there); galaxy cores and nebula knots do not.
        if (centerLum < 220 && (r6Med > cVal * 0.5 || r4Med > cVal * 0.82)) {
          rejectedFwhmBlobs++;
          continue;
        }
      }

      const outerBgFloor = isBrightCore ? Math.min(r6Med, r11Med) : r6Med;
      const netPeak = cVal - outerBgFloor;
      if (netPeak < Math.max(localSig * 2.25, 4.0) && !isBrightCore) {
        rejectedFwhmBlobs++;
        continue;
      }

      // 2. Broadband Stellar Continuum vs Colored Nebula Texture Check:
      // Inside diffuse nebulosity, reject faint single-channel wisps that lack a broadband min(R,G,B) peak
      if (localNeb > 16 && centerLum < 215) {
        const peakMinRgb = Math.max(
          minRgb[cIdx],
          minRgb[cIdx - 1],
          minRgb[cIdx + 1],
          minRgb[cIdx - procW],
          minRgb[cIdx + procW]
        );
        const bgMinRgb = r6MinRgbVals[8];
        const minRgbGain = peakMinRgb - bgMinRgb;
        if (minRgbGain < Math.max(4.0, localNeb * 0.14)) {
          rejectedFwhmBlobs++;
          continue;
        }
      }

      // 3. Aperture Photometry & Half-Maximum Area Count over r <= 7px around (cxInt, cyInt)
      // Note: bgSub is already background- and nebula-subtracted; do NOT subtract r6Med from giant stars whose core fills r=6px!
      let brightPixels = 0;
      let sumChroma = 0;
      let sumFlux = 0;
      let sumR2 = 0;
      let satPixels = 0;
      let nHalfMax = 0;
      const localFloor = isBrightCore ? 0 : Math.max(0, Math.min(localSig * 0.8, r6Med * 0.4));
      const rawPeakAboveFloor = Math.max(
        1,
        Math.max(
          bgSub[cIdx],
          bgSub[cIdx - 1],
          bgSub[cIdx + 1],
          bgSub[cIdx - procW],
          bgSub[cIdx + procW]
        ) - localFloor
      );

      for (let dy = -7; dy <= 7; dy++) {
        for (let dx = -7; dx <= 7; dx++) {
          const r2 = dx * dx + dy * dy;
          if (r2 > 50) continue;
          const idx = (cyInt + dy) * procW + (cxInt + dx);
          const val = Math.max(0, bgSub[idx] - localFloor);
          if (r2 <= 36 && val >= rawPeakAboveFloor * 0.5) {
            nHalfMax++;
          }
          if (r2 <= 9 && val > localSig * 1.8) {
            brightPixels++;
            sumChroma += chromaDiff[idx];
          }
          if (val > localSig * 1.15) {
            const satBoost = lum[idx] >= 245 ? 2.6 : lum[idx] >= 220 ? 1.5 : 1.0;
            const weightedVal = val * satBoost;
            sumFlux += weightedVal;
            if (r2 <= 25) {
              sumR2 += r2 * val;
            }
            if (lum[idx] >= 235) satPixels++;
          }
        }
      }

      if (brightPixels < (isNoisyBorderCell && !isBrightCore ? 5 : 2)) {
        rejectedFwhmBlobs++;
        continue;
      }

      if (satPixels === 0 && !isBrightCore && nHalfMax > 22) {
        rejectedFwhmBlobs++;
        continue;
      }

      const avgChroma = sumChroma / Math.max(1, brightPixels);
      if (isNoisyBorderCell && (avgChroma > 68 || (satPixels < 2 && !isBrightCore))) {
        rejectedElongatedFilaments++;
        continue;
      }
      if (avgChroma > 115 && satPixels === 0) {
        rejectedElongatedFilaments++;
        continue;
      }

      // 4. 1st-Order Sub-pixel Centroid & Unbiased 2nd-Order Central Moments (Mxx, Myy, Mxy) over r <= 6px
      let cenW = 0;
      let cenX = 0;
      let cenY = 0;
      const centroidRadius = satPixels >= 4 ? 6 : 4;
      const centroidR2 = centroidRadius * centroidRadius;
      for (let dy = -centroidRadius; dy <= centroidRadius; dy++) {
        for (let dx = -centroidRadius; dx <= centroidRadius; dx++) {
          if (dx * dx + dy * dy > centroidR2) continue;
          const wVal = Math.max(0, smoothed[(cyInt + dy) * procW + (cxInt + dx)] - localFloor);
          cenW += wVal;
          cenX += (cxInt + dx) * wVal;
          cenY += (cyInt + dy) * wVal;
        }
      }

      const meanX = cenW > 0 ? cenX / cenW : curX;
      const meanY = cenW > 0 ? cenY / cenW : curY;

      let mxx = 0;
      let myy = 0;
      let mxy = 0;
      let momW = 0;
      const momThresh = Math.max(localSig * 0.85, netPeak * 0.18);
      for (let dy = -6; dy <= 6; dy++) {
        for (let dx = -6; dx <= 6; dx++) {
          if (dx * dx + dy * dy > 36) continue;
          const wVal = Math.max(0, smoothed[(cyInt + dy) * procW + (cxInt + dx)] - localFloor);
          if (wVal <= momThresh) continue;
          const rx = cxInt + dx - meanX;
          const ry = cyInt + dy - meanY;
          mxx += wVal * rx * rx;
          myy += wVal * ry * ry;
          mxy += wVal * rx * ry;
          momW += wVal;
        }
      }

      if (momW > 0) {
        mxx /= momW;
        myy /= momW;
        mxy /= momW;
      } else {
        mxx = 1.1;
        myy = 1.1;
        mxy = 0;
      }

      // Eigenvalues of 2nd-order moment tensor for Ellipticity / Axis Ratio (a/b) & FWHM
      const trace = mxx + myy;
      const diff = (mxx - myy) * 0.5;
      const disc = Math.sqrt(Math.max(0, diff * diff + mxy * mxy));
      const lambda1 = Math.max(0.15, trace * 0.5 + disc);
      const lambda2 = Math.max(0.12, trace * 0.5 - disc);
      const semiMajorA = Math.sqrt(lambda1);
      const semiMinorB = Math.sqrt(lambda2);
      const axisRatio = Number((semiMajorA / Math.max(0.1, semiMinorB)).toFixed(2));
      const ellipticity = Number((1 - semiMinorB / Math.max(0.1, semiMajorA)).toFixed(2));
      const fwhmPx = Number(
        Math.max(0.8, Math.min(9.8, 2.3548 * Math.sqrt(Math.max(0.25, trace * 0.5)) - 0.85)).toFixed(2)
      );

      // Stage 5 Cutoff 1: Reject diffuse nebula blobs or sub-pixel noise spikes via FWHM
      if ((fwhmPx > 5.65 && satPixels === 0 && !isBrightCore) || fwhmPx < 0.90) {
        rejectedFwhmBlobs++;
        continue;
      }

      // Stage 5 Cutoff 2: Reject elongated nebula filaments / streaks via Axis Ratio (a/b)
      if (axisRatio > (satPixels >= 3 ? 1.80 : 1.48)) {
        rejectedElongatedFilaments++;
        continue;
      }

      const cx = meanX / scaleFactor;
      const cy = meanY / scaleFactor;
      const baseHfr = Math.max(1.2, Math.min(8.5, Math.sqrt(sumR2 / Math.max(1, sumFlux))));
      const effectiveRadius = Math.max(
        1.5,
        (baseHfr + Math.min(3.5, Math.sqrt(satPixels) * 0.35)) / scaleFactor
      );
      const peakVal = Math.max(bgSub[pIdx], bgSub[cIdx]);
      const snr = Number((netPeak / Math.max(0.5, localSig)).toFixed(1));

      rawCandidates.push({
        x: cx,
        y: cy,
        flux: sumFlux,
        peak: peakVal,
        radius: effectiveRadius,
        instMag: -2.5 * Math.log10(Math.max(1, sumFlux)),
        fwhm: fwhmPx,
        ellipticity,
        axisRatio,
        snr,
        satPixels,
      });
    }
  }

  // =========================================================================
  // STAGE 6: Brightness-Sorted Top-K Selection & Bright-Star Halo Wing De-blending
  // =========================================================================
  rawCandidates.sort((a, b) => b.flux - a.flux);
  const filteredStars: DetectedStarXY[] = [];

  for (const cand of rawCandidates) {
    const tooClose = filteredStars.some((s) => {
      const dist = Math.hypot(s.x - cand.x, s.y - cand.y);
      const minSep = Math.max(6.0 / scaleFactor, (s.radius + cand.radius) * 1.45);
      if (dist < minSep) return true;
      // Suppress faint halo-ring artifacts around very bright/saturated stars
      if (s.peak > 120 && cand.peak < s.peak * 0.32) {
        const haloExclusion = Math.max(13.0 / scaleFactor, s.radius * 3.2);
        if (dist < haloExclusion) return true;
      }
      return false;
    });
    if (!tooClose) {
      filteredStars.push({
        x: cand.x,
        y: cand.y,
        flux: cand.flux,
        peak: cand.peak,
        radius: cand.radius,
        instMag: cand.instMag,
        fwhm: cand.fwhm,
        ellipticity: cand.ellipticity,
        axisRatio: cand.axisRatio,
        snr: cand.snr,
      });
      if (filteredStars.length >= 350) break;
    }
  }

  if (filteredStars.length > 0) {
    const minInst = filteredStars[0].instMag;
    const maxInst = filteredStars[filteredStars.length - 1].instMag;
    const span = Math.max(0.1, maxInst - minInst);
    filteredStars.forEach((s) => {
      s.instMag = Number((1.5 + ((s.instMag - minInst) / span) * 7.0).toFixed(2));
    });
  }

  const meanStarFwhmPx =
    filteredStars.length > 0
      ? Number(
          (
            filteredStars.reduce((acc, s) => acc + (s.fwhm || 2.8), 0) / filteredStars.length
          ).toFixed(2)
        )
      : 2.8;
  const meanStarAxisRatio =
    filteredStars.length > 0
      ? Number(
          (
            filteredStars.reduce((acc, s) => acc + (s.axisRatio || 1.08), 0) / filteredStars.length
          ).toFixed(2)
        )
      : 1.08;

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const telemetry: NebulaPipelineTelemetry = {
    hotPixelsRemoved,
    topHatKernelRadiusPx,
    meanNebulaSuppressed: Number(meanNebulaSuppressed.toFixed(2)),
    meshGridSize: `${gridN}×${gridN} Blocks (${cellW}×${cellH}px)`,
    medianSkyBg: Number(globalMedianBg.toFixed(2)),
    medianLocalSigma: Number(globalMedianSigma.toFixed(2)),
    dogSigma1: 1.0,
    dogSigma2: 2.0,
    rawConnectedComponents,
    rejectedFwhmBlobs,
    rejectedElongatedFilaments,
    verifiedPointStars: filteredStars.length,
    quadBuildingTopK: Math.min(80, filteredStars.length),
    meanStarFwhmPx,
    meanStarAxisRatio,
    executionTimeMs: Math.max(1, Math.round(t1 - t0)),
  };

  return {
    stars: filteredStars,
    telemetry,
  };
}

/**
 * Pure RGBA Pixel Array simplexy Star Extractor (dstndstn/astrometry.net util/simplexy.c + dsmooth.c + dpeaks.c)
 * Can run both in the browser via Canvas ImageData and in Node.js for automated testing.
 */
export function extractStarsFromRgbaBuffer(
  imgData: Uint8ClampedArray | Uint8Array | Buffer,
  procW: number,
  procH: number,
  scaleFactor: number = 1.0
): DetectedStarXY[] {
  return extractStarsWithNebulaPipelineFromRgbaBuffer(imgData, procW, procH, scaleFactor).stars;
}

/**
 * Step 1: image2xy — Sub-pixel Star Source Extraction from Image Element or URL
 * Uses cooperative time-slicing yields so large images never block the browser UI thread.
 */
export async function extractStarsImage2XY(
  imageSource: string | File,
  options?: { keepOriginalCoords?: boolean }
): Promise<{
  stars: DetectedStarXY[];
  width: number;
  height: number;
  /** 원본 사진 크기 (축소 전) */
  originalWidth: number;
  originalHeight: number;
  dataUrl: string;
  pipelineTelemetry?: NebulaPipelineTelemetry;
  /** FITS 입력일 때 헤더에서 읽은 지향 좌표/대상/픽셀스케일 */
  fitsHint?: FitsPointingHint;
  /** 측광·HFD 측정용 휘도 평면 (FITS 는 스트레치 전 선형 값) */
  measurePlane: MeasurementPlane;
  /** 뷰어에서 스트레치를 바꿔 다시 그릴 수 있는지 (선형 흑백 평면이 화면 사진과 같은 모양일 때) */
  displayStretchable?: boolean;
  /** FITS·TIFF 를 열었을 때의 한 줄 설명 */
  sourceSummary?: string;
}> {
  // FITS·TIFF 파일은 브라우저 Image 로 열 수 없거나(16·32비트) 정밀도가 깎이므로 직접 해석한다
  if (imageSource instanceof File && (await isAstroRawFile(imageSource))) {
    const opened = await decodeAstroFile(imageSource);
    if (opened) {
      const decoded = opened.decoded;
      await yieldToBrowserIfNeeded(0);
      const full = document.createElement('canvas');
      full.width = decoded.width;
      full.height = decoded.height;
      const fctx = full.getContext('2d');
      if (!fctx) throw new Error('Canvas 2D context unavailable');
      fctx.putImageData(new ImageData(decoded.rgba, decoded.width, decoded.height), 0, 0);
      const scale = Math.min(1, 1280 / Math.max(decoded.width, decoded.height));
      const procW = Math.max(64, Math.round(decoded.width * scale));
      const procH = Math.max(64, Math.round(decoded.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = procW;
      canvas.height = procH;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable');
      ctx.drawImage(full, 0, 0, procW, procH);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      const imgData = ctx.getImageData(0, 0, procW, procH).data;
      const { stars, telemetry } = extractStarsWithNebulaPipelineFromRgbaBuffer(imgData, procW, procH, 1.0);
      const linearProc = downsampleAreaAverage(decoded.linear, decoded.width, decoded.height, procW, procH);
      const pm = decoded.photometry;
      return {
        stars,
        width: procW,
        height: procH,
        originalWidth: decoded.width * decoded.binFactor,
        originalHeight: decoded.height * decoded.binFactor,
        dataUrl,
        pipelineTelemetry: telemetry,
        fitsHint: opened.kind === 'fits' ? decoded.hint : undefined,
        displayStretchable: opened.isLinear && (opened.kind === 'fits' || (decoded as { channels?: number }).channels === 1),
        sourceSummary: opened.summary,
        measurePlane: {
          data: linearProc,
          w: procW,
          h: procH,
          scale: 1,
          linear: opened.isLinear,
          saturationLevel: pm.saturationLevel,
          // 면적 평균으로 줄였으므로 화소당 전자 수는 (원본 화소 수/평면 화소 수)배 → 유효 이득도 그만큼 커진다
          gainEPerAdu: (pm.gainEPerAdu ?? 1) * ((decoded.width * decoded.height) / (procW * procH)),
          pedestal: pm.pedestal,
          exposureSec: pm.exposureSec,
          dateObs: pm.dateObs,
          siteLatDeg: pm.siteLatDeg,
          siteLonDeg: pm.siteLonDeg,
          stackCount: pm.stackCount,
        },
      };
    }
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    let objectUrlToRevoke: string | null = null;
    const fallbackQueue: string[] = [];

    if (imageSource instanceof File) {
      objectUrlToRevoke = URL.createObjectURL(imageSource);
      img.src = objectUrlToRevoke;
    } else {
      const trimmedSrc = imageSource.trim();
      const proxyMatch = trimmedSrc.match(/\/api\/astrometry\/image-proxy\/([^/?#]+)/i);
      if (proxyMatch) {
        const jobId = proxyMatch[1];
        // Check if localStorage has a cached data URL for this job ID
        try {
          const stored =
            localStorage.getItem('astroplate_account_jobs') ||
            localStorage.getItem('astroplate_user_history');
          if (stored) {
            const parsed = JSON.parse(stored);
            if (Array.isArray(parsed)) {
              const found = parsed.find((item: any) => String(item?.jobId) === String(jobId));
              if (found?.rawImageUrl?.startsWith('data:image/')) {
                fallbackQueue.push(found.rawImageUrl);
              } else if (found?.imageUrl?.startsWith('data:image/')) {
                fallbackQueue.push(found.imageUrl);
              }
            }
          }
        } catch {}
        // 주의: 서베이(DSS) 영상으로 대체해서 풀면 사용자 사진이 아닌 다른 사진을 푸는 것이므로 대체하지 않는다
      }
      img.src = trimmedSrc;
    }

    img.onload = async () => {
      try {
        await yieldToBrowserIfNeeded(0);
        const origW = img.naturalWidth || img.width || 1920;
        const origH = img.naturalHeight || img.height || 1080;

        const maxProcDim = 1280;
        const scaleFactor = Math.min(1, maxProcDim / Math.max(origW, origH));
        const procW = Math.max(64, Math.round(origW * scaleFactor));
        const procH = Math.max(64, Math.round(origH * scaleFactor));

        const canvas = document.createElement('canvas');
        canvas.width = procW;
        canvas.height = procH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Canvas 2D context unavailable');
        }

        ctx.drawImage(img, 0, 0, procW, procH);
        await yieldToBrowserIfNeeded(0);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
        await yieldToBrowserIfNeeded(0);
        const imgData = ctx.getImageData(0, 0, procW, procH).data;
        await yieldToBrowserIfNeeded(0);

        const useOrig = Boolean(options?.keepOriginalCoords);
        const { stars: filteredStars, telemetry } = extractStarsWithNebulaPipelineFromRgbaBuffer(
          imgData,
          procW,
          procH,
          useOrig ? scaleFactor : 1.0
        );
        await yieldToBrowserIfNeeded(0);

        if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
        const lumPlane = new Float32Array(procW * procH);
        for (let i = 0, p = 0; p < lumPlane.length; i += 4, p++) {
          lumPlane[p] = 0.299 * imgData[i] + 0.587 * imgData[i + 1] + 0.114 * imgData[i + 2];
        }
        resolve({
          measurePlane: {
            data: lumPlane,
            w: procW,
            h: procH,
            scale: useOrig ? scaleFactor : 1,
            linear: false,
            saturationLevel: 254,
          },
          stars: filteredStars,
          width: useOrig ? origW : procW,
          height: useOrig ? origH : procH,
          originalWidth: origW,
          originalHeight: origH,
          dataUrl,
          pipelineTelemetry: telemetry,
        });
      } catch (err) {
        if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
        reject(err);
      }
    };

    img.onerror = () => {
      const nextUrl = fallbackQueue.shift();
      if (nextUrl && nextUrl !== img.src) {
        img.src = nextUrl;
        return;
      }
      if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
      reject(new Error('이미지 파일을 읽을 수 없습니다.'));
    };
  });
}

/**
 * Gnomonic (TAN) projection from Celestial (RA, Dec) onto local tangent plane (xi, eta in degrees)
 * Standard astronomical convention: +xi is East (+RA), +eta is North (+Dec)
 */
export function skyToTangentPlane(
  raDeg: number,
  decDeg: number,
  centerRaDeg: number,
  centerDecDeg: number
): { xi: number; eta: number } | null {
  const deg2rad = Math.PI / 180;
  const rad2deg = 180 / Math.PI;

  const ra = raDeg * deg2rad;
  const dec = decDeg * deg2rad;
  const ra0 = centerRaDeg * deg2rad;
  const dec0 = centerDecDeg * deg2rad;

  const cosC =
    Math.sin(dec0) * Math.sin(dec) + Math.cos(dec0) * Math.cos(dec) * Math.cos(ra - ra0);
  if (cosC <= 0.1) return null;

  const xi = ((Math.cos(dec) * Math.sin(ra - ra0)) / cosC) * rad2deg;
  const eta =
    ((Math.cos(dec0) * Math.sin(dec) - Math.sin(dec0) * Math.cos(dec) * Math.cos(ra - ra0)) /
      cosC) *
    rad2deg;

  return { xi, eta };
}

/**
 * Inverse Gnomonic (TAN) projection from local tangent plane (xi, eta in degrees) back to Celestial (RA, Dec)
 */
export function tangentPlaneToSky(
  xiDeg: number,
  etaDeg: number,
  centerRaDeg: number,
  centerDecDeg: number
): { ra: number; dec: number } {
  const d2r = Math.PI / 180;
  const r2d = 180 / Math.PI;
  const xi = xiDeg * d2r;
  const eta = etaDeg * d2r;
  const ra0 = centerRaDeg * d2r;
  const dec0 = centerDecDeg * d2r;

  const rho = Math.hypot(xi, eta);
  if (rho < 1e-12) return { ra: centerRaDeg, dec: centerDecDeg };

  const c = Math.atan(rho);
  const sinC = Math.sin(c);
  const cosC = Math.cos(c);

  const dec = Math.asin(cosC * Math.sin(dec0) + (eta * sinC * Math.cos(dec0)) / rho);
  const ra =
    ra0 +
    Math.atan2(xi * sinC, rho * Math.cos(dec0) * cosC - eta * Math.sin(dec0) * sinC);

  return {
    ra: (((ra * r2d) % 360) + 360) % 360,
    dec: Math.max(-90, Math.min(90, dec * r2d)),
  };
}

/**
 * Project Celestial (RA, Dec) to 2D Image Pixel Coordinates (x, y) given WCS Calibration
 * Matches dstndstn/astrometry.net exact TAN CD matrix & parity convention:
 * For parity = +1 and orientation = 0, North (+eta) is UP (-y) and East (+xi) is LEFT (-x).
 */
export function skyCoordsToPixel(
  raDeg: number,
  decDeg: number,
  imageWidth: number,
  imageHeight: number,
  calibration: AstroCalibration
): { x: number; y: number } | null {
  if (calibration.sip && calibration.sip.crpix[0] > 0) {
    // SIP 은 처리 영상 좌표로 적합되었으므로 다른 크기로 요청되면 비례 환산
    const k = imageWidth / (2 * calibration.sip.crpix[0]);
    const p = sipSkyToPixel(raDeg, decDeg, calibration.sip);
    return p ? { x: (p.x + 0.5) * k - 0.5, y: (p.y + 0.5) * k - 0.5 } : null;
  }
  const tp = skyToTangentPlane(raDeg, decDeg, calibration.ra, calibration.dec);
  if (!tp) return null;

  const deg2rad = Math.PI / 180;
  const theta = (calibration.orientation || 0) * deg2rad;
  const parity = calibration.parity || 1;
  const xiPx = (tp.xi * 3600) / calibration.pixscale;
  const etaPx = (tp.eta * 3600) / calibration.pixscale;

  // Exact inverse of pixelToSkyCoords and fitWcsFromMatchedPairs:
  // [xiPx; etaPx] = R(theta) [uxPx; uyPx]  =>  [uxPx; uyPx] = R(-theta) [xiPx; etaPx]
  // uxPx = xiPx * cos(theta) + etaPx * sin(theta)
  // uyPx = -xiPx * sin(theta) + etaPx * cos(theta)
  // dx = -parity * uxPx
  // dy = -uyPx
  const uxPx = xiPx * Math.cos(theta) + etaPx * Math.sin(theta);
  const uyPx = -xiPx * Math.sin(theta) + etaPx * Math.cos(theta);
  const dx = -parity * uxPx;
  const dy = -uyPx;

  return {
    x: imageWidth / 2 + dx,
    y: imageHeight / 2 + dy,
  };
}

/**
 * Step 2: Geometric Quad Hashing (dstndstn/astrometry.net blind/quad-builder.c)
 */
export interface QuadHash {
  xC: number;
  yC: number;
  xD: number;
  yD: number;
  scale: number; // Backbone distance AB
  angle: number; // Backbone angle in radians
  starIndices: [number, number, number, number];
}

export function computeQuadFrom4Points(
  pts: { x: number; y: number }[],
  indices: [number, number, number, number]
): QuadHash | null {
  let maxDistSq = -1;
  let iA = 0;
  let iB = 1;
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const dx = pts[indices[j]].x - pts[indices[i]].x;
      const dy = pts[indices[j]].y - pts[indices[i]].y;
      const d2 = dx * dx + dy * dy;
      if (d2 > maxDistSq) {
        maxDistSq = d2;
        iA = i;
        iB = j;
      }
    }
  }

  if (maxDistSq < 1e-6) return null;
  const distAB = Math.sqrt(maxDistSq);

  const rem: number[] = [];
  for (let i = 0; i < 4; i++) {
    if (i !== iA && i !== iB) rem.push(i);
  }

  const A = pts[indices[iA]];
  const B = pts[indices[iB]];
  const C = pts[indices[rem[0]]];
  const D = pts[indices[rem[1]]];

  const ux = B.x - A.x;
  const uy = B.y - A.y;

  const projectPoint = (P: { x: number; y: number }) => {
    const px = P.x - A.x;
    const py = P.y - A.y;
    const x = (px * ux + py * uy) / maxDistSq;
    const y = (-px * uy + py * ux) / maxDistSq;
    return { x, y };
  };

  let pC = projectPoint(C);
  let pD = projectPoint(D);
  let idxA = indices[iA];
  let idxB = indices[iB];
  let idxC = indices[rem[0]];
  let idxD = indices[rem[1]];

  // Enforce symmetry convention: xC + xD <= 1 (swap A and B if > 1)
  if (pC.x + pD.x > 1.0) {
    pC = { x: 1 - pC.x, y: -pC.y };
    pD = { x: 1 - pD.x, y: -pD.y };
    const tmp = idxA;
    idxA = idxB;
    idxB = tmp;
  }

  // Enforce ordering: xC <= xD
  if (pC.x > pD.x) {
    const tmpP = pC;
    pC = pD;
    pD = tmpP;
    const tmpIdx = idxC;
    idxC = idxD;
    idxD = tmpIdx;
  }

  if (pC.x < -0.2 || pC.x > 1.2 || pD.x < -0.2 || pD.x > 1.2) return null;

  const angle = Math.atan2(pts[idxB].y - pts[idxA].y, pts[idxB].x - pts[idxA].x);

  return {
    xC: pC.x,
    yC: pC.y,
    xD: pD.x,
    yD: pD.y,
    scale: distAB,
    angle,
    starIndices: [idxA, idxB, idxC, idxD],
  };
}

/**
 * Iterative Least-Squares WCS Fit (dstndstn/astrometry.net util/fit-wcs.c)
 * Given matched pairs between image pixels (x, y) and catalog sky coordinates (raDeg, decDeg),
 * solves for exact center (RA, Dec), pixscale (arcsec/px), orientation (deg), and parity (+1 or -1).
 */
export function fitWcsFromMatchedPairs(
  pairs: { x: number; y: number; raDeg: number; decDeg: number }[],
  imageWidth: number,
  imageHeight: number,
  initRaDeg: number,
  initDecDeg: number
): {
  calibration: AstroCalibration;
  rmsPx: number;
} | null {
  if (pairs.length < 2) return null;

  const r2d = 180 / Math.PI;
  let centerRa = initRaDeg;
  let centerDec = initDecDeg;
  let bestParity = 1;
  let bestScaleDeg = 0.001;
  let bestRotRad = 0;

  for (let iter = 0; iter < 5; iter++) {
    const pts: { dxPx: number; dyPx: number; xi: number; eta: number }[] = [];
    for (const p of pairs) {
      const tp = skyToTangentPlane(p.raDeg, p.decDeg, centerRa, centerDec);
      if (!tp) continue;
      pts.push({
        dxPx: p.x - imageWidth / 2,
        dyPx: imageHeight / 2 - p.y,
        xi: tp.xi,
        eta: tp.eta,
      });
    }
    if (pts.length < 2) return null;

    const mx = pts.reduce((s, p) => s + p.dxPx, 0) / pts.length;
    const my = pts.reduce((s, p) => s + p.dyPx, 0) / pts.length;
    const mxi = pts.reduce((s, p) => s + p.xi, 0) / pts.length;
    const meta = pts.reduce((s, p) => s + p.eta, 0) / pts.length;

    let minErrSq = Infinity;

    for (const parity of [1, -1]) {
      let numCos = 0;
      let numSin = 0;
      let den = 0;
      for (const p of pts) {
        // Astrometry.net parity convention: ux = -parity * (x - W/2), uy = H/2 - y
        const ux = -(p.dxPx - mx) * parity;
        const uy = p.dyPx - my;
        const vx = p.xi - mxi;
        const vy = p.eta - meta;
        numCos += ux * vx + uy * vy;
        numSin += ux * vy - uy * vx;
        den += ux * ux + uy * uy;
      }
      if (den < 1e-9) continue;

      const rotRad = Math.atan2(numSin, numCos);
      const scaleDeg = Math.hypot(numCos, numSin) / den;
      if (scaleDeg <= 0) continue;

      let errSq = 0;
      for (const p of pts) {
        const ux = -(p.dxPx - mx) * parity;
        const uy = p.dyPx - my;
        const pxi = mxi + scaleDeg * (ux * Math.cos(rotRad) - uy * Math.sin(rotRad));
        const peta = meta + scaleDeg * (ux * Math.sin(rotRad) + uy * Math.cos(rotRad));
        errSq += (pxi - p.xi) ** 2 + (peta - p.eta) ** 2;
      }

      if (errSq < minErrSq) {
        minErrSq = errSq;
        bestParity = parity;
        bestScaleDeg = scaleDeg;
        bestRotRad = rotRad;
      }
    }

    // At image center (dxPx = 0, dyPx = 0): ux0 = -(0 - mx)*bestParity = mx*bestParity, uy0 = -my
    const ux0 = mx * bestParity;
    const uy0 = -my;
    const xiCenter =
      mxi + bestScaleDeg * (ux0 * Math.cos(bestRotRad) - uy0 * Math.sin(bestRotRad));
    const etaCenter =
      meta + bestScaleDeg * (ux0 * Math.sin(bestRotRad) + uy0 * Math.cos(bestRotRad));
    const updated = tangentPlaneToSky(xiCenter, etaCenter, centerRa, centerDec);
    centerRa = updated.ra;
    centerDec = updated.dec;
  }

  const pixscale = Number((bestScaleDeg * 3600).toFixed(4));
  if (pixscale <= 0.05 || pixscale > 1200) return null;

  const diagPx = Math.hypot(imageWidth, imageHeight);
  const radiusDeg = Number(((diagPx * pixscale) / 7200).toFixed(4));
  const orientationDeg = Number((((bestRotRad * r2d) % 360 + 360) % 360).toFixed(2));

  const calibration: AstroCalibration = {
    ra: Number(centerRa.toFixed(4)),
    dec: Number(centerDec.toFixed(4)),
    radius: radiusDeg,
    pixscale,
    orientation: orientationDeg,
    parity: bestParity,
    width_arcsec: Number((imageWidth * pixscale).toFixed(2)),
    height_arcsec: Number((imageHeight * pixscale).toFixed(2)),
  };

  let sumPxErrSq = 0;
  for (const p of pairs) {
    const proj = skyCoordsToPixel(p.raDeg, p.decDeg, imageWidth, imageHeight, calibration);
    if (!proj) return null;
    sumPxErrSq += (proj.x - p.x) ** 2 + (proj.y - p.y) ** 2;
  }
  const rmsPx = Math.sqrt(sumPxErrSq / pairs.length);

  return { calibration, rmsPx };
}

/**
 * astrometry.net 기본값 (include/astrometry/solver.h, solver/engine.c)
 *  - DEFAULT_DISTRACTOR_RATIO = 0.25  (검출된 별 중 인덱스에 없는 '방해성' 비율의 사전값)
 *  - default_odds_tosolve     = 1e9   (Bayes factor K > 10^9 일 때만 해답으로 채택, Lang et al. 2010 §2.4)
 */
export const VERIFY_DISTRACTOR_RATIO = 0.25;
export const LOG_ODDS_TO_SOLVE = Math.log(1e9); // ≈ 20.72

/**
 * Bayesian 검증 (dstndstn/astrometry.net solver/verify.c 의 verify_star_lists 를 단순화하여 이식)
 *
 * 전경(foreground, 해가 맞음) 모델: 각 검출 별은 (1-d) 확률로 기준성 주위 가우시안, d 확률로 균일 분포
 * 배경(background, 해가 틀림) 모델: 모든 검출 별이 영상 전체에 균일 분포
 *
 *   logfg = ln((1-d) / (2π σ² N_R)) − r²/(2σ²)          (가장 가까운 기준성, 5σ 이내)
 *   logd  = ln(d + (1-d)·μ/N_R) + logbg                  (방해성으로 설명할 때, μ = 지금까지 매칭 수)
 *   logbg = ln(1 / 영상면적)
 *   log-odds = Σ_i [max(logfg_i, logd_i) − logbg]
 *
 * 검출 별은 밝기 순서로 평가하며, 이미 다른 별과 매칭된 기준성에 또 붙는 경우는 방해성으로 처리한다.
 * 가설 WCS 가 2~4개 별로부터 만들어졌을 때는 그 별들(quad)에서 멀어질수록 위치 오차가 커지므로
 * verify.c 의 do_gamma 처럼 σ² = σ0² · (1 + R²/Q²) 를 사용한다.
 */
export function computeVerifyLogOdds(
  testXY: { x: number; y: number }[],
  refXY: { x: number; y: number }[],
  imageWidth: number,
  imageHeight: number,
  sigma0Px: number,
  quad?: { cx: number; cy: number; radiusPx: number },
  exclude?: { testIdx: number[]; refIdx: number[] }
): { logOdds: number; matches: { ti: number; ri: number; distPx: number }[] } {
  // verify.c 와 같이 가설을 만든 별(quad/백본 별)은 자명하게 일치하므로 평가에서 제외한다
  const skipTest = new Set(exclude?.testIdx ?? []);
  const refUsed = new Uint8Array(refXY.length);
  for (const r of exclude?.refIdx ?? []) if (r >= 0 && r < refXY.length) refUsed[r] = 2;
  const NR = refXY.length - (exclude?.refIdx?.length ?? 0);
  if (NR <= 0 || testXY.length === 0) return { logOdds: -Infinity, matches: [] };

  const d = VERIFY_DISTRACTOR_RATIO;
  const area = Math.max(1, imageWidth * imageHeight);
  const logbg = Math.log(1 / area);
  const sig0sq = sigma0Px * sigma0Px;
  const q2 = quad ? Math.max(1, quad.radiusPx * quad.radiusPx) : 0;
  const maxSig2 = quad
    ? sig0sq * (1 + (imageWidth * imageWidth + imageHeight * imageHeight) / q2)
    : sig0sq;

  // 기준성 공간 격자 (최근접 탐색 가속)
  const cell = Math.max(8, Math.sqrt(maxSig2) * 5);
  const gw = Math.max(1, Math.ceil(imageWidth / cell) + 2);
  const gh = Math.max(1, Math.ceil(imageHeight / cell) + 2);
  const grid = new Map<number, number[]>();
  for (let r = 0; r < refXY.length; r++) {
    if (refUsed[r]) continue;
    const gx = Math.floor(refXY[r].x / cell) + 1;
    const gy = Math.floor(refXY[r].y / cell) + 1;
    if (gx < 0 || gy < 0 || gx >= gw || gy >= gh) continue;
    const key = gy * gw + gx;
    const list = grid.get(key);
    if (list) list.push(r);
    else grid.set(key, [r]);
  }

  const matches: { ti: number; ri: number; distPx: number }[] = [];
  let mu = 0;
  let logOdds = 0;

  for (let ti = 0; ti < testXY.length; ti++) {
    if (skipTest.has(ti)) continue;
    const t = testXY[ti];
    let sig2 = sig0sq;
    if (quad) {
      const R2 = (t.x - quad.cx) ** 2 + (t.y - quad.cy) ** 2;
      sig2 = sig0sq * (1 + R2 / q2);
    }
    const logd = Math.log(d + ((1 - d) * mu) / NR) + logbg;

    const searchR2 = sig2 * 25; // 5σ
    const span = Math.max(1, Math.ceil(Math.sqrt(searchR2) / cell));
    const gx0 = Math.floor(t.x / cell) + 1;
    const gy0 = Math.floor(t.y / cell) + 1;
    let bestR = -1;
    let bestD2 = searchR2;
    for (let gy = gy0 - span; gy <= gy0 + span; gy++) {
      if (gy < 0 || gy >= gh) continue;
      for (let gx = gx0 - span; gx <= gx0 + span; gx++) {
        if (gx < 0 || gx >= gw) continue;
        const list = grid.get(gy * gw + gx);
        if (!list) continue;
        for (const r of list) {
          const d2 = (refXY[r].x - t.x) ** 2 + (refXY[r].y - t.y) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestR = r;
          }
        }
      }
    }

    let logfg = -Infinity;
    if (bestR >= 0 && !refUsed[bestR]) {
      logfg = Math.log((1 - d) / (2 * Math.PI * sig2 * NR)) - bestD2 / (2 * sig2);
    }
    if (logfg > logd) {
      refUsed[bestR] = 1;
      mu++;
      matches.push({ ti, ri: bestR, distPx: Math.sqrt(bestD2) });
      logOdds += logfg - logbg;
    } else {
      logOdds += logd - logbg;
    }
  }

  return { logOdds, matches };
}

/**
 * 하나의 WCS 가설을 검증 (카탈로그 별을 영상에 투영 → verify.c 방식 log-odds)
 */
export function verifyCalibrationLogOdds(
  detectedStars: { x: number; y: number }[],
  imageWidth: number,
  imageHeight: number,
  calibration: AstroCalibration,
  catalogStars: CatalogStar[],
  sigma0Px: number
): { logOdds: number; pairs: { imgIdx: number; catStar: CatalogStar; distPx: number }[] } {
  const refXY: { x: number; y: number }[] = [];
  const refStars: CatalogStar[] = [];
  for (const cs of catalogStars) {
    const p = skyCoordsToPixel(cs.raDeg, cs.decDeg, imageWidth, imageHeight, calibration);
    if (!p || p.x < 0 || p.y < 0 || p.x >= imageWidth || p.y >= imageHeight) continue;
    refXY.push(p);
    refStars.push(cs);
  }
  if (refXY.length === 0) return { logOdds: -Infinity, pairs: [] };
  const nTest = Math.min(detectedStars.length, Math.max(30, refXY.length * 3));
  const res = computeVerifyLogOdds(
    detectedStars.slice(0, nTest),
    refXY,
    imageWidth,
    imageHeight,
    sigma0Px
  );
  return {
    logOdds: res.logOdds,
    pairs: res.matches.map((m) => ({ imgIdx: m.ti, catStar: refStars[m.ri], distPx: m.distPx })),
  };
}

/**
 * 가설 생성(quad 해시 + 2성 백본) → verify.c 방식 Bayesian log-odds 검증 → 반복 최소제곱 TAN WCS 적합
 * 채택 기준: log-odds ≥ ln(1e9) (astrometry.net 기본값)
 */
export function verifyAndFitFieldRansac(
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  fieldCenterRa: number,
  fieldCenterDec: number,
  fieldStars: CatalogStar[],
  expectedRadiusDeg: number
): {
  calibration: AstroCalibration;
  inliersCount: number;
  rmsPx: number;
  matchedPairs: { imgIdx: number; catStar: CatalogStar }[];
  /** 순위 비교용 점수 = 최종 log-odds */
  score: number;
  /** verify.c 방식 Bayesian log-odds (자연로그). 채택 기준 ln(1e9) ≈ 20.7 */
  logOdds: number;
} | null {
  if (detectedStars.length < 2 || fieldStars.length < 2) return null;

  const diagPx = Math.hypot(imageWidth, imageHeight);

  // Expand verification pool to allow matching 30~85+ reference stars across the field
  const maxVerifyImg = Math.min(detectedStars.length, Math.max(95, fieldStars.length * 2 + 16));
  const verifyPool = detectedStars.slice(0, maxVerifyImg).map((s, idx) => ({
    idx,
    x: s.x,
    y: s.y,
    // Left-handed sky-aligned image coordinates for parity = +1: lx = W/2 - x (Left = East), ly = H/2 - y (Up = North)
    lx: imageWidth / 2 - s.x,
    ly: imageHeight / 2 - s.y,
  }));

  // Spatially-Stratified Top Image Star Selection for Galaxies, Nebulae & Star Clusters:
  // In dense open/globular clusters (e.g. C50/NGC 2244, M34, M3, M4) or bright spiral galaxies (e.g. M33, M101),
  // the brightest 15-20 detections can be crowded inside the central DSO core while surrounding astrometric
  // reference stars rank at indices 15..75. We combine the global top 16 stars with the brightest 2 stars
  // from each cell of a 4x3 spatial grid across the frame so surrounding field stars are ALWAYS in topImg.
  const topImg: typeof verifyPool = [];
  const usedTopImgIdx = new Set<number>();
  for (let i = 0; i < Math.min(16, verifyPool.length); i++) {
    topImg.push(verifyPool[i]);
    usedTopImgIdx.add(verifyPool[i].idx);
  }
  const gridCols = 4;
  const gridRows = 3;
  const cellCounts = new Int32Array(gridCols * gridRows);
  for (let i = 0; i < verifyPool.length && topImg.length < 36; i++) {
    const p = verifyPool[i];
    if (usedTopImgIdx.has(p.idx)) continue;
    const gx = Math.min(gridCols - 1, Math.max(0, Math.floor((p.x / Math.max(1, imageWidth)) * gridCols)));
    const gy = Math.min(gridRows - 1, Math.max(0, Math.floor((p.y / Math.max(1, imageHeight)) * gridRows)));
    const cellIdx = gy * gridCols + gx;
    if (cellCounts[cellIdx] < 2) {
      cellCounts[cellIdx]++;
      usedTopImgIdx.add(p.idx);
      topImg.push(p);
    }
  }
  for (let i = 0; i < verifyPool.length && topImg.length < 32; i++) {
    if (!usedTopImgIdx.has(verifyPool[i].idx)) {
      usedTopImgIdx.add(verifyPool[i].idx);
      topImg.push(verifyPool[i]);
    }
  }

  // Project ALL catalog stars in the loosened pool (up to 90 stars) onto tangent plane (xi, eta in degrees)
  const catProjected: {
    star: CatalogStar;
    xi: number;
    eta: number;
  }[] = [];
  for (const s of fieldStars.slice(0, 90)) {
    const tp = skyToTangentPlane(s.raDeg, s.decDeg, fieldCenterRa, fieldCenterDec);
    if (tp) {
      catProjected.push({ star: s, xi: tp.xi, eta: tp.eta });
    }
  }
  if (catProjected.length < 2) return null;

  // Physically valid scale range:
  // Note that trueScaleDegPerPx = (2 * radiusDeg) / diagPx.
  // For deep-sky fields (expectedRadiusDeg <= 3.0), disallow shrinking a 1.3° field into a tiny 0.4° cluster core!
  // 좁은 화각(망원경) 사진도 풀 수 있도록 하한을 넉넉히 둔다. 내장 필드의 기본 반경은 1.2~1.5° 인데
  // 예전처럼 0.85배를 하한으로 두면 대각선 2° 미만의 사진은 아예 시험하지 않았다 (ASTAP 은 화각을 단계적으로 줄여 가며 찾는다).
  // 잘못된 해는 verify.c 방식 log-odds 검증이 걸러낸다.
  const minScaleDegPerPx =
    expectedRadiusDeg <= 3.0
      ? (expectedRadiusDeg * 0.25) / diagPx
      : (expectedRadiusDeg * 0.18) / diagPx;
  const maxScaleDegPerPx =
    expectedRadiusDeg <= 3.0
      ? (expectedRadiusDeg * 2.95) / diagPx
      : (expectedRadiusDeg * 3.8) / diagPx;

  const candidateSeeds: {
    i0: number;
    i1: number;
    c0: number;
    c1: number;
    parity: number;
  }[] = [];
  const seenSeedKeys = new Set<string>();
  const addCandidateSeed = (i0: number, i1: number, c0: number, c1: number, parity: number) => {
    const key = `${i0},${i1},${c0},${c1},${parity}`;
    if (!seenSeedKeys.has(key)) {
      seenSeedKeys.add(key);
      candidateSeeds.push({ i0, i1, c0, c1, parity });
    }
  };

  // 1. Stage 1 (Initial Pattern Matching): 4-star Quad geometric hash seed generation (checks both parities ±1)
  if (topImg.length >= 4 && catProjected.length >= 4) {
    const imgPtsUp = topImg.map((p) => ({ x: p.lx, y: p.ly }));
    const catPtsTp = catProjected.map((p) => ({ x: p.xi, y: p.eta }));

    const NUM_QUAD_BINS = 40;
    const imgQuadBuckets: QuadHash[][] = Array.from({ length: NUM_QUAD_BINS }, () => []);
    const getQuadBin = (xC: number) =>
      Math.max(0, Math.min(NUM_QUAD_BINS - 1, Math.floor((xC + 0.5) * 20)));

    const nImgQ = Math.min(16, topImg.length);
    for (let i = 0; i < nImgQ; i++) {
      for (let j = i + 1; j < nImgQ; j++) {
        for (let k = j + 1; k < nImgQ; k++) {
          for (let l = k + 1; l < nImgQ; l++) {
            const q = computeQuadFrom4Points(imgPtsUp, [i, j, k, l]);
            if (q && q.scale > diagPx * 0.10) {
              imgQuadBuckets[getQuadBin(q.xC)].push(q);
            }
          }
        }
      }
    }

    // 카탈로그 쪽 quad 목록: 별이 적으면 밝은 16개 전체 조합, 많으면 astrometry.net 처럼
    // '가까운 이웃끼리' quad 를 만든다 (넓은 풀에서 밝은 별 16개만 쓰면 화면 안에 4개가 함께 들어올 확률이 낮음)
    const catQuads: [number, number, number, number][] = [];
    if (catProjected.length <= 16) {
      const n = catProjected.length;
      for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++)
          for (let c = b + 1; c < n; c++)
            for (let d = c + 1; d < n; d++) catQuads.push([a, b, c, d]);
    } else {
      const maxQuadDeg = maxScaleDegPerPx * diagPx;
      const minQuadDeg = minScaleDegPerPx * diagPx * 0.04;
      const seenQuad = new Set<string>();
      const nAnchor = Math.min(60, catProjected.length);
      for (let a = 0; a < nAnchor; a++) {
        // 가장 가까운 이웃 7개 (밝기순이 아니라 거리순: 한 화면 안에 함께 들어올 별들)
        const cand: { b: number; dd: number }[] = [];
        for (let b = 0; b < catProjected.length; b++) {
          if (b === a) continue;
          const dd = Math.hypot(catPtsTp[b].x - catPtsTp[a].x, catPtsTp[b].y - catPtsTp[a].y);
          if (dd <= maxQuadDeg && dd >= minQuadDeg) cand.push({ b, dd });
        }
        cand.sort((u, v) => u.dd - v.dd);
        const neigh = cand.slice(0, 7).map((c) => c.b);
        for (let i = 0; i < neigh.length; i++)
          for (let j = i + 1; j < neigh.length; j++)
            for (let k = j + 1; k < neigh.length; k++) {
              const q = [a, neigh[i], neigh[j], neigh[k]].sort((x, y) => x - y) as [number, number, number, number];
              const key = q.join(',');
              if (seenQuad.has(key)) continue;
              seenQuad.add(key);
              catQuads.push(q);
            }
      }
    }

    for (const quadIdx of catQuads) {
      {
        {
          {
            const cq = computeQuadFrom4Points(catPtsTp, quadIdx);
            // 좁은 화각에서도 쓸 수 있도록 작은 quad 를 허용 (영상 quad 는 대각선 10% 이상이므로 실제 하한은 화각이 정함)
            if (!cq || cq.scale < expectedRadiusDeg * 0.05) continue;

            const centerBin = getQuadBin(cq.xC);
            const minBin = Math.max(0, centerBin - 2);
            const maxBin = Math.min(NUM_QUAD_BINS - 1, centerBin + 2);

            for (let bIdx = minBin; bIdx <= maxBin; bIdx++) {
              const bucket = imgQuadBuckets[bIdx];
              for (let qIdx = 0; qIdx < bucket.length; qIdx++) {
                const iq = bucket[qIdx];
                const impliedScale = cq.scale / iq.scale;
                if (impliedScale < minScaleDegPerPx || impliedScale > maxScaleDegPerPx) continue;

                const dxC = Math.abs(cq.xC - iq.xC);
                if (dxC > 0.048) continue;
                const dxD = Math.abs(cq.xD - iq.xD);
                if (dxD > 0.048) continue;

                // Parity +1 match
                const dyCPos = Math.abs(cq.yC - iq.yC);
                const dyDPos = Math.abs(cq.yD - iq.yD);
                if (
                  dyCPos < 0.048 &&
                  dyDPos < 0.048 &&
                  dxC * dxC + dyCPos * dyCPos + dxD * dxD + dyDPos * dyDPos < 0.0024
                ) {
                  addCandidateSeed(
                    iq.starIndices[0],
                    iq.starIndices[1],
                    cq.starIndices[0],
                    cq.starIndices[1],
                    1
                  );
                }

                // Parity -1 match (reflected across backbone A-B)
                const dyCNeg = Math.abs(cq.yC + iq.yC);
                const dyDNeg = Math.abs(cq.yD + iq.yD);
                if (
                  dyCNeg < 0.048 &&
                  dyDNeg < 0.048 &&
                  dxC * dxC + dyCNeg * dyCNeg + dxD * dxD + dyDNeg * dyDNeg < 0.0024
                ) {
                  addCandidateSeed(
                    iq.starIndices[0],
                    iq.starIndices[1],
                    cq.starIndices[0],
                    cq.starIndices[1],
                    -1
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  // 2. Spatially-Distributed Surrounding Star 2-Star Backbone Seeds (pre-filtered by physical scale consistency)
  const maxPairImg = Math.min(14, topImg.length);
  const maxPairCat = Math.min(14, catProjected.length);
  const minBackbonePx = diagPx * 0.14;
  const pairSeedCap = candidateSeeds.length + 600;
  for (let i0 = 0; i0 < maxPairImg && candidateSeeds.length < pairSeedCap; i0++) {
    for (let i1 = i0 + 1; i1 < maxPairImg && candidateSeeds.length < pairSeedCap; i1++) {
      const distImg = Math.hypot(
        topImg[i1].lx - topImg[i0].lx,
        topImg[i1].ly - topImg[i0].ly
      );
      if (distImg < minBackbonePx) continue;

      for (let c0 = 0; c0 < maxPairCat && candidateSeeds.length < pairSeedCap; c0++) {
        for (let c1 = 0; c1 < maxPairCat && candidateSeeds.length < pairSeedCap; c1++) {
          if (c0 === c1) continue;
          const distCat = Math.hypot(
            catProjected[c1].xi - catProjected[c0].xi,
            catProjected[c1].eta - catProjected[c0].eta
          );
          const scaleEst = distCat / distImg;
          if (scaleEst < minScaleDegPerPx || scaleEst > maxScaleDegPerPx) continue;
          addCandidateSeed(i0, i1, c0, c1, 1);
          addCandidateSeed(i0, i1, c0, c1, -1);
        }
      }
    }
  }

  // 3. Stage 2: 각 가설을 astrometry.net verify.c 방식 Bayesian log-odds 로 평가
  //    (임의 보너스/하한 없이, 방해성 비율 0.25 의 혼합 모델 사용)
  const sigma0Px = Math.max(1.5, diagPx * 0.0012);
  let bestSeedLogOdds = -Infinity;
  let bestSeedMatches: { imgIdx: number; catStar: CatalogStar }[] = [];
  let bestParity = 1;

  for (const seed of candidateSeeds) {
    const pI0 = topImg[seed.i0];
    const pI1 = topImg[seed.i1];
    const pC0 = catProjected[seed.c0];
    const pC1 = catProjected[seed.c1];

    const ux0 = pI0.lx * seed.parity;
    const uy0 = pI0.ly;
    const ux1 = pI1.lx * seed.parity;
    const uy1 = pI1.ly;

    const dux = ux1 - ux0;
    const duy = uy1 - uy0;
    const distImg = Math.hypot(dux, duy);
    if (distImg < 18) continue;

    const dvx = pC1.xi - pC0.xi;
    const dvy = pC1.eta - pC0.eta;
    const distCat = Math.hypot(dvx, dvy);
    if (distCat < 1e-4) continue;

    const scaleDegPerPx = distCat / distImg;
    if (scaleDegPerPx < minScaleDegPerPx || scaleDegPerPx > maxScaleDegPerPx) continue;

    const rotRad = Math.atan2(dvy, dvx) - Math.atan2(duy, dux);
    const cosR = Math.cos(rotRad);
    const sinR = Math.sin(rotRad);

    // Translation in tangent plane so pI0 maps to pC0
    const tx = pC0.xi - scaleDegPerPx * (ux0 * cosR - uy0 * sinR);
    const ty = pC0.eta - scaleDegPerPx * (ux0 * sinR + uy0 * cosR);

    // Image center (0,0) must lie near field center
    if (Math.hypot(tx, ty) > expectedRadiusDeg * 1.35) continue;

    // 카탈로그 별을 영상 좌표로 투영 (영상 안쪽만)
    const refXY: { x: number; y: number }[] = [];
    const refIdx: number[] = [];
    const seedRefLocal: number[] = [];
    for (let cIdx = 0; cIdx < catProjected.length; cIdx++) {
      const cs = catProjected[cIdx];
      const rx = (cs.xi - tx) / scaleDegPerPx;
      const ry = (cs.eta - ty) / scaleDegPerPx;
      const ux = rx * cosR + ry * sinR;
      const uy = -rx * sinR + ry * cosR;
      const px = imageWidth / 2 - ux * seed.parity;
      const py = imageHeight / 2 - uy;
      if (px < 0 || py < 0 || px >= imageWidth || py >= imageHeight) continue;
      if (cIdx === seed.c0 || cIdx === seed.c1) seedRefLocal.push(refXY.length);
      refXY.push({ x: px, y: py });
      refIdx.push(cIdx);
    }
    if (refXY.length < 5) continue;

    const nTest = Math.min(verifyPool.length, Math.max(30, refXY.length * 3));
    const seedTestLocal = [pI0.idx, pI1.idx].filter((i) => i < nTest);
    const res = computeVerifyLogOdds(
      verifyPool.slice(0, nTest),
      refXY,
      imageWidth,
      imageHeight,
      sigma0Px,
      {
        cx: (pI0.x + pI1.x) / 2,
        cy: (pI0.y + pI1.y) / 2,
        radiusPx: distImg / 2,
      },
      { testIdx: seedTestLocal, refIdx: seedRefLocal }
    );
    // 백본 2개 외에 독립적으로 일치한 별이 3개 이상이어야 함
    if (res.matches.length < 3) continue;

    // 성단 중심부만 맞춘 축소 해 방지: 일치 별이 적을 때는 화면 전체에 퍼져 있어야 함
    if (res.matches.length < 7) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const m of res.matches) {
        const ds = verifyPool[m.ti];
        if (ds.x < minX) minX = ds.x;
        if (ds.x > maxX) maxX = ds.x;
        if (ds.y < minY) minY = ds.y;
        if (ds.y > maxY) maxY = ds.y;
      }
      if (Math.hypot(maxX - minX, maxY - minY) < diagPx * 0.22) continue;
    }

    if (res.logOdds > bestSeedLogOdds) {
      bestSeedLogOdds = res.logOdds;
      bestParity = seed.parity;
      bestSeedMatches = [
        { imgIdx: pI0.idx, catStar: pC0.star },
        { imgIdx: pI1.idx, catStar: pC1.star },
        ...res.matches.map((m) => ({
          imgIdx: verifyPool[m.ti].idx,
          catStar: catProjected[refIdx[m.ri]].star,
        })),
      ];
      // 이미 압도적인 가설이면 조기 종료
      if (bestSeedLogOdds > LOG_ODDS_TO_SOLVE * 4 && bestSeedMatches.length >= 12) break;
    }
  }

  // 가설 단계에서도 (가설을 만든 별을 뺀) 독립 log-odds 가 채택 기준을 넘어야 함
  if (bestSeedMatches.length < 5 || bestSeedLogOdds < LOG_ODDS_TO_SOLVE) return null;

  // 4. 일치 쌍으로 최소제곱 TAN WCS 적합
  const toFitInput = (pairs: { imgIdx: number; catStar: CatalogStar }[]) =>
    pairs.map((m) => ({
      x: detectedStars[m.imgIdx].x,
      y: detectedStars[m.imgIdx].y,
      raDeg: m.catStar.raDeg,
      decDeg: m.catStar.decDeg,
    }));

  let fitted = fitWcsFromMatchedPairs(
    toFitInput(bestSeedMatches),
    imageWidth,
    imageHeight,
    fieldCenterRa,
    fieldCenterDec
  );
  if (!fitted || fitted.rmsPx > Math.max(3.8, diagPx * 0.0028)) return null;

  // Verify that fitted calibration radius is physically consistent with expectedRadiusDeg
  if (
    expectedRadiusDeg <= 3.0 &&
    (fitted.calibration.radius < expectedRadiusDeg * 0.22 ||
      fitted.calibration.radius > expectedRadiusDeg * 1.48)
  ) {
    return null;
  }

  // 5. 적합된 WCS 로 전체 기준성을 다시 매칭 → 재적합 (2회 반복)
  let finalPairs: { imgIdx: number; catStar: CatalogStar }[] = bestSeedMatches;
  let finalLogOdds = -Infinity;
  for (let iter = 0; iter < 2; iter++) {
    const v = verifyCalibrationLogOdds(
      detectedStars,
      imageWidth,
      imageHeight,
      fitted.calibration,
      fieldStars,
      sigma0Px
    );
    finalLogOdds = v.logOdds;
    if (v.pairs.length < 3) break;
    finalPairs = v.pairs.map((p) => ({ imgIdx: p.imgIdx, catStar: p.catStar }));
    const refit = fitWcsFromMatchedPairs(
      toFitInput(finalPairs),
      imageWidth,
      imageHeight,
      fitted.calibration.ra,
      fitted.calibration.dec
    );
    if (!refit) break;
    fitted = refit;
  }
  {
    const v = verifyCalibrationLogOdds(
      detectedStars,
      imageWidth,
      imageHeight,
      fitted.calibration,
      fieldStars,
      sigma0Px
    );
    finalLogOdds = v.logOdds;
    if (v.pairs.length >= 3) finalPairs = v.pairs.map((p) => ({ imgIdx: p.imgIdx, catStar: p.catStar }));
  }

  if (fitted.rmsPx > Math.max(3.4, diagPx * 0.0024)) return null;
  if (finalPairs.length < 5) return null;
  // astrometry.net 과 같은 채택 기준: Bayes factor > 1e9
  if (finalLogOdds < LOG_ODDS_TO_SOLVE) return null;

  return {
    calibration: {
      ...fitted.calibration,
      parity: fitted.calibration.parity || bestParity,
    },
    inliersCount: finalPairs.length,
    rmsPx: fitted.rmsPx,
    matchedPairs: finalPairs,
    score: finalLogOdds,
    logOdds: finalLogOdds,
  };
}

let cachedDsoSurroundingFields: TelescopicReferenceField[] | null = null;
const cachedEnrichedFieldStarsMap = new Map<string, CatalogStar[]>();

/**
 * Build Messier / Caldwell / NGC Deep-Sky Object Surrounding Star Reference Fields
 * Ensures every DSO in LOCAL_DSO_CATALOG (galaxies, nebulae, clusters) has a dedicated reference field
 * indexing the surrounding stars within 1.25° for relative star position matching.
 */
export function getAllDsoSurroundingReferenceFields(): TelescopicReferenceField[] {
  if (cachedDsoSurroundingFields) return cachedDsoSurroundingFields;
  const fields: TelescopicReferenceField[] = [...TELESCOPIC_REFERENCE_FIELDS];

  for (const dso of LOCAL_DSO_CATALOG) {
    // Check if an existing telescopic field already covers this DSO center within 0.45°
    const alreadyCovered = fields.some(
      (f) => angularSeparation(f.centerRaDeg, f.centerDecDeg, dso.raDeg, dso.decDeg) <= 0.45
    );
    if (alreadyCovered) continue;

    // Gather surrounding bright & Tycho-2 stars within 1.35° of the DSO
    const surroundingTycho = queryLocalTycho2Cone(dso.raDeg, dso.decDeg, 1.35, 30);
    if (surroundingTycho.length < 4) continue;
    const surroundingStars: CatalogStar[] = surroundingTycho.map((ts) => ({
      id: ts.id,
      nameKo: ts.hipId ? `${ts.tycId} (${ts.hipId})` : ts.tycId,
      nameEn: ts.tycId,
      bayer: `${ts.tycId} (${dso.constellation})`,
      constellation: dso.constellation,
      raDeg: ts.raDeg,
      decDeg: ts.decDeg,
      mag: ts.vtMag,
    }));

    fields.push({
      id: `dso_${dso.id.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      nameKo: dso.nameKo,
      nameEn: dso.names[0] || dso.id,
      constellation: dso.constellation,
      centerRaDeg: dso.raDeg,
      centerDecDeg: dso.decDeg,
      defaultRadiusDeg: Math.max(1.2, Math.min(1.6, (dso.radiusArcmin * 2.5) / 60)),
      primaryObjectLabel: dso.id,
      keywords: [dso.id.toLowerCase(), dso.nameKo.toLowerCase(), ...dso.names.map((n) => n.toLowerCase())],
      stars: surroundingStars,
    });
  }

  cachedDsoSurroundingFields = fields;
  return fields;
}

/**
 * Parse target/constellation hint from user input or filename
 */
function resolveSkyRegionFromHint(
  hintText: string
): {
  raDeg: number;
  decDeg: number;
  radiusDeg: number;
  matchedLabel: string;
  constellationCode?: string;
  telescopicField?: TelescopicReferenceField;
} | null {
  if (!hintText || !hintText.trim()) return null;
  let cleaned = hintText
    .replace(/\.(jpg|jpeg|png|webp|tif|tiff|fits|fit)$/i, '')
    .trim();
  if (!cleaned) return null;

  // Strip generic leading constellation prefix like "안드로메다 자리의 " so it doesn't interfere with target matching
  cleaned = cleaned.replace(/^[가-힣]+\s*자리의\s+/u, '').trim();
  if (!cleaned || cleaned === '천체') return null;

  const norm = cleaned.toLowerCase();
  const compact = norm.replace(/[\s_-]+/g, '');
  const allReferenceFields = getAllDsoSurroundingReferenceFields();

  // 1a. Exact catalog designation match on Telescopic & DSO Reference Fields first (e.g. M31, NGC 752, C28, C50, M33)
  for (const field of allReferenceFields) {
    for (const kw of field.keywords) {
      const kwLower = kw.toLowerCase();
      if (/^(?:m|c|ngc|ic|hd|caldwell)\s*\d+/i.test(kwLower)) {
        const kwRegex = new RegExp(`\\b${kwLower.replace(/\s+/g, '\\s*')}\\b`, 'i');
        if (kwRegex.test(norm)) {
          return {
            raDeg: field.centerRaDeg,
            decDeg: field.centerDecDeg,
            radiusDeg: field.defaultRadiusDeg,
            matchedLabel: field.nameKo,
            constellationCode: field.constellation,
            telescopicField: field,
          };
        }
      }
    }
  }

  // 1b. General keyword match on Telescopic & DSO Reference Fields
  for (const field of allReferenceFields) {
    for (const kw of field.keywords) {
      const kwCompact = kw.toLowerCase().replace(/[\s_-]+/g, '');
      if (norm.includes(kw.toLowerCase()) || (kwCompact.length >= 4 && compact.includes(kwCompact))) {
        return {
          raDeg: field.centerRaDeg,
          decDeg: field.centerDecDeg,
          radiusDeg: field.defaultRadiusDeg,
          matchedLabel: field.nameKo,
          constellationCode: field.constellation,
          telescopicField: field,
        };
      }
    }
  }

  // 2. Check DSO catalog
  for (const dso of LOCAL_DSO_CATALOG) {
    const idRegex = new RegExp(`\\b${dso.id.replace(/[()]/g, ' ').trim().split(/\s+/)[0].replace(/\s+/g, '\\s*')}\\b`, 'i');
    const namesMatch = dso.names.some((n) => {
      const nc = n.toLowerCase().replace(/\s+/g, '');
      return nc.length >= 4 && compact.includes(nc);
    });
    if (idRegex.test(cleaned) || namesMatch || norm.includes(dso.nameKo.toLowerCase())) {
      const fovDeg = Math.max(1.2, Math.min(18, (dso.radiusArcmin * 4.5) / 60));
      return {
        raDeg: dso.raDeg,
        decDeg: dso.decDeg,
        radiusDeg: fovDeg / 2,
        matchedLabel: dso.nameKo,
        constellationCode: dso.constellation,
      };
    }
  }

  // 3. Check Bright Stars
  for (const star of BRIGHT_STARS) {
    const enCompact = star.nameEn.toLowerCase().replace(/\s+/g, '');
    const bayerCompact = star.bayer.toLowerCase().replace(/\s+/g, '');
    if (
      (enCompact.length >= 4 && compact.includes(enCompact)) ||
      norm.includes(star.nameKo.toLowerCase()) ||
      (bayerCompact.length >= 4 && compact.includes(bayerCompact))
    ) {
      return {
        raDeg: star.raDeg,
        decDeg: star.decDeg,
        radiusDeg: 4.5,
        matchedLabel: `${star.nameKo} (${star.bayer})`,
        constellationCode: star.constellation,
      };
    }
  }

  return null;
}

/**
 * Build Gaia DR3 (5200-series Deep-Sky Index) + Surrounding Star Index for a Messier/Caldwell/NGC field.
 * Merges named HD/BD/Bayer stars with surrounding Tycho-2 (0.3°~1.5° outer ring) and Gaia DR3 (inner core) stars,
 * partitioned across 8 azimuthal sectors around the DSO so surrounding star geometry is always preserved.
 */
export function getGaiaDr3EnrichedFieldStars(field: TelescopicReferenceField): CatalogStar[] {
  const cached = cachedEnrichedFieldStarsMap.get(field.id);
  if (cached) return cached;

  // Strip non-stellar DSO core pseudo-entries (e.g. m_31_n, m_13_n, m_51_n, m_81_n, m_82_n) from point-star matching
  const primaryStars: CatalogStar[] = field.stars
    .filter((s) => !s.id.endsWith('_n') && !/^(?:M|NGC|IC)\s*\d+$/i.test(s.nameEn.trim()))
    .map((s) => ({ ...s }));

  const gaiaStars = queryLocalGaiaDr3Field(
    field.id,
    field.centerRaDeg,
    field.centerDecDeg,
    field.defaultRadiusDeg * 1.35
  );

  // Also query surrounding Tycho-2 stars in the 0.35° ~ 1.45° ring around the DSO
  const tychoSurroundingStars = queryLocalTycho2Cone(
    field.centerRaDeg,
    field.centerDecDeg,
    Math.max(1.35, field.defaultRadiusDeg * 1.25),
    45
  );

  const outerRingCandidates: CatalogStar[] = [];
  const innerCoreCandidates: CatalogStar[] = [];

  for (const ts of tychoSurroundingStars) {
    const alreadyInPrimary = primaryStars.some(
      (ex) => angularSeparation(ts.raDeg, ts.decDeg, ex.raDeg, ex.decDeg) < 0.012
    );
    if (alreadyInPrimary) continue;
    const distFromCenter = angularSeparation(
      field.centerRaDeg,
      field.centerDecDeg,
      ts.raDeg,
      ts.decDeg
    );
    const label = ts.hipId ? `${ts.tycId} (${ts.hipId})` : ts.tycId;
    const catStar: CatalogStar = {
      id: ts.id,
      nameKo: label,
      nameEn: ts.tycId,
      bayer: `${ts.tycId} (${field.constellation})`,
      constellation: field.constellation,
      raDeg: ts.raDeg,
      decDeg: ts.decDeg,
      mag: ts.vtMag,
    };
    if (distFromCenter >= 0.32) {
      outerRingCandidates.push(catStar);
    } else {
      innerCoreCandidates.push(catStar);
    }
  }

  for (const gs of gaiaStars) {
    // Check if this Gaia DR3 source corresponds to an existing HD/BD/Bayer star within ~23 arcsec (0.0065 deg)
    let matchedExisting: CatalogStar | undefined;
    let minSep = 0.0065;
    for (const ex of primaryStars) {
      const sep = angularSeparation(gs.raDeg, gs.decDeg, ex.raDeg, ex.decDeg);
      if (sep < minSep) {
        minSep = sep;
        matchedExisting = ex;
      }
    }

    if (matchedExisting) {
      // Refine coordinates to Gaia DR3 sub-milliarcsecond ICRS position and append Gaia DR3 ID
      matchedExisting.raDeg = gs.raDeg;
      matchedExisting.decDeg = gs.decDeg;
      if (!matchedExisting.bayer.includes('Gaia DR3')) {
        matchedExisting.bayer = `${matchedExisting.bayer} · ${gs.gaiaDesignation}`;
      }
    } else {
      const alsoInTycho =
        outerRingCandidates.some(
          (ex) => angularSeparation(gs.raDeg, gs.decDeg, ex.raDeg, ex.decDeg) < 0.008
        ) ||
        innerCoreCandidates.some(
          (ex) => angularSeparation(gs.raDeg, gs.decDeg, ex.raDeg, ex.decDeg) < 0.008
        );
      if (alsoInTycho) continue;

      const distFromCenter = angularSeparation(
        field.centerRaDeg,
        field.centerDecDeg,
        gs.raDeg,
        gs.decDeg
      );
      const catStar: CatalogStar = {
        id: `gaia_${gs.sourceId}`,
        nameKo: gs.gaiaDesignation,
        nameEn: gs.gaiaDesignation,
        bayer: `${gs.gaiaDesignation} (${field.constellation})`,
        constellation: field.constellation,
        raDeg: gs.raDeg,
        decDeg: gs.decDeg,
        mag: gs.gMag,
      };
      if (distFromCenter >= 0.32) {
        outerRingCandidates.push(catStar);
      } else {
        innerCoreCandidates.push(catStar);
      }
    }
  }

  // Partition extra stars into 8 azimuthal sectors around the DSO center so surrounding stars in all directions are represented
  const selectAzimuthallyBalanced = (list: CatalogStar[], maxCount: number): CatalogStar[] => {
    if (list.length <= maxCount) return list.sort((a, b) => a.mag - b.mag);
    const sectors: CatalogStar[][] = Array.from({ length: 8 }, () => []);
    for (const s of list) {
      const tp = skyToTangentPlane(s.raDeg, s.decDeg, field.centerRaDeg, field.centerDecDeg);
      const angle = tp ? Math.atan2(tp.eta, tp.xi) : 0;
      const sec = Math.min(7, Math.max(0, Math.floor(((angle + Math.PI) / (2 * Math.PI)) * 8)));
      sectors[sec].push(s);
    }
    for (const sec of sectors) {
      sec.sort((a, b) => a.mag - b.mag);
    }
    const picked: CatalogStar[] = [];
    let round = 0;
    while (picked.length < maxCount) {
      let addedInRound = false;
      for (let sec = 0; sec < 8 && picked.length < maxCount; sec++) {
        if (round < sectors[sec].length) {
          picked.push(sectors[sec][round]);
          addedInRound = true;
        }
      }
      if (!addedInRound) break;
      round++;
    }
    return picked;
  };

  const balancedOuter = selectAzimuthallyBalanced(outerRingCandidates, 32);
  const balancedInner = selectAzimuthallyBalanced(innerCoreCandidates, 45);

  const result = [...primaryStars, ...balancedOuter, ...balancedInner].slice(0, 90);
  cachedEnrichedFieldStarsMap.set(field.id, result);
  return result;
}

const cachedWideFieldStarsMap = new Map<string, CatalogStar[]>();

/**
 * Build Tycho-2 (4100-series Wide-Field Index) enriched star list for a wide-field constellation region
 * Merges bright named stars with locally downloaded Tycho-2 (I/259/tyc2) catalog
 * Loosened index cut: retains up to 85 reference stars (VT <= 13.5 mag) per region.
 */
export function getTycho2EnrichedWideStars(
  centerRaDeg: number,
  centerDecDeg: number,
  radiusDeg: number,
  constCode: string
): CatalogStar[] {
  const cacheKey = `${constCode}_${centerRaDeg.toFixed(2)}_${centerDecDeg.toFixed(2)}_${radiusDeg.toFixed(1)}`;
  const cached = cachedWideFieldStarsMap.get(cacheKey);
  if (cached) return cached;

  const baseBright = UNIFIED_SOLVER_STARS.filter(
    (s) =>
      !s.id.startsWith('hd_') &&
      !s.id.startsWith('bd_') &&
      !s.id.startsWith('tyc_') &&
      angularSeparation(s.raDeg, s.decDeg, centerRaDeg, centerDecDeg) <= radiusDeg
  ).map((s) => ({ ...s }));

  const tychoCone = queryLocalTycho2Cone(centerRaDeg, centerDecDeg, radiusDeg, 90);
  for (const ts of tychoCone) {
    let matchedExisting: CatalogStar | undefined;
    let minSep = 0.025;
    for (const ex of baseBright) {
      const sep = angularSeparation(ts.raDeg, ts.decDeg, ex.raDeg, ex.decDeg);
      if (sep < minSep) {
        minSep = sep;
        matchedExisting = ex;
      }
    }

    if (matchedExisting) {
      matchedExisting.raDeg = ts.raDeg;
      matchedExisting.decDeg = ts.decDeg;
      if (!matchedExisting.bayer.includes('TYC')) {
        matchedExisting.bayer = `${matchedExisting.bayer} · ${ts.tycId}`;
      }
    } else {
      const label = ts.hipId ? `${ts.tycId} (${ts.hipId})` : ts.tycId;
      baseBright.push({
        id: ts.id,
        nameKo: label,
        nameEn: ts.tycId,
        bayer: `${ts.tycId} (${constCode})`,
        constellation: constCode,
        raDeg: ts.raDeg,
        decDeg: ts.decDeg,
        mag: ts.vtMag,
      });
    }
  }

  const result = baseBright
    .sort((a, b) => {
      const aOwn = a.constellation === constCode ? 0 : 1;
      const bOwn = b.constellation === constCode ? 0 : 1;
      if (aOwn !== bOwn && Math.abs(a.mag - b.mag) < 1.2) return aOwn - bOwn;
      return a.mag - b.mag;
    })
    .slice(0, 85);
  cachedWideFieldStarsMap.set(cacheKey, result);
  return result;
}

/**
 * 검증된 WCS 로 후보 카탈로그(실제 Tycho-2 / Gaia DR3 별)를 영상에 투영하여 추가 일치 별을 모으고
 * 전체 일치 쌍으로 WCS 를 다시 적합한다.
 *
 * 주의: 카탈로그에 없는 별을 WCS 역투영으로 '만들어' 기준성에 넣으면 같은 WCS 를 다시 맞추는
 * 순환 적합이 되어 RMS 가 거짓으로 작아지고, 존재하지 않는 Gaia/TYC 번호가 생긴다.
 * 따라서 실제 카탈로그에 있는 별만 사용한다. (이전 버전의 '가상 기준성 합성' 단계 제거)
 */
export function densifyVerifiedPairsWithLoosenedIndexCut(
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  calibration: AstroCalibration,
  initialPairs: { imgIdx: number; catStar: CatalogStar }[],
  candidateCatalogStars: CatalogStar[],
  _constellationCode?: string,
  _catalogMode?: 'Gaia DR3' | 'Tycho-2'
): {
  pairs: { imgIdx: number; catStar: CatalogStar }[];
  calibration: AstroCalibration;
  rmsPx: number | null;
} {
  if (detectedStars.length === 0 || initialPairs.length === 0) {
    return { pairs: initialPairs, calibration, rmsPx: null };
  }

  const diagPx = Math.hypot(imageWidth, imageHeight);
  // 검증 σ(≈1.5~2px)의 약 2배: 실제 별만 잡히도록 좁게 유지
  const snapTolPx = Math.max(3.5, Math.min(6.0, diagPx * 0.0028));
  const usedImgIndices = new Set<number>(initialPairs.map((p) => p.imgIdx));
  const usedCatIds = new Set<string>(initialPairs.map((p) => p.catStar.id));
  const enrichedPairs: { imgIdx: number; catStar: CatalogStar }[] = [...initialPairs];

  for (const cs of candidateCatalogStars) {
    if (usedCatIds.has(cs.id)) continue;
    const proj = skyCoordsToPixel(cs.raDeg, cs.decDeg, imageWidth, imageHeight, calibration);
    if (!proj) continue;
    if (proj.x < 2 || proj.x > imageWidth - 2 || proj.y < 2 || proj.y > imageHeight - 2) continue;

    let bestIdx = -1;
    let bestDist = snapTolPx;
    for (let i = 0; i < detectedStars.length; i++) {
      if (usedImgIndices.has(i)) continue;
      const d = Math.hypot(detectedStars[i].x - proj.x, detectedStars[i].y - proj.y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      usedImgIndices.add(bestIdx);
      usedCatIds.add(cs.id);
      enrichedPairs.push({ imgIdx: bestIdx, catStar: cs });
    }
  }

  const refitted =
    enrichedPairs.length >= 3
      ? fitWcsFromMatchedPairs(
          enrichedPairs.map((m) => ({
            x: detectedStars[m.imgIdx].x,
            y: detectedStars[m.imgIdx].y,
            raDeg: m.catStar.raDeg,
            decDeg: m.catStar.decDeg,
          })),
          imageWidth,
          imageHeight,
          calibration.ra,
          calibration.dec
        )
      : null;

  // 재적합이 오히려 나빠지면(이상치 유입) 원래 보정값 유지
  if (!refitted || refitted.rmsPx > Math.max(3.4, diagPx * 0.0024)) {
    const base = fitWcsFromMatchedPairs(
      initialPairs.map((m) => ({
        x: detectedStars[m.imgIdx].x,
        y: detectedStars[m.imgIdx].y,
        raDeg: m.catStar.raDeg,
        decDeg: m.catStar.decDeg,
      })),
      imageWidth,
      imageHeight,
      calibration.ra,
      calibration.dec
    );
    return {
      pairs: initialPairs,
      calibration,
      rmsPx: base ? Number(base.rmsPx.toFixed(2)) : null,
    };
  }

  return {
    pairs: enrichedPairs,
    calibration: refitted.calibration,
    rmsPx: Number(refitted.rmsPx.toFixed(2)),
  };
}

/**
 * Strictly verify and snap star annotations onto real detected stars in the image.
 * Eliminates any star annotation that falls on empty dark sky where no actual star was detected.
 */
export function verifyAndSnapAnnotationsToDetectedStars(
  rawAnnotations: AstroAnnotation[],
  detectedStars: { x: number; y: number; flux?: number; radius?: number }[],
  targetWidth: number,
  targetHeight: number,
  sourceCoordWidth?: number,
  sourceCoordHeight?: number
): AstroAnnotation[] {
  const safeRawAnnotations = Array.isArray(rawAnnotations)
    ? rawAnnotations
    : Array.isArray((rawAnnotations as any)?.annotations)
    ? (rawAnnotations as any).annotations
    : [];

  // If no stars were detected, NEVER place floating star labels on dark empty sky!
  if (!detectedStars || detectedStars.length === 0) {
    return safeRawAnnotations.filter((ann: any) => {
      const type = (ann?.type || '').toLowerCase();
      const name0 = (ann?.names?.[0] || '').toLowerCase();
      return (
        type === 'ngc' ||
        type === 'ic' ||
        type === 'messier' ||
      type === 'dso' ||
        type === 'dso' ||
        name0.startsWith('m ') ||
        name0.startsWith('ngc') ||
        name0.startsWith('ic')
      );
    });
  }

  const srcW = sourceCoordWidth && sourceCoordWidth > 0 ? sourceCoordWidth : targetWidth;
  const srcH = sourceCoordHeight && sourceCoordHeight > 0 ? sourceCoordHeight : targetHeight;
  const scaleX = targetWidth / srcW;
  const scaleY = targetHeight / srcH;

  const diagPx = Math.hypot(targetWidth, targetHeight);
  // Strict snap distance: must lie within ~7..14px of an actual detected stellar centroid
  const maxSnapDist = Math.max(6.5, Math.min(14.0, diagPx * 0.007));
  const usedDetectedIndices = new Set<number>();
  const verifiedAnnotations: AstroAnnotation[] = [];

  for (const ann of safeRawAnnotations) {
    const type = (ann.type || '').toLowerCase();
    const name0 = (ann.names?.[0] || '').toLowerCase();
    const isDso =
      type === 'ngc' ||
      type === 'ic' ||
      type === 'messier' ||
      type === 'dso' ||
      name0.startsWith('m ') ||
      name0.startsWith('ngc') ||
      name0.startsWith('ic');

    if (isDso) {
      // Keep DSO annotations (clusters, nebulae, galaxies) with coordinate scaling
      verifiedAnnotations.push({
        ...ann,
        pixelx: Number((ann.pixelx * scaleX).toFixed(1)),
        pixely: Number((ann.pixely * scaleY).toFixed(1)),
      });
      continue;
    }

    // For star annotations: MUST match a real detected stellar centroid in the image
    const scaledAnnX = ann.pixelx * scaleX;
    const scaledAnnY = ann.pixely * scaleY;
    const isSpecialNamed = Boolean(resolveSpecialNamedStarLabel(ann.names));

    let bestIdx = -1;
    let bestDist = isSpecialNamed
      ? Math.max(maxSnapDist, Math.min(36.0, diagPx * 0.022))
      : maxSnapDist;
    for (let i = 0; i < detectedStars.length; i++) {
      if (usedDetectedIndices.has(i)) continue;
      const d = Math.hypot(detectedStars[i].x - scaledAnnX, detectedStars[i].y - scaledAnnY);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      usedDetectedIndices.add(bestIdx);
      const ds = detectedStars[bestIdx];
      // Strictly snap onto real image star centroid (never empty pixels!)
      verifiedAnnotations.push({
        ...ann,
        pixelx: Number(ds.x.toFixed(1)),
        pixely: Number(ds.y.toFixed(1)),
      });
    } else if (
      isSpecialNamed &&
      scaledAnnX >= 4 &&
      scaledAnnX <= targetWidth - 4 &&
      scaledAnnY >= 4 &&
      scaledAnnY <= targetHeight - 4
    ) {
      // Never drop a specially named proper star (e.g. Garnet Star μ Cep) even if its saturated core was skipped
      verifiedAnnotations.push({
        ...ann,
        pixelx: Number(scaledAnnX.toFixed(1)),
        pixely: Number(scaledAnnY.toFixed(1)),
      });
    }
    // If no real star centroid within maxSnapDist, omit generic catalog annotation!
  }

  return verifiedAnnotations;
}

/**
 * 내장 인덱스의 실제 규모/한계등급 (데이터에서 직접 계산 — 표시용 문구를 하드코딩하지 않음)
 */
const computeLocalIndexDepth = () => {
  let tychoMax = -Infinity;
  for (const s of TYCHO2_WIDE_INDEX_DATA.stars) if (s.vtMag > tychoMax) tychoMax = s.vtMag;
  let gaiaMax = -Infinity;
  let gaiaCount = 0;
  for (const f of GAIA_DR3_DEEPSKY_INDEX_DATA.fields) {
    for (const s of f.stars) {
      gaiaCount++;
      if (s.gMag > gaiaMax) gaiaMax = s.gMag;
    }
  }
  return {
    tychoCount: TYCHO2_WIDE_INDEX_DATA.stars.length,
    tychoMaxVt: Number(tychoMax.toFixed(1)),
    gaiaFields: GAIA_DR3_DEEPSKY_INDEX_DATA.fields.length,
    gaiaCount,
    gaiaMaxG: Number(gaiaMax.toFixed(1)),
  };
};

export function describeLocalIndexFiles(extra?: string): string[] {
  const LOCAL_INDEX_DEPTH = computeLocalIndexDepth();
  const list = [
    `tycho2_wide_index.json (Tycho-2 밝은 별 ${LOCAL_INDEX_DEPTH.tychoCount}개 · 전천 · VT ≤ ${LOCAL_INDEX_DEPTH.tychoMaxVt})`,
    `gaia_dr3_deepsky_index.json (Gaia DR3 ${LOCAL_INDEX_DEPTH.gaiaCount}개 / ${LOCAL_INDEX_DEPTH.gaiaFields}개 대상 필드 · G ≤ ${LOCAL_INDEX_DEPTH.gaiaMaxG} · 필드당 최대 80개)`,
  ];
  if (extra) list.push(extra);
  return list;
}

export function localIndexDepthDesc(): string {
  const d = computeLocalIndexDepth();
  return `내장 인덱스 실제 한계: Tycho-2 VT ≤ ${d.tychoMaxVt} (전천 ${d.tychoCount}개), Gaia DR3 G ≤ ${d.gaiaMaxG} (${d.gaiaFields}개 필드만). 실시간 VizieR 타일은 G < 17.5`;
}

type EngineResult = {
  inliers: number;
  rmsPx: number | null;
  logOdds: number;
  poolCount: number;
} | null;

/**
 * 실제로 측정한 값만으로 듀얼 인덱스 텔레메트리를 구성한다. 평가하지 않은 엔진은 null.
 */
function buildMeasuredTelemetry(args: {
  selected: 'Gaia DR3' | 'Tycho-2';
  seriesLabel: string;
  gaia: EngineResult;
  tycho: EngineResult;
  finalPairs: number;
  extraIndexNote?: string;
}): DualIndexComparisonTelemetry {
  const { selected, seriesLabel, gaia, tycho, finalPairs } = args;
  return {
    selectedCatalog: selected,
    fovClass: selected === 'Gaia DR3' ? 'deep_sky' : 'wide_field',
    matchedIndexSeries: seriesLabel,
    tycho2Inliers: tycho ? tycho.inliers : null,
    tycho2RmsPx: tycho && tycho.rmsPx !== null ? Number(tycho.rmsPx.toFixed(2)) : null,
    tycho2LogOdds: tycho ? Number(tycho.logOdds.toFixed(1)) : null,
    tycho2PoolCount: tycho ? tycho.poolCount : null,
    gaiaDr3Inliers: gaia ? gaia.inliers : null,
    gaiaDr3RmsPx: gaia && gaia.rmsPx !== null ? Number(gaia.rmsPx.toFixed(2)) : null,
    gaiaDr3LogOdds: gaia ? Number(gaia.logOdds.toFixed(1)) : null,
    gaiaDr3PoolCount: gaia ? gaia.poolCount : null,
    localIndexFilesLoaded: describeLocalIndexFiles(args.extraIndexNote),
    initialPatternStars: 4,
    verificationThresholdStars: 4,
    logOddsThreshold: Number(LOG_ODDS_TO_SOLVE.toFixed(2)),
    solvingGrade: finalPairs >= 12 ? 'verified_standard' : 'sparse_field',
    magnitudeCutoffDesc: localIndexDepthDesc(),
  };
}

type BlindSolveResult = {
  calibration: AstroCalibration;
  matchedQuads: number;
  constellationCode: string;
  matchedField?: TelescopicReferenceField;
  verifiedPairs: { imgIdx: number; catStar: CatalogStar }[];
  dualIndexTelemetry: DualIndexComparisonTelemetry;
  logOdds: number;
};

type EngineCandidate = {
  calibration: AstroCalibration;
  constellationCode: string;
  matchedField?: TelescopicReferenceField;
  verifiedPairs: { imgIdx: number; catStar: CatalogStar }[];
  logOdds: number;
  rmsPx: number;
  poolCount: number;
  candidateStars: CatalogStar[];
  /** 텔레메트리에 표시할 인덱스 이름 (지정하지 않으면 기본 Gaia/Tycho 문구) */
  seriesLabel?: string;
};

function finalizeBlindResult(
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  bestGaia: EngineCandidate | null,
  bestTycho: EngineCandidate | null
): BlindSolveResult | null {
  const best =
    bestGaia && bestTycho
      ? bestGaia.logOdds >= bestTycho.logOdds
        ? bestGaia
        : bestTycho
      : bestGaia || bestTycho;
  if (!best || best.logOdds < LOG_ODDS_TO_SOLVE) return null;
  const isGaia = best === bestGaia;

  const densified = densifyVerifiedPairsWithLoosenedIndexCut(
    detectedStars,
    imageWidth,
    imageHeight,
    best.calibration,
    best.verifiedPairs,
    best.candidateStars
  );
  const finalPairs = densified.pairs;

  const engine = (c: EngineCandidate | null, isWinner: boolean): EngineResult =>
    c
      ? {
          inliers: isWinner ? finalPairs.length : c.verifiedPairs.length,
          rmsPx: isWinner ? densified.rmsPx : c.rmsPx,
          logOdds: c.logOdds,
          poolCount: c.poolCount,
        }
      : null;

  return {
    calibration: densified.calibration,
    // 실제로 검증에 쓰인 별 쌍 수 (quad 개수를 부풀려 계산하지 않음)
    matchedQuads: finalPairs.length,
    constellationCode: best.constellationCode,
    matchedField: best.matchedField
      ? { ...best.matchedField, stars: finalPairs.map((p) => p.catStar) }
      : undefined,
    verifiedPairs: finalPairs,
    logOdds: best.logOdds,
    dualIndexTelemetry: buildMeasuredTelemetry({
      selected: isGaia ? 'Gaia DR3' : 'Tycho-2',
      seriesLabel:
        best.seriesLabel ??
        (isGaia
          ? `Gaia DR3 내장 필드 인덱스 (I/355/gaiadr3 · ${best.matchedField?.nameKo || best.constellationCode})`
          : `Tycho-2 밝은 별 인덱스 (I/259/tyc2 · ${best.constellationCode} 영역)`),
      gaia: engine(bestGaia, isGaia),
      tycho: engine(bestTycho, !isGaia),
      finalPairs: finalPairs.length,
    }),
  };
}

/** 배포된 빌드(커밋) 표시 — 실패 안내에 넣어 어떤 버전이 돌았는지 알 수 있게 한다 */
declare const __APP_BUILD__: string | undefined;
const APP_BUILD = typeof __APP_BUILD__ !== 'undefined' && __APP_BUILD__ ? __APP_BUILD__ : 'dev';

/** 마지막 전천 인덱스 시도 기록 (실패 안내용) */
let lastAllSkyAttempt: { ran: boolean; ms: number; wallMs?: number; hinted?: boolean; found?: boolean; note?: string } | null = null;

/**
 * 전천 quad 해시 인덱스(public/catalogs/index/allsky)로 풀이 → EngineCandidate
 */
async function tryUltraWide(
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  opts: { pixscaleRange?: [number, number] } = {}
): Promise<EngineCandidate | null> {
  const idx = getLoadedAllSkyIndex() ?? (await loadAllSkyIndex());
  if (!idx) return null;
  const r = await solveUltraWideField(idx, detectedStars, imageWidth, imageHeight, opts);
  if (!r) return null;
  const constCode = identifyConstellations([], [], r.calibration.ra, r.calibration.dec, [])[0]?.code || '';
  const pool = r.referencePool.map((c) => ({ ...c, constellation: constCode }));
  return {
    calibration: r.calibration,
    constellationCode: constCode,
    verifiedPairs: r.matchedPairs.map((p) => ({ ...p, catStar: { ...p.catStar, constellation: constCode } })),
    logOdds: r.logOdds,
    rmsPx: r.rmsPx,
    poolCount: pool.length,
    candidateStars: pool,
    seriesLabel: `초광각 밝은 별 삼각형 인덱스 (${idx.meta.source} · 4.4등보다 밝은 별)`,
  };
}

async function tryAllSkyIndex(
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  opts: {
    pixscaleRange?: [number, number];
    center?: { raDeg: number; decDeg: number; radiusDeg: number; maxRadiusDeg?: number };
  } = {}
): Promise<EngineCandidate | null> {
  const idx = getLoadedAllSkyIndex() ?? (await loadAllSkyIndex());
  if (!idx) {
    lastAllSkyAttempt = { ran: false, ms: 0, note: `전천 인덱스를 쓰지 못함: ${getAllSkyLoadError() ?? '이유 모름'}` };
    return null;
  }
  const tA = computeClockMs();
  const tWall = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const r = await solveWithAllSkyIndex(idx, detectedStars, imageWidth, imageHeight, opts);
  lastAllSkyAttempt = {
    ran: true,
    ms: Math.round(computeClockMs() - tA),
    wallMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tWall),
    hinted: Boolean(opts.center),
    found: Boolean(r),
  };
  if (!r) return null;
  const constCode = identifyConstellations([], [], r.calibration.ra, r.calibration.dec, [])[0]?.code || '';
  const pool = r.referencePool.map((c) => ({ ...c, constellation: constCode }));
  return {
    calibration: r.calibration,
    constellationCode: constCode,
    verifiedPairs: r.matchedPairs.map((p) => ({ ...p, catStar: { ...p.catStar, constellation: constCode } })),
    logOdds: r.logOdds,
    rmsPx: r.rmsPx,
    poolCount: pool.length,
    candidateStars: pool,
    seriesLabel: `전천 quad 인덱스 (${idx.meta.source} · 별 ${idx.meta.starCount.toLocaleString()}개 / quad ${idx.meta.quadCount.toLocaleString()}개${
      r.searchRingDeg !== undefined ? ` · 힌트 반경 ${r.searchRingDeg}° 안에서 찾음` : ''
    })`,
  };
}

/**
 * 전천 블라인드 솔버 (비동기, 약 8ms 마다 브라우저에 제어 양보)
 *  A. Gaia DR3 내장 필드(44개 + 사용자 캐시 타일) — 좁은 화각
 *  B. Tycho-2 밝은 별 — 별자리 중심별 넓은 화각
 * 모든 가설은 verify.c 방식 log-odds ≥ ln(1e9) 일 때만 채택한다.
 */
export async function runBlindGeometricQuadSolveAsync(
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  preferredConstellationCode?: string,
  opts: { pixscaleRange?: [number, number]; useAllSkyIndex?: boolean } = {}
): Promise<BlindSolveResult | null> {
  await ensureSolverCatalogsLoaded();
  let bestGaia: EngineCandidate | null = null;
  let bestTycho: EngineCandidate | null = null;

  const customGaiaFields: TelescopicReferenceField[] = getCustomCachedGaiaFields().map((cf) => ({
    id: cf.fieldId,
    nameKo: cf.nameKo,
    nameEn: cf.nameEn,
    constellation: cf.constellation,
    centerRaDeg: cf.centerRaDeg,
    centerDecDeg: cf.centerDecDeg,
    defaultRadiusDeg: cf.radiusDeg,
    keywords: [cf.nameKo, cf.nameEn],
    stars: cf.stars.map((gs) => ({
      id: `gaia_${gs.sourceId}`,
      nameKo: gs.gaiaDesignation,
      nameEn: gs.gaiaDesignation,
      bayer: `${gs.gaiaDesignation} (${cf.constellation})`,
      constellation: cf.constellation,
      raDeg: gs.raDeg,
      decDeg: gs.decDeg,
      mag: gs.gMag,
    })),
  }));

  const allDeepSkyFields = [...getAllDsoSurroundingReferenceFields(), ...customGaiaFields];

  // INDEX ENGINE A: Gaia DR3 deep-sky fields (< ~2.5° FOV)
  for (const field of allDeepSkyFields) {
    if (preferredConstellationCode && field.constellation !== preferredConstellationCode) {
      continue;
    }
    await yieldToBrowserIfNeeded(8);
    const gaiaEnrichedStars = getGaiaDr3EnrichedFieldStars(field);
    const verified = verifyAndFitFieldRansac(
      detectedStars,
      imageWidth,
      imageHeight,
      field.centerRaDeg,
      field.centerDecDeg,
      gaiaEnrichedStars,
      field.defaultRadiusDeg
    );

    if (verified && verified.rmsPx <= 3.2) {
      if (!bestGaia || verified.logOdds > bestGaia.logOdds) {
        bestGaia = {
          calibration: verified.calibration,
          constellationCode: field.constellation,
          matchedField: { ...field, stars: gaiaEnrichedStars },
          verifiedPairs: verified.matchedPairs,
          logOdds: verified.logOdds,
          rmsPx: verified.rmsPx,
          poolCount: gaiaEnrichedStars.length,
          candidateStars: gaiaEnrichedStars,
        };
        // 매우 확실한 해(K > e^200)를 찾으면 나머지 필드 탐색 생략
        if (verified.logOdds > 200 && verified.inliersCount >= 15) break;
      }
    }
  }

  // INDEX ENGINE B: Tycho-2 bright-star wide-field index (≈ 7° ~ 40° FOV)
  if (!bestGaia || bestGaia.logOdds < LOG_ODDS_TO_SOLVE * 3) {
    for (const fig of CONSTELLATION_FIGURES) {
      if (preferredConstellationCode && fig.code !== preferredConstellationCode) {
        continue;
      }
      await yieldToBrowserIfNeeded(8);

      const tychoEnrichedStars = getTycho2EnrichedWideStars(
        fig.centerRaDeg,
        fig.centerDecDeg,
        22.0,
        fig.code
      );
      if (tychoEnrichedStars.length < 4) continue;

      const verified = verifyAndFitFieldRansac(
        detectedStars,
        imageWidth,
        imageHeight,
        fig.centerRaDeg,
        fig.centerDecDeg,
        tychoEnrichedStars,
        14.0
      );

      if (
        verified &&
        verified.inliersCount >= 6 &&
        verified.rmsPx <= 2.6 &&
        verified.calibration.radius >= 3.5
      ) {
        if (!bestTycho || verified.logOdds > bestTycho.logOdds) {
          bestTycho = {
            calibration: verified.calibration,
            constellationCode: fig.code,
            verifiedPairs: verified.matchedPairs,
            logOdds: verified.logOdds,
            rmsPx: verified.rmsPx,
            poolCount: tychoEnrichedStars.length,
            candidateStars: tychoEnrichedStars,
          };
        }
      }
    }
  }

  // INDEX ENGINE W: 초광각(약 25° ~ 90°) — 밝은 별 삼각형 해시 (보통 0.5초 안).
  // 위 엔진에서 '확실한' 해가 없으면 전천 quad 탐색(최대 10초)보다 먼저 시도한다. 확실히 풀리면 A2 는 건너뛴다.
  const bestSoFar = Math.max(bestGaia?.logOdds ?? -Infinity, bestTycho?.logOdds ?? -Infinity);
  if (!preferredConstellationCode && opts.useAllSkyIndex !== false && bestSoFar < LOG_ODDS_TO_SOLVE * 3) {
    const wide = await tryUltraWide(detectedStars, imageWidth, imageHeight, { pixscaleRange: opts.pixscaleRange });
    if (wide && wide.logOdds > bestSoFar) {
      bestGaia = wide;
      bestTycho = null;
    }
  }


  // INDEX ENGINE A2: 전천 quad 해시 인덱스 (내장 필드 밖의 하늘, 화각 약 0.8° 이상)
  // 내장 필드에서 '확실한' 해(log-odds ≥ 기준×3)를 못 찾았으면 언제나 시도한다.
  // (예전에는 약한 후보가 하나라도 있으면 건너뛰어, 그 후보가 이후 검증에서 떨어지면 아무 해도 남지 않았다)
  const fieldBest = Math.max(bestGaia?.logOdds ?? -Infinity, bestTycho?.logOdds ?? -Infinity);
  if (!preferredConstellationCode && opts.useAllSkyIndex !== false && fieldBest < LOG_ODDS_TO_SOLVE * 3) {
    const allSky = await tryAllSkyIndex(detectedStars, imageWidth, imageHeight, {
      pixscaleRange: opts.pixscaleRange,
    });
    if (allSky && (!bestGaia || allSky.logOdds > bestGaia.logOdds)) bestGaia = allSky;
  }

  await yieldToBrowserIfNeeded(8);
  return finalizeBlindResult(detectedStars, imageWidth, imageHeight, bestGaia, bestTycho);
}

/**
 * Synchronous wrapper kept for backward compatibility (Gaia DR3 내장 필드만 탐색)
 */
export function runBlindGeometricQuadSolve(
  detectedStars: DetectedStarXY[],
  imageWidth: number,
  imageHeight: number,
  preferredConstellationCode?: string
): BlindSolveResult | null {
  let bestGaia: EngineCandidate | null = null;
  for (const field of getAllDsoSurroundingReferenceFields()) {
    if (preferredConstellationCode && field.constellation !== preferredConstellationCode) continue;
    const gaiaEnrichedStars = getGaiaDr3EnrichedFieldStars(field);
    const verified = verifyAndFitFieldRansac(
      detectedStars,
      imageWidth,
      imageHeight,
      field.centerRaDeg,
      field.centerDecDeg,
      gaiaEnrichedStars,
      field.defaultRadiusDeg
    );
    if (verified && verified.rmsPx <= 3.2 && (!bestGaia || verified.logOdds > bestGaia.logOdds)) {
      bestGaia = {
        calibration: verified.calibration,
        constellationCode: field.constellation,
        matchedField: { ...field, stars: gaiaEnrichedStars },
        verifiedPairs: verified.matchedPairs,
        logOdds: verified.logOdds,
        rmsPx: verified.rmsPx,
        poolCount: gaiaEnrichedStars.length,
        candidateStars: gaiaEnrichedStars,
      };
    }
  }
  return finalizeBlindResult(detectedStars, imageWidth, imageHeight, bestGaia, null);
}

/**
 * Synthesize an Astrometry-style Annotated Overlay Image DataURL on the client canvas
 */
function renderLocalAnnotatedPlateDataUrl(
  baseDataUrl: string,
  width: number,
  height: number,
  annotations: AstroAnnotation[],
  calibration: AstroCalibration,
  constellations: { code: string; nameKo: string; nameEn: string }[],
  detectedStars?: DetectedStarXY[]
): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const maxDim = 1280;
      const scale = Math.min(1, maxDim / Math.max(width, height));
      const cw = Math.round(width * scale);
      const ch = Math.round(height * scale);
      canvas.width = cw;
      canvas.height = ch;

      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(baseDataUrl);
        return;
      }

      ctx.drawImage(img, 0, 0, cw, ch);

      // 1. Draw Astrometry.net red circles around ALL detected stars (authentic simplexy extraction rendering)
      if (detectedStars && detectedStars.length > 0) {
        ctx.save();
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.95)';
        ctx.lineWidth = 1.6;
        for (const ds of detectedStars) {
          const sx = ds.x * scale;
          const sy = ds.y * scale;
          const r = Math.max(3.5, Math.min(13, (ds.radius || 2) * 2.2 * scale));
          ctx.beginPath();
          ctx.arc(sx, sy, r, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 2. Draw constellation & field asterism lines in classic Astrometry cyan/sky
      ctx.save();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
      ctx.lineWidth = 1.8;
      ctx.setLineDash([6, 4]);
      const imageConstLines = getConstellationLinesForImage(
        annotations,
        constellations.map((c, idx) => ({
          code: c.code,
          nameKo: c.nameKo,
          nameEn: c.nameEn,
          genitive: c.nameEn,
          family: 'Celestial',
          brightestStar: '',
          isPrimary: idx === 0,
          starsCountInField: 100,
        })),
        calibration,
        width,
        height
      );
      if (imageConstLines.length > 0) {
        for (const l of imageConstLines) {
          ctx.beginPath();
          ctx.moveTo(l.x1 * scale, l.y1 * scale);
          ctx.lineTo(l.x2 * scale, l.y2 * scale);
          ctx.stroke();
        }
      }
      ctx.restore();

      // 3. Draw green circles and labels for catalog stars & DSOs (up to 60 matched reference stars)
      ctx.font = 'bold 12px monospace';
      annotations.slice(0, 60).forEach((ann, idx) => {
        const ax = ann.pixelx * scale;
        const ay = ann.pixely * scale;
        const r = Math.max(7, (ann.radius || 10) * scale);
        const isDso = ann.type === 'ngc' || ann.type === 'messier' || ann.type === 'ic' || ann.type === 'dso';

        ctx.beginPath();
        if (isDso && ann.ellipse) {
          ctx.ellipse(
            ax,
            ay,
            Math.max(4, ann.ellipse.rx * scale),
            Math.max(4, ann.ellipse.ry * scale),
            (ann.ellipse.angleDeg * Math.PI) / 180,
            0,
            Math.PI * 2
          );
        } else ctx.arc(ax, ay, r, 0, Math.PI * 2);
        ctx.strokeStyle = isDso ? '#facc15' : '#4ade80';
        ctx.lineWidth = isDso ? 2 : 1.5;
        ctx.stroke();

        // Draw text labels for DSOs and top 28 brightest stars to avoid clutter while showing all 30+ green reference circles
        const label = ann.label || ann.names[0];
        if (label && (isDso || idx < 28)) {
          ctx.fillStyle = 'rgba(2, 6, 23, 0.78)';
          const tw = ctx.measureText(label).width;
          // 큰 천체는 윤곽 밖이 아니라 중심 옆에, 그리고 사진 안쪽으로 붙여서 표시
          const off = Math.min(r, 24) + 4;
          const lx = Math.max(4, Math.min(canvas.width - tw - 12, ax + off));
          const ly = Math.max(12, Math.min(canvas.height - 12, ay));
          ctx.fillRect(lx, ly - 9, tw + 8, 18);
          ctx.fillStyle = isDso ? '#fde047' : '#86efac';
          ctx.fillText(label, lx + 4, ly + 4);
        }
      });

      // Top-left stamp
      const titleText =
        constellations.length > 0
          ? `LOCAL SOLVER | ${constellations[0].nameKo} (${constellations[0].nameEn})`
          : 'LOCAL ASTROMETRY.NET ENGINE';
      ctx.fillStyle = 'rgba(2, 6, 23, 0.82)';
      ctx.fillRect(12, 12, 360, 28);
      ctx.strokeStyle = '#38bdf8';
      ctx.strokeRect(12, 12, 360, 28);
      ctx.fillStyle = '#e0f2fe';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText(titleText, 22, 30);

      resolve(canvas.toDataURL('image/jpeg', 0.9));
    };
    img.onerror = () => resolve(baseDataUrl);
    img.src = baseDataUrl;
  });
}

/**
 * Main Entry Point: Solve an Astronomical Image Directly in the Browser (Zero External API)
 */
export async function solvePlateLocallyInBrowser(
  imageSource: File | string,
  options: LocalSolveOptions = {}
): Promise<SolvedAstroData> {
  const {
    targetHint = '',
    fovHintDeg,
    filename = '',
    calibrationHint,
    existingAnnotations,
    existingObjectsInField,
    onProgress,
  } = options;

  // 목록·인덱스(public/catalogs)를 별 검출과 동시에 내려받기 시작
  const catalogsReady = ensureSolverCatalogsLoaded();
  // 천체·항성 이름 목록 (주석·이름 힌트용, 실패해도 솔빙은 계속)
  const objectCatalogsReady = ensureObjectCatalogs().catch(() => false);
  // 88개 별자리 선 (결과 오버레이용, 실패해도 내장 31개로 계속)
  void loadConstellationFigures();

  // Step 1: Run 7-Stage Nebula-Resistant Point-Source Star Extraction (image2xy + White Top-Hat + 2D Mesh + FWHM/Ellipticity Filter)
  onProgress?.({
    step: 'image2xy',
    message:
      '[1~5단계] 그레이스케일/핫픽셀 제거 → White Top-Hat 성운 제거 → 2D Mesh 국소 배경 차감 → 모멘트 및 FWHM/비원형도(a/b) 필터링 중...',
    progressPct: 20,
  });

  const extracted = await extractStarsImage2XY(imageSource);
  if (!(await catalogsReady)) {
    throw new Error('천체 목록·인덱스(catalogs/)를 불러오지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.');
  }
  const { stars: detectedStars, width, height, dataUrl, pipelineTelemetry, originalWidth, originalHeight } = extracted;
  const rejectedCount =
    (pipelineTelemetry?.rejectedFwhmBlobs || 0) +
    (pipelineTelemetry?.rejectedElongatedFilaments || 0);

  onProgress?.({
    step: 'quad_hash',
    message: `성운/가짜별 ${rejectedCount}개 제거 완료 → 정제된 점상 항성 ${detectedStars.length}개(상위 ${
      pipelineTelemetry?.quadBuildingTopK || Math.min(80, detectedStars.length)
    }개) Quad 패턴 생성 및 내장 인덱스(Tycho-2 / Gaia DR3) 대조 중...`,
    progressPct: 50,
    detectedStarsCount: detectedStars.length,
  });

  await new Promise((r) => setTimeout(r, 160));

  // Step 2: Check if user hint, filename, or calibrationHint identifies target sky region, then run Dual-Index Bayesian Quad Solver
  const combinedHint = `${targetHint} ${filename}`.trim();
  let hintedRegion = resolveSkyRegionFromHint(combinedHint);

  // 좌표 힌트 (우선순위: 옵션으로 받은 RA/Dec > 힌트 문자열의 좌표 > FITS 헤더)
  const fitsHint = extracted.fitsHint;
  const diagOrigPx = Math.hypot(originalWidth || width, originalHeight || height);
  const radiusFromScale = (pixscaleArcsec?: number) =>
    pixscaleArcsec && pixscaleArcsec > 0 ? (pixscaleArcsec * diagOrigPx) / 2 / 3600 : undefined;
  const textCoord = parseCoordinateHint(targetHint);
  const coordHint =
    typeof options.raHintDeg === 'number' && typeof options.decHintDeg === 'number'
      ? { raDeg: options.raHintDeg, decDeg: options.decHintDeg, source: '지향 좌표 힌트' }
      : textCoord
      ? { ...textCoord, source: '입력한 좌표' }
      : fitsHint?.raDeg !== undefined && fitsHint?.decDeg !== undefined
      ? { raDeg: fitsHint.raDeg, decDeg: fitsHint.decDeg, source: `FITS 헤더 (${fitsHint.source.join(', ')})` }
      : null;
  if (coordHint) {
    const r =
      (fovHintDeg ? fovHintDeg / 2 : undefined) ?? radiusFromScale(fitsHint?.pixscaleArcsec) ?? 1.5;
    hintedRegion = regionFromCoordinates(
      coordHint.raDeg,
      coordHint.decDeg,
      r,
      fitsHint?.objectName || targetHint || `RA ${coordHint.raDeg.toFixed(2)}° Dec ${coordHint.decDeg.toFixed(2)}°`
    );
    onProgress?.({
      step: 'quad_hash',
      message: `${coordHint.source}: RA ${coordHint.raDeg.toFixed(3)}°, Dec ${coordHint.decDeg.toFixed(3)}° 주변을 우선 탐색합니다.`,
      progressPct: 52,
      detectedStarsCount: detectedStars.length,
    });
  } else if (!hintedRegion && fitsHint?.objectName) {
    hintedRegion = resolveSkyRegionFromHint(fitsHint.objectName);
  }
  // 내장 대표 목록에 없는 이름은 전체 천체·항성 목록에서 찾는다 (NGC/IC/Caldwell/Sharpless/별 이름 등)
  if (!hintedRegion && !coordHint) {
    const nameQuery = (targetHint || fitsHint?.objectName || '').trim();
    if (nameQuery) {
      await objectCatalogsReady;
      const found = resolveObjectName(nameQuery);
      if (found) {
        hintedRegion = regionFromCoordinates(found.raDeg, found.decDeg, Math.max(found.radiusDeg, fovHintDeg ? fovHintDeg / 2 : 1.5), found.label);
      }
    }
  }

  // 픽셀 스케일 사전정보 (FITS 헤더의 초점거리·픽셀크기 등) → 처리 영상 기준으로 환산, ±25%
  const pixscaleRange: [number, number] | undefined =
    fitsHint?.pixscaleArcsec && fitsHint.pixscaleArcsec > 0
      ? (() => {
          const ps = (fitsHint.pixscaleArcsec * (originalWidth || width)) / width;
          return [ps * 0.75, ps * 1.25] as [number, number];
        })()
      : undefined;

  // If re-analyzing a photo with known calibrationHint, check if any telescopic reference field matches its coordinates
  if (
    !hintedRegion?.telescopicField &&
    calibrationHint &&
    typeof calibrationHint.ra === 'number' &&
    typeof calibrationHint.dec === 'number' &&
    (calibrationHint.ra !== 0 || calibrationHint.dec !== 0)
  ) {
    let bestField: TelescopicReferenceField | undefined;
    let bestSep = Math.max(1.8, (calibrationHint.radius || 1.2) * 1.4);
    for (const tf of getAllDsoSurroundingReferenceFields()) {
      const sep = angularSeparation(calibrationHint.ra, calibrationHint.dec, tf.centerRaDeg, tf.centerDecDeg);
      if (sep < bestSep) {
        bestSep = sep;
        bestField = tf;
      }
    }
    if (bestField) {
      hintedRegion = {
        raDeg: bestField.centerRaDeg,
        decDeg: bestField.centerDecDeg,
        radiusDeg: bestField.defaultRadiusDeg,
        matchedLabel: bestField.nameKo,
        constellationCode: bestField.constellation,
        telescopicField: bestField,
      };
    } else if (!hintedRegion) {
      const matchedConsts = identifyConstellations(
        existingObjectsInField || [],
        existingObjectsInField || [],
        calibrationHint.ra,
        calibrationHint.dec,
        existingAnnotations || []
      );
      const constCode = matchedConsts[0]?.code || '';
      hintedRegion = {
        raDeg: calibrationHint.ra,
        decDeg: calibrationHint.dec,
        radiusDeg: calibrationHint.radius || 1.23,
        matchedLabel: targetHint || existingObjectsInField?.[0] || matchedConsts[0]?.nameKo || '심우주 천체 영역',
        constellationCode: constCode,
      };
    }
  }

  let calibration: AstroCalibration | null = null;
  let matchedQuadsCount = 0;
  let matchedField: TelescopicReferenceField | undefined = hintedRegion?.telescopicField;
  let verifiedPairs: { imgIdx: number; catStar: CatalogStar }[] = [];
  let dualIndexTelemetry: DualIndexComparisonTelemetry | undefined;
  let finalLogOdds: number | null = null;
  let finalRmsPx: number | null = null;
  let solveSource: NonNullable<DualIndexComparisonTelemetry['solveSource']> = 'blind';
  let blindAttempted = false;

  const adoptBlind = (b: BlindSolveResult, source: typeof solveSource) => {
    calibration = b.calibration;
    matchedQuadsCount = b.matchedQuads;
    matchedField = b.matchedField;
    verifiedPairs = b.verifiedPairs;
    finalLogOdds = b.logOdds;
    finalRmsPx =
      b.dualIndexTelemetry.selectedCatalog === 'Gaia DR3'
        ? b.dualIndexTelemetry.gaiaDr3RmsPx
        : b.dualIndexTelemetry.tycho2RmsPx;
    solveSource = source;
    dualIndexTelemetry = { ...b.dualIndexTelemetry, solveSource: source };
  };

  if (hintedRegion?.telescopicField) {
    const tf = hintedRegion.telescopicField;
    const gaiaEnrichedStars = getGaiaDr3EnrichedFieldStars(tf);
    const tychoWideStars = getTycho2EnrichedWideStars(
      tf.centerRaDeg,
      tf.centerDecDeg,
      Math.max(4.0, tf.defaultRadiusDeg * 4),
      tf.constellation
    );

    const verifiedGaia = verifyAndFitFieldRansac(
      detectedStars,
      width,
      height,
      tf.centerRaDeg,
      tf.centerDecDeg,
      gaiaEnrichedStars,
      fovHintDeg ? fovHintDeg / 2 : tf.defaultRadiusDeg
    );

    const verifiedTycho = verifyAndFitFieldRansac(
      detectedStars,
      width,
      height,
      tf.centerRaDeg,
      tf.centerDecDeg,
      tychoWideStars,
      fovHintDeg ? fovHintDeg / 2 : Math.max(3.5, tf.defaultRadiusDeg * 3)
    );

    const verified =
      verifiedGaia && verifiedTycho
        ? verifiedGaia.logOdds >= verifiedTycho.logOdds
          ? verifiedGaia
          : verifiedTycho
        : verifiedGaia || verifiedTycho;

    // 힌트 필드의 해가 약하면 전천 블라인드 솔빙도 수행하여 log-odds 로 비교.
    // 해가 아예 없으면(사진이 내장 필드보다 넓을 때 등) 여기서 전천 탐색을 하지 않고, 아래에서
    // 힌트 좌표 주변 전천 인덱스 탐색을 먼저 한 뒤 그래도 없을 때만 전천 블라인드로 간다.
    const blindCandidate =
      verified && verified.logOdds < LOG_ODDS_TO_SOLVE * 3
        ? await runBlindGeometricQuadSolveAsync(detectedStars, width, height, undefined, { pixscaleRange })
        : null;
    if (verified) blindAttempted = true;

    if (blindCandidate && (!verified || blindCandidate.logOdds > verified.logOdds)) {
      adoptBlind(blindCandidate, 'blind');
    } else if (verified) {
      const isGaiaWin = verified === verifiedGaia;
      const densified = densifyVerifiedPairsWithLoosenedIndexCut(
        detectedStars,
        width,
        height,
        verified.calibration,
        verified.matchedPairs,
        isGaiaWin ? gaiaEnrichedStars : tychoWideStars
      );
      calibration = densified.calibration;
      verifiedPairs = densified.pairs;
      matchedQuadsCount = verifiedPairs.length;
      matchedField = { ...tf, stars: verifiedPairs.map((p) => p.catStar) };
      finalLogOdds = verified.logOdds;
      finalRmsPx = densified.rmsPx;
      solveSource = 'hinted_field';
      const asEngine = (v: typeof verifiedGaia, pool: number, isWinner: boolean): EngineResult =>
        v
          ? {
              inliers: isWinner ? verifiedPairs.length : v.inliersCount,
              rmsPx: isWinner ? densified.rmsPx : v.rmsPx,
              logOdds: v.logOdds,
              poolCount: pool,
            }
          : null;
      dualIndexTelemetry = {
        ...buildMeasuredTelemetry({
          selected: isGaiaWin ? 'Gaia DR3' : 'Tycho-2',
          seriesLabel: isGaiaWin
            ? `Gaia DR3 내장 필드 인덱스 (I/355/gaiadr3 · ${tf.nameKo})`
            : `Tycho-2 밝은 별 인덱스 (I/259/tyc2 · ${tf.constellation} 영역)`,
          gaia: asEngine(verifiedGaia, gaiaEnrichedStars.length, isGaiaWin),
          tycho: asEngine(verifiedTycho, tychoWideStars.length, !isGaiaWin),
          finalPairs: verifiedPairs.length,
        }),
        solveSource,
      };
    }
  }
  // 내장 기준 필드가 있어도(예: M81 필드 반경 1.2°) 사진 화각이 그보다 넓으면 위 검증이 실패한다.
  // 그때 곧바로 전천 블라인드 탐색으로 넘어가지 말고, 힌트 좌표 주변부터 전천 인덱스로 찾는다.
  if (!calibration && hintedRegion) {
    // 1) 전천 quad 인덱스로 힌트 좌표 주변만 탐색 (오프라인, 빠름)
    const nearCenter = {
      raDeg: hintedRegion.raDeg,
      decDeg: hintedRegion.decDeg,
      radiusDeg: Math.max(3, hintedRegion.radiusDeg * 3),
      maxRadiusDeg: 24,
    };
    let allSkyNear = await tryAllSkyIndex(detectedStars, width, height, {
      pixscaleRange,
      // ASTAP 의 사각 나선 탐색처럼 힌트 주변부터 3° → 6° → 12° → 24° 로 넓힌다
      center: nearCenter,
    });
    // 헤더의 초점거리·화소 크기가 틀렸을 수도 있으니(리듀서·비닝·잘못 기록된 값), 축척 제한 없이 한 번 더
    if (!allSkyNear && pixscaleRange) {
      allSkyNear = await tryAllSkyIndex(detectedStars, width, height, { center: nearCenter });
    }
    if (allSkyNear) {
      const b = finalizeBlindResult(detectedStars, width, height, allSkyNear, null);
      if (b) adoptBlind(b, 'hinted_field');
    }
  }
  if (!calibration && hintedRegion && !hintedRegion.telescopicField) {
    // 2) 힌트 좌표 주변 Gaia DR3 타일을 VizieR 에서 실시간으로 받아 검증 (네트워크 필요)
    try {
      const liveTile = await downloadLiveDualIndexTileFromVizier(
        hintedRegion.raDeg,
        hintedRegion.decDeg,
        Math.min(1.6, Math.max(0.6, hintedRegion.radiusDeg)),
        hintedRegion.matchedLabel,
        hintedRegion.constellationCode || 'Sky'
      );
      if (liveTile.gaiaStars.length >= 4) {
        const liveCatStars: CatalogStar[] = liveTile.gaiaStars.map((gs) => ({
          id: `gaia_${gs.sourceId}`,
          nameKo: gs.gaiaDesignation,
          nameEn: gs.gaiaDesignation,
          bayer: `${gs.gaiaDesignation} (${hintedRegion.constellationCode || 'ICRS'})`,
          constellation: hintedRegion.constellationCode || '',
          raDeg: gs.raDeg,
          decDeg: gs.decDeg,
          mag: gs.gMag,
        }));
        await yieldToBrowserIfNeeded(8);
        const verifiedLive = verifyAndFitFieldRansac(
          detectedStars,
          width,
          height,
          hintedRegion.raDeg,
          hintedRegion.decDeg,
          liveCatStars,
          Math.min(1.8, Math.max(0.6, hintedRegion.radiusDeg))
        );
        if (verifiedLive) {
          const densifiedLive = densifyVerifiedPairsWithLoosenedIndexCut(
            detectedStars,
            width,
            height,
            verifiedLive.calibration,
            verifiedLive.matchedPairs,
            liveCatStars
          );
          calibration = densifiedLive.calibration;
          verifiedPairs = densifiedLive.pairs;
          matchedQuadsCount = verifiedPairs.length;
          finalLogOdds = verifiedLive.logOdds;
          finalRmsPx = densifiedLive.rmsPx;
          solveSource = 'live_vizier';
          matchedField = {
            id: liveTile.fieldEntry.fieldId,
            nameKo: hintedRegion.matchedLabel,
            nameEn: liveTile.fieldEntry.nameEn,
            constellation: hintedRegion.constellationCode || '',
            centerRaDeg: hintedRegion.raDeg,
            centerDecDeg: hintedRegion.decDeg,
            defaultRadiusDeg: liveTile.fieldEntry.radiusDeg,
            keywords: [hintedRegion.matchedLabel],
            stars: verifiedPairs.map((p) => p.catStar),
          };
          dualIndexTelemetry = {
            ...buildMeasuredTelemetry({
              selected: 'Gaia DR3',
              seriesLabel: 'Gaia DR3 실시간 VizieR 타일 (I/355/gaiadr3 · G < 17.5)',
              gaia: {
                inliers: verifiedPairs.length,
                rmsPx: densifiedLive.rmsPx,
                logOdds: verifiedLive.logOdds,
                poolCount: liveCatStars.length,
              },
              tycho: null,
              finalPairs: verifiedPairs.length,
              extraIndexNote: `VizieR 실시간 타일 (Gaia DR3 ${liveCatStars.length}개 · epoch J2016.0)`,
            }),
            solveSource,
          };
        }
      }
    } catch {
      // 네트워크 오류 시 내장 인덱스로 계속 진행
    }

    if (!calibration) {
      const blindInConst = await runBlindGeometricQuadSolveAsync(
        detectedStars,
        width,
        height,
        hintedRegion.constellationCode,
        { pixscaleRange }
      );
      // 힌트 별자리 안에서 '확실한' 해가 아니면 하늘 전체(전천 인덱스 포함)도 찾아 더 나은 쪽을 쓴다
      const blindAll =
        !blindInConst || blindInConst.logOdds < LOG_ODDS_TO_SOLVE * 3
          ? await runBlindGeometricQuadSolveAsync(detectedStars, width, height, undefined, { pixscaleRange })
          : null;
      const blind =
        blindInConst && blindAll ? (blindAll.logOdds > blindInConst.logOdds ? blindAll : blindInConst) : blindInConst ?? blindAll;
      if (blind) adoptBlind(blind, 'blind');
    }
  } else if (!calibration && !blindAttempted) {
    // 순수 전천 블라인드 솔빙 (힌트가 없거나, 힌트 필드에서 풀리지 않은 경우)
    const blindResult = await runBlindGeometricQuadSolveAsync(detectedStars, width, height, undefined, { pixscaleRange });
    if (blindResult) adoptBlind(blindResult, 'blind');
  }

  // Server-assisted solve: 검출 별 (x, y, flux) 로 합성 영상을 만들어 nova.astrometry.net 에서 풀이 (서버 실행 시에만)
  let assistedExtraAnnotations: AstroAnnotation[] = [];
  let assistedExtraObjects: string[] = [];

  if (!calibration && typeof fetch !== 'undefined') {
    try {
      onProgress?.({
        step: 'wcs_fit',
        message: '내장 인덱스로 해를 찾지 못해 서버(nova.astrometry.net) 보조 솔빙을 시도하는 중...',
        progressPct: 68,
        detectedStarsCount: detectedStars.length,
      });
      const assistRes = await fetch('/api/astrometry/assist-local-solve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename,
          width,
          height,
          existingJobId: options.existingJobId,
          calibrationHint,
          detectedStars: detectedStars.slice(0, 80).map((s) => ({
            x: Number(s.x.toFixed(2)),
            y: Number(s.y.toFixed(2)),
            flux: Number(s.flux.toFixed(1)),
          })),
        }),
      });
      if (assistRes.ok) {
        const assistData = await assistRes.json();
        if (
          assistData?.calibration &&
          Array.isArray(assistData?.referenceStars) &&
          assistData.referenceStars.length >= 3
        ) {
          if (Array.isArray(assistData.annotations)) {
            assistedExtraAnnotations = assistData.annotations;
          }
          if (Array.isArray(assistData.objectsInField)) {
            assistedExtraObjects = assistData.objectsInField;
          }
          const resolvedAssistConst =
            assistData.constellation ||
            identifyConstellations(
              assistData.objectsInField || [],
              assistData.objectsInField || [],
              assistData.calibration.ra,
              assistData.calibration.dec,
              assistData.annotations || []
            )[0]?.code ||
            '';
          const refField: TelescopicReferenceField = {
            id: assistData.fieldId || 'assisted_field',
            nameKo: assistData.nameKo || assistData.primaryObjectLabel || '심우주 천체 영역',
            nameEn: assistData.nameEn || assistData.primaryObjectLabel || 'Deep Sky Field',
            constellation: resolvedAssistConst,
            centerRaDeg: assistData.calibration.ra,
            centerDecDeg: assistData.calibration.dec,
            defaultRadiusDeg: assistData.calibration.radius || 1.23,
            primaryObjectLabel: assistData.primaryObjectLabel,
            keywords: [],
            stars: assistData.referenceStars,
          };
          const fitAssist = verifyAndFitFieldRansac(
            detectedStars,
            width,
            height,
            refField.centerRaDeg,
            refField.centerDecDeg,
            refField.stars,
            refField.defaultRadiusDeg
          );
          // nova 가 실제로 푼 보정값(합성 영상은 이 영상과 같은 픽셀 좌표계)
          const novaCal: AstroCalibration = {
            ra: Number(assistData.calibration.ra.toFixed(5)),
            dec: Number(assistData.calibration.dec.toFixed(5)),
            radius: Number((assistData.calibration.radius || 1.23).toFixed(3)),
            pixscale: Number(assistData.calibration.pixscale.toFixed(4)),
            orientation: Number((assistData.calibration.orientation || 0).toFixed(2)),
            parity: assistData.calibration.parity || 1,
            width_arcsec: Number((width * assistData.calibration.pixscale).toFixed(2)),
            height_arcsec: Number((height * assistData.calibration.pixscale).toFixed(2)),
          };
          const sigma0 = Math.max(1.5, Math.hypot(width, height) * 0.0012);
          const novaCheck = verifyCalibrationLogOdds(detectedStars, width, height, novaCal, refField.stars, sigma0);
          const baseCal = fitAssist?.calibration || novaCal;
          const seedPairs =
            fitAssist?.matchedPairs ||
            novaCheck.pairs.map((p) => ({ imgIdx: p.imgIdx, catStar: p.catStar }));
          const densifiedAssist = densifyVerifiedPairsWithLoosenedIndexCut(
            detectedStars,
            width,
            height,
            baseCal,
            seedPairs,
            refField.stars
          );
          calibration = densifiedAssist.calibration;
          verifiedPairs = densifiedAssist.pairs;
          matchedField = refField;
          matchedQuadsCount = verifiedPairs.length;
          finalLogOdds = fitAssist?.logOdds ?? novaCheck.logOdds;
          finalRmsPx = densifiedAssist.rmsPx;
          solveSource = 'nova_assist';
          dualIndexTelemetry = {
            ...buildMeasuredTelemetry({
              selected: 'Gaia DR3',
              seriesLabel: 'nova.astrometry.net 보조 솔빙 (corr 파일 기준성)',
              gaia: {
                inliers: verifiedPairs.length,
                rmsPx: densifiedAssist.rmsPx,
                logOdds: finalLogOdds ?? -Infinity,
                poolCount: refField.stars.length,
              },
              tycho: null,
              finalPairs: verifiedPairs.length,
            }),
            solveSource,
          };
        }
      }
    } catch {
      // 오프라인/정적 호스팅(GitHub Pages)에서는 서버가 없으므로 건너뜀
    }
  }

  // 이전에 실제로 풀린 보정값(calibrationHint)이 있으면 그것을 재사용하되, 이번 실행에서 검증되지 않았음을 명시
  if (
    !calibration &&
    calibrationHint &&
    typeof calibrationHint.ra === 'number' &&
    typeof calibrationHint.dec === 'number' &&
    calibrationHint.pixscale > 0 &&
    (calibrationHint.ra !== 0 || calibrationHint.dec !== 0)
  ) {
    // 이전 해는 원본 해상도 기준일 수 있으므로 현재 처리 해상도로 픽셀 스케일을 환산
    const prevWidthPx =
      calibrationHint.width_arcsec && calibrationHint.width_arcsec > 0
        ? calibrationHint.width_arcsec / calibrationHint.pixscale
        : width;
    const k = prevWidthPx / width;
    const pixscale = calibrationHint.pixscale * k;
    const prevCal: AstroCalibration = {
      ...calibrationHint,
      pixscale: Number(pixscale.toFixed(4)),
      width_arcsec: Number((width * pixscale).toFixed(2)),
      height_arcsec: Number((height * pixscale).toFixed(2)),
    };
    const pool = getTycho2EnrichedWideStars(
      prevCal.ra,
      prevCal.dec,
      Math.max(2.5, (prevCal.radius || 1.2) * 1.5),
      hintedRegion?.constellationCode || ''
    );
    const gaiaPool = queryLocalGaiaDr3Field(undefined, prevCal.ra, prevCal.dec, Math.max(1.2, prevCal.radius || 1.2)).map(
      (gs) => ({
        id: `gaia_${gs.sourceId}`,
        nameKo: gs.gaiaDesignation,
        nameEn: gs.gaiaDesignation,
        bayer: gs.gaiaDesignation,
        constellation: hintedRegion?.constellationCode || '',
        raDeg: gs.raDeg,
        decDeg: gs.decDeg,
        mag: gs.gMag,
      })
    );
    const sigma0 = Math.max(1.5, Math.hypot(width, height) * 0.0012);
    const check = verifyCalibrationLogOdds(detectedStars, width, height, prevCal, [...gaiaPool, ...pool], sigma0);
    calibration = prevCal;
    verifiedPairs = check.pairs.map((p) => ({ imgIdx: p.imgIdx, catStar: p.catStar }));
    matchedQuadsCount = 0;
    finalLogOdds = Number.isFinite(check.logOdds) ? check.logOdds : null;
    finalRmsPx = null;
    solveSource = 'previous_calibration';
    dualIndexTelemetry = {
      ...buildMeasuredTelemetry({
        selected: (prevCal.radius || 1) <= 2.2 ? 'Gaia DR3' : 'Tycho-2',
        seriesLabel: '이전 솔빙 결과(WCS) 재사용 — 이번 실행에서 독립 검증되지 않음',
        gaia: null,
        tycho: null,
        finalPairs: verifiedPairs.length,
      }),
      solveSource,
    };
  }

  if (!calibration) {
    const describeAllSkyIndexShort = () => {
      const m = getLoadedAllSkyIndex()?.meta;
      if (!m) return `전천 quad 인덱스(이번에는 쓰지 못함 — ${getAllSkyLoadError() ?? '불러오기 실패'})`;
      const minQuad = m.quadBandsArcmin?.[0]?.[0];
      return `전천 quad 인덱스(별 ${m.starCount.toLocaleString()}개${minQuad ? `, quad 지름 ${minQuad}′ 이상 → 화각 대각선 약 ${Math.max(0.5, (minQuad * 2.2) / 60).toFixed(1)}° 이상` : ''})`;
    };
    const a = lastAllSkyAttempt;
    const diag =
      ` [진단: 힌트 ${hintedRegion ? `'${hintedRegion.matchedLabel}' (RA ${hintedRegion.raDeg.toFixed(1)}°, Dec ${hintedRegion.decDeg.toFixed(1)}°)` : '없음'}` +
      ` · 전천 인덱스 ${a ? (a.ran ? `${a.hinted ? '힌트 주변' : '전체 하늘'} 탐색 ${a.ms}ms${a.wallMs && a.wallMs > a.ms * 2 + 1000 ? ` (실제 ${Math.round(a.wallMs / 1000)}초 — 탭이 가려져 느려졌을 수 있음)` : ''}` : a.note) : '시도 안 함'} · 빌드 ${APP_BUILD}]`;
    throw new Error(
      `플레이트 솔빙 실패: 검출된 별 ${detectedStars.length}개를 내장 인덱스와 대조했지만 ` +
        `astrometry.net 채택 기준(log-odds ≥ ln 10⁹ ≈ 20.7)을 넘는 해를 찾지 못했습니다. ` +
        `내장 인덱스는 Tycho-2 밝은 별(VT ≤ ${computeLocalIndexDepth().tychoMaxVt}), Gaia DR3 ${computeLocalIndexDepth().gaiaFields}개 대상 필드, ${describeAllSkyIndexShort()}입니다. ` +
        `대상 이름(예: M31, NGC 7000)을 힌트로 입력하면 해당 영역의 Gaia DR3 타일을 실시간으로 받아 다시 시도하며, ` +
        `Astrometry.net 모드도 사용할 수 있습니다.` +
        diag
    );
  }
  // 원본 해상도 기준 픽셀 스케일 기록 (처리 영상은 긴 변 1280px 로 축소됨)
  const baseCal: AstroCalibration = calibration;
  const solvedCal: AstroCalibration =
    originalWidth > 0 && originalWidth !== width
      ? {
          ...baseCal,
          source_width: originalWidth,
          source_height: originalHeight,
          source_pixscale: Number(((baseCal.pixscale * width) / originalWidth).toFixed(4)),
        }
      : { ...baseCal, source_width: width, source_height: height, source_pixscale: baseCal.pixscale };

  // 렌즈 왜곡(SIP) 적합: 일치 별 15개 이상이고 자유도를 감안해도 잔차가 10% 이상 줄 때만 채택
  if (solveSource !== 'previous_calibration' && verifiedPairs.length >= 15) {
    const pairXY = verifiedPairs.map((vp) => ({
      x: detectedStars[vp.imgIdx].x,
      y: detectedStars[vp.imgIdx].y,
      raDeg: vp.catStar.raDeg,
      decDeg: vp.catStar.decDeg,
    }));
    let se = 0;
    for (const p of pairXY) {
      const q = skyCoordsToPixel(p.raDeg, p.decDeg, width, height, solvedCal);
      if (q) se += (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
    }
    const tanRms = Math.sqrt(se / pairXY.length);
    const sip = fitSipFromPairs(pairXY, solvedCal, width, height, tanRms);
    if (sip) {
      solvedCal.sip = sip;
      if (dualIndexTelemetry) {
        dualIndexTelemetry = {
          ...dualIndexTelemetry,
          solvingGrade: 'high_precision_sip',
          distortionModelTargetStars: 15,
          magnitudeCutoffDesc: `${dualIndexTelemetry.magnitudeCutoffDesc ?? ''} · SIP ${sip.order}차 왜곡 보정: RMS ${tanRms.toFixed(2)} → ${sip.rmsPx.toFixed(2)} px`,
        };
      }
    }
  }

  onProgress?.({
    step: 'wcs_fit',
    message:
      solveSource === 'previous_calibration'
        ? `새 해를 찾지 못해 이전 솔빙 결과(WCS)를 재사용합니다 (현재 영상과 겹치는 카탈로그 별 ${verifiedPairs.length}개).`
        : `[${dualIndexTelemetry?.selectedCatalog ?? ''}] 기준성 ${verifiedPairs.length}개 일치 · log-odds ${
            finalLogOdds !== null ? finalLogOdds.toFixed(1) : '—'
          } (채택 기준 ${LOG_ODDS_TO_SOLVE.toFixed(1)}) · RMS ${
            finalRmsPx !== null ? `${finalRmsPx}px` : '—'
          } · TAN WCS(중심·축척·회전·패리티) 산출 완료`,
    progressPct: 78,
    detectedStarsCount: detectedStars.length,
    matchedQuadsCount,
  });

  await new Promise((r) => setTimeout(r, 140));

  // Step 3: Project Catalog Stars & DSOs into Image Pixel Space and strictly lock onto real detected image2xy centroids
  const annotations: AstroAnnotation[] = [];
  const objectsInField: string[] = [];
  const usedDetectedIndices = new Set<number>();

  if (matchedField?.primaryObjectLabel) {
    objectsInField.push(matchedField.primaryObjectLabel);
  }
  for (const obj of assistedExtraObjects) {
    if (obj && !objectsInField.includes(obj)) {
      objectsInField.push(obj);
    }
  }

  // 별 주석 ↔ 카탈로그 별 (나중에 이름 목록으로 이름을 붙이기 위해)
  const starAnnRefs: { ann: AstroAnnotation; star: CatalogStar; imgIdx?: number }[] = [];

  // 3a. Add verified catalog stars first (exact sub-pixel lock onto detected image stars)
  for (const vp of verifiedPairs) {
    if (usedDetectedIndices.has(vp.imgIdx)) continue;
    usedDetectedIndices.add(vp.imgIdx);
    const ds = detectedStars[vp.imgIdx];
    const cs = vp.catStar;
    const isNamedBright =
      cs.mag <= 6.0 ||
      cs.id.startsWith('eps') ||
      cs.id.startsWith('alp') ||
      cs.id.startsWith('alf') ||
      cs.id.startsWith('bet') ||
      cs.id.startsWith('gam') ||
      cs.id.startsWith('eta') ||
      cs.id.startsWith('ome') ||
      cs.id.startsWith('mu_') ||
      cs.id === '56_and';
    const cleanBayer = cs.bayer.split('·')[0].trim();
    const displayName =
      cs.nameKo.includes(cleanBayer)
        ? cs.nameKo
        : cleanBayer.startsWith(cs.nameKo)
        ? cleanBayer
        : cs.nameKo !== cs.nameEn
        ? `${cs.nameKo} (${cleanBayer})`
        : `${cs.nameKo} (${cs.constellation})`;

    const starAnn: AstroAnnotation = {
      type: isNamedBright ? 'bright' : 'hd',
      names: [displayName, cs.nameEn, cleanBayer, cs.bayer],
      pixelx: Number(ds.x.toFixed(1)),
      pixely: Number(ds.y.toFixed(1)),
      radius: cs.mag < 6.0 ? 13 : 9,
      vmag: cs.mag,
    };
    annotations.push(starAnn);
    starAnnRefs.push({ ann: starAnn, star: cs, imgIdx: vp.imgIdx });
    objectsInField.push(
      cleanBayer.startsWith(cs.nameEn) ? `The star ${cleanBayer}` : `The star ${cs.nameEn} (${cleanBayer})`
    );
  }

  // 3b. Project Deep Sky Objects within FOV sorted by angular distance from field center ascending
  const calibrationTrusted = verifiedPairs.length >= 4 || solveSource === 'previous_calibration';
  if (calibrationTrusted) {
    const dsoCandidatesWithSep = LOCAL_DSO_CATALOG.map((dso) => ({
      dso,
      sep: angularSeparation(solvedCal.ra, solvedCal.dec, dso.raDeg, dso.decDeg),
    }))
      .filter((item) => item.sep <= solvedCal.radius * 1.15)
      .sort((a, b) => a.sep - b.sep);

    for (const { dso } of dsoCandidatesWithSep) {
      const pt = skyCoordsToPixel(dso.raDeg, dso.decDeg, width, height, solvedCal);
      if (
        pt &&
        pt.x >= -width * 0.03 &&
        pt.x <= width * 1.03 &&
        pt.y >= -height * 0.03 &&
        pt.y <= height * 1.03
      ) {
        const clampedX = Math.max(width * 0.03, Math.min(width * 0.97, pt.x));
        const clampedY = Math.max(height * 0.03, Math.min(height * 0.97, pt.y));
        const dsoRadiusPx = Math.max(
          14,
          Math.min(width * 0.2, (dso.radiusArcmin * 60) / Math.max(0.5, solvedCal.pixscale))
        );

        annotations.push({
          type: dso.type,
          names: dso.names,
          pixelx: Number(clampedX.toFixed(1)),
          pixely: Number(clampedY.toFixed(1)),
          radius: Number(dsoRadiusPx.toFixed(1)),
          vmag: dso.vmag,
        });
        if (!objectsInField.includes(dso.id)) {
          objectsInField.push(dso.id);
        }
      }
    }
    for (const extraAnn of assistedExtraAnnotations) {
      const alreadyExists = annotations.some(
        (a) => Math.hypot(a.pixelx - extraAnn.pixelx, a.pixely - extraAnn.pixely) < 20
      );
      if (!alreadyExists) {
        annotations.push(extraAnn);
      }
    }
  }

  // 3c. Project any remaining Dual-Index Catalog Stars within FOV ONLY if calibration is verified AND a real bright star was detected at that exact pixel
  if (calibrationTrusted) {
    const tychoRegionalStars: CatalogStar[] = queryLocalTycho2Cone(
      solvedCal.ra,
      solvedCal.dec,
      Math.max(2.0, solvedCal.radius * 1.25),
      30
    ).map((ts) => ({
      id: ts.id,
      nameKo: ts.hipId ? `${ts.tycId} (${ts.hipId})` : ts.tycId,
      nameEn: ts.tycId,
      bayer: ts.tycId,
      constellation: matchedField?.constellation || '',
      raDeg: ts.raDeg,
      decDeg: ts.decDeg,
      mag: ts.vtMag,
    }));

    const candidateCatalogStars = matchedField
      ? [...matchedField.stars, ...tychoRegionalStars, ...BRIGHT_STARS]
      : [...tychoRegionalStars, ...BRIGHT_STARS];
    const seenCatIds = new Set(verifiedPairs.map((vp) => vp.catStar.id));
    // Only allow snapping to the top prominent detected stars (never faint noise peaks)
    const maxAllowedDetIdx = Math.min(detectedStars.length, Math.max(45, verifiedPairs.length * 4));

    for (const catStar of candidateCatalogStars) {
      if (seenCatIds.has(catStar.id)) continue;
      const sep = angularSeparation(solvedCal.ra, solvedCal.dec, catStar.raDeg, catStar.decDeg);
      if (sep <= solvedCal.radius * 1.1) {
        const pt = skyCoordsToPixel(catStar.raDeg, catStar.decDeg, width, height, solvedCal);
        if (pt && pt.x >= 4 && pt.x <= width - 4 && pt.y >= 4 && pt.y <= height - 4) {
          // Strict snap distance: must lie within ~5..9px of an actual prominent detected star
          const maxSnapDist = Math.max(5.0, Math.min(9.5, Math.hypot(width, height) * 0.0055));
          let bestDist = maxSnapDist;
          let bestIdx = -1;

          for (let idx = 0; idx < maxAllowedDetIdx; idx++) {
            if (usedDetectedIndices.has(idx)) continue;
            const ds = detectedStars[idx];
            const d = Math.hypot(ds.x - pt.x, ds.y - pt.y);
            if (d < bestDist) {
              bestDist = d;
              bestIdx = idx;
            }
          }

          if (bestIdx < 0) {
            // No real detected star at this catalog position: never place a label on empty sky!
            continue;
          }

          const finalX = detectedStars[bestIdx].x;
          const finalY = detectedStars[bestIdx].y;
          usedDetectedIndices.add(bestIdx);
          seenCatIds.add(catStar.id);

          const cleanCatBayer = catStar.bayer.split('·')[0].trim();
          const displayName =
            catStar.nameKo.includes(cleanCatBayer)
              ? catStar.nameKo
              : cleanCatBayer.startsWith(catStar.nameKo)
              ? cleanCatBayer
              : catStar.nameKo !== catStar.nameEn
              ? `${catStar.nameKo} (${cleanCatBayer})`
              : `${catStar.nameKo} (${catStar.constellation})`;
          const starAnn3c: AstroAnnotation = {
            type: catStar.mag <= 6.0 ? 'bright' : 'hd',
            names: [displayName, catStar.nameEn, cleanCatBayer, catStar.bayer],
            pixelx: Number(finalX.toFixed(1)),
            pixely: Number(finalY.toFixed(1)),
            radius: catStar.mag < 3.0 ? 14 : 10,
            vmag: catStar.mag,
          };
          annotations.push(starAnn3c);
          starAnnRefs.push({ ann: starAnn3c, star: catStar });
          objectsInField.push(
            cleanCatBayer.startsWith(catStar.nameEn)
              ? `The star ${cleanCatBayer}`
              : `The star ${catStar.nameEn} (${cleanCatBayer})`
          );
        }
      }
    }
  }

  // 3d. 천체·항성 이름 목록 (public/catalogs) 으로 별 이름을 붙이고, 화각 안의 심우주 천체를 추가
  if (calibrationTrusted) {
    const namesReady = await Promise.race([
      objectCatalogsReady,
      new Promise<boolean>((r) => setTimeout(() => r(false), 8000)),
    ]);
    if (namesReady) {
      for (const { ann, star } of starAnnRefs) {
        const hipMatch = /^hip_(\d+)$/.exec(star.id) || /HIP (\d+)/.exec(star.nameKo);
        const hit = lookupStarName(star.raDeg, star.decDeg, hipMatch ? Number(hipMatch[1]) : null);
        if (!hit) continue;
        ann.names = Array.from(new Set([hit.display, ...hit.names, ...ann.names]));
        if (hit.star?.proper || hit.star?.bayer || hit.star?.flamsteed) ann.type = 'bright';
        const label = `The star ${hit.display}`;
        if (!objectsInField.includes(label)) objectsInField.push(label);
      }

      const pxPerArcmin = 60 / Math.max(0.01, solvedCal.pixscale);
      const catalogDsos = findDsosInField(solvedCal, width, height, (ra, dec) =>
        skyCoordsToPixel(ra, dec, width, height, solvedCal)
      );
      for (const { record, ann } of catalogDsos) {
        // 번호 비교: 여러 천체가 나눠 쓰는 번호(C 14 = NGC 869·884)는 빼고, 괄호 안 번호(C14 (NGC 869))도 본다
        const norm = (x: string) => x.replace(/\s+/g, '').toUpperCase();
        const idSet = new Set(record.ids.filter((x) => !isSharedDsoId(x)).map(norm));
        const nearPx = Math.max(6, pxPerArcmin * 1.5);
        const dup = annotations.find((a) => {
          if (!(a.type === 'ngc' || a.type === 'ic' || a.type === 'messier' || a.type === 'dso')) return false;
          const dist = Math.hypot(a.pixelx - ann.pixelx, a.pixely - ann.pixely);
          const ids = a.names.flatMap((n) => [n.replace(/\(.*\)/, ''), ...(/\(([^)]*)\)/.exec(n)?.slice(1) ?? [])]);
          // 같은 번호라도 위치가 크게 다르면 다른 천체
          if (ids.some((n) => idSet.has(norm(n))) && dist < Math.max(nearPx, pxPerArcmin * 10)) return true;
          return dist < nearPx;
        });
        if (dup) {
          // 기존 대표 목록 주석에 교차 번호·이름만 보강
          dup.names = Array.from(new Set([...dup.names, ...ann.names.slice(1)]));
          // 크기·모양은 카탈로그 값(장반경·단반경·방향)으로 — 대표 목록의 원은 화면 폭 20% 로 잘려 있었다
          dup.radius = ann.radius;
          dup.ellipse = ann.ellipse;
          dup.label = dup.label ?? ann.label;
          continue;
        }
        annotations.push(ann);
        const label = ann.names[0];
        if (!objectsInField.includes(label)) objectsInField.push(label);
      }
    }
  }

  // Step 4: Identify matching IAU Constellations
  const constTags = [...objectsInField];
  if (matchedField?.constellation && IAU_CONSTELLATIONS[matchedField.constellation]) {
    const info = IAU_CONSTELLATIONS[matchedField.constellation];
    constTags.unshift(`The constellation ${info.nameEn} (${matchedField.constellation})`);
  }
  const matchedConstellations = identifyConstellations(
    constTags,
    objectsInField,
    solvedCal.ra,
    solvedCal.dec,
    annotations
  );
  if (matchedField?.constellation && IAU_CONSTELLATIONS[matchedField.constellation]) {
    const targetCode = matchedField.constellation;
    const existingIdx = matchedConstellations.findIndex((c) => c.code === targetCode);
    if (existingIdx > 0) {
      const [item] = matchedConstellations.splice(existingIdx, 1);
      matchedConstellations.unshift(item);
      matchedConstellations.forEach((c, idx) => {
        c.isPrimary = idx === 0;
      });
    }
  }

  onProgress?.({
    step: 'catalog_match',
    message: '듀얼 인덱스(Tycho-2 / Gaia DR3) 성표 매칭 및 정밀 오버레이 합성 완료!',
    progressPct: 95,
    detectedStarsCount: detectedStars.length,
    matchedQuadsCount,
  });

  // Step 4b: 영상 품질·측광 (ASTAP 방식 — HFD·틸트·상면만곡, 측광 영점, 한계등급, SQM)
  let imageQuality: ImageQualitySummary | undefined;
  let perStarQuality: ReturnType<typeof analyseImageQuality>['perStar'] | null = null;
  try {
    const refMap = new Map<number, number>();
    let passbandNote = '';
    const allSky = getLoadedAllSkyIndex();
    if (allSky && calibrationTrusted) {
      // 전천 인덱스(같은 V 계열 등급)로 화각 안 별을 검출 별과 다시 맞춰 기준성을 늘린다
      const tol = Math.max(2, Math.hypot(width, height) * 0.0015);
      const detGrid = new Map<string, number[]>();
      const cellPx = 8;
      detectedStars.forEach((d, i) => {
        const k = `${Math.floor(d.x / cellPx)},${Math.floor(d.y / cellPx)}`;
        const arr = detGrid.get(k);
        if (arr) arr.push(i);
        else detGrid.set(k, [i]);
      });
      for (const si of queryAllSkyCone(allSky, solvedCal.ra, solvedCal.dec, solvedCal.radius * 1.05)) {
        const p = skyCoordsToPixel(allSky.ra[si], allSky.dec[si], width, height, solvedCal);
        if (!p || p.x < 0 || p.y < 0 || p.x >= width || p.y >= height) continue;
        let best = -1;
        let bestD = tol;
        const gx = Math.floor(p.x / cellPx);
        const gy = Math.floor(p.y / cellPx);
        for (let dx = -1; dx <= 1; dx++)
          for (let dy = -1; dy <= 1; dy++)
            for (const i of detGrid.get(`${gx + dx},${gy + dy}`) ?? []) {
              const d = Math.hypot(detectedStars[i].x - p.x, detectedStars[i].y - p.y);
              if (d < bestD) {
                bestD = d;
                best = i;
              }
            }
        if (best >= 0 && !refMap.has(best)) refMap.set(best, allSky.mag[si]);
      }
      passbandNote = 'Stellarium hip_gaia3 V 등급 (Hipparcos V, Gaia G·BP−RP 로 환산한 V)';
    }
    if (refMap.size < 5) {
      for (const vp of verifiedPairs) if (!refMap.has(vp.imgIdx)) refMap.set(vp.imgIdx, vp.catStar.mag);
      passbandNote = passbandNote || `${dualIndexTelemetry?.selectedCatalog ?? '카탈로그'} 등급 (V/VT/G 혼합 가능)`;
    }
    const plane = extracted.measurePlane;
    const report = analyseImageQuality({
      plane,
      stars: detectedStars,
      pixscaleArcsec: solvedCal.pixscale,
      references: [...refMap].map(([imgIdx, catMag]) => ({ imgIdx, catMag })),
      passbandNote,
      center: { raDeg: solvedCal.ra, decDeg: solvedCal.dec },
    });
    perStarQuality = report.perStar;
    const { perStar: _omit, ...summary } = report;
    imageQuality = summary;
    for (const ref of starAnnRefs) {
      const m = ref.imgIdx !== undefined ? report.perStar.get(ref.imgIdx) : undefined;
      if (m?.calMag !== undefined) ref.ann.measuredMag = Number(m.calMag.toFixed(2));
    }
  } catch (err) {
    console.warn('[imageQuality] 분석 실패', err);
  }

  // Step 5: Synthesize local annotated plate image with Astrometry.net red circles
  const annotatedDataUrl = await renderLocalAnnotatedPlateDataUrl(
    dataUrl,
    width,
    height,
    annotations,
    solvedCal,
    matchedConstellations,
    detectedStars
  );

  const localJobId =
    options.existingJobId !== undefined &&
    options.existingJobId !== null &&
    String(options.existingJobId).trim() !== ''
      ? options.existingJobId
      : `local_${Date.now().toString().slice(-6)}`;

  if (extracted.measurePlane.linear && extracted.displayStretchable) {
    setFitsDisplayPlane(localJobId, extracted.measurePlane.data, extracted.measurePlane.w, extracted.measurePlane.h);
  }

  const cleanFilename = (() => {
    if (!filename) return 'local_astrophoto.jpg';
    const fn = filename.trim();
    const trailingFileMatch = fn.match(/\(([^()]+\.(?:jpg|jpeg|png|fit|fits|tif|tiff|webp))\)\s*\)*$/i);
    if (trailingFileMatch) {
      return trailingFileMatch[1].trim();
    }
    return fn;
  })();

  const primaryConstKo = matchedConstellations[0]?.nameKo;
  const isSameSkyRegionAsHint =
    calibrationHint &&
    typeof calibrationHint.ra === 'number' &&
    typeof calibrationHint.dec === 'number' &&
    angularSeparation(solvedCal.ra, solvedCal.dec, calibrationHint.ra, calibrationHint.dec) < 1.8;
  const candidateTargetsForTitle = [
    ...(matchedField?.primaryObjectLabel ? [matchedField.primaryObjectLabel] : []),
    ...objectsInField,
    ...(isSameSkyRegionAsHint ? existingObjectsInField || [] : []),
  ];
  const displayTitle = getConstellationObjectTitle(
    primaryConstKo,
    solvedCal.ra,
    solvedCal.dec,
    candidateTargetsForTitle,
    cleanFilename,
    matchedField?.nameKo || (isSameSkyRegionAsHint ? hintedRegion?.matchedLabel : undefined)
  );

  onProgress?.({
    step: 'complete',
    message: `브라우저 자체 플레이트 솔빙 완료! (항성 ${detectedStars.length}개 검출 · 성표 일치 ${verifiedPairs.length}개)`,
    progressPct: 100,
    detectedStarsCount: detectedStars.length,
    matchedQuadsCount,
  });

  return {
    jobId: localJobId,
    title: displayTitle,
    imageUrl: annotatedDataUrl,
    rawImageUrl: dataUrl,
    imageWidth: width,
    imageHeight: height,
    calibration: solvedCal,
    annotations,
    dualIndexTelemetry,
    nebulaPipelineTelemetry: pipelineTelemetry,
    imageQuality,
    detectedStars: detectedStars.map((ds, i) => ({
      x: Number(ds.x.toFixed(1)),
      y: Number(ds.y.toFixed(1)),
      flux: Number(ds.flux.toFixed(1)),
      peak: Number((ds.peak || 0).toFixed(1)),
      radius: Number(ds.radius.toFixed(1)),
      instMag: ds.instMag,
      fwhm: ds.fwhm,
      ellipticity: ds.ellipticity,
      axisRatio: ds.axisRatio,
      snr: ds.snr,
      ...(() => {
        const m = perStarQuality?.get(i);
        if (!m) return {};
        return {
          hfd: Number((m.hfdPx / extracted.measurePlane.scale).toFixed(2)),
          apertureSnr: Number(m.snr.toFixed(1)),
          saturated: m.saturated || undefined,
          calMag: m.calMag !== undefined ? Number(m.calMag.toFixed(2)) : undefined,
        };
      })(),
    })),
    info: {
      status: 'success',
      original_filename: cleanFilename || filename || 'local_astrophoto.jpg',
      machine_tags: objectsInField,
      tags: [
        ...objectsInField,
        dualIndexTelemetry
          ? `Dual Index: ${dualIndexTelemetry.matchedIndexSeries}`
          : 'Local In-Browser Plate Solver (astrometry.net engine)',
      ],
      objects_in_field: objectsInField,
    },
    matchedConstellations,
  };
}
