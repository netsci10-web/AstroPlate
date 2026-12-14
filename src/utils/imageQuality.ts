/**
 * 영상 품질·측광 분석 (ASTAP 방식)
 *
 * 참고: ASTAP 설명서 https://www.hnsky.org/astap.htm
 *  - HFD(Half Flux Diameter) = 2·Σ(vᵢ·rᵢ)/Σvᵢ  (배경을 뺀 값, 별 중심으로부터의 거리 rᵢ)
 *    HFD < 0.8 px 는 핫픽셀, HFD > 20 은 분석하지 않는다.
 *  - 틸트: 네 모서리 영역 HFD 중앙값의 (최댓값 − 최솟값).  Tilt[%] = 100·(HFD_worst − HFD_best) / HFD_median
 *    판정: 0–5% 없음, 5–10% 거의 없음, 10–15% 약함, 15–20% 보통, 20–30% 심함, 30% 초과 매우 심함
 *  - 주변부 수차(상면만곡 등): HFD_out − HFD_centre.
 *    HFD_out = 모서리까지 거리의 75% 이상에 있는 별들의 HFD 중앙값, HFD_centre = 중앙 영역 중앙값
 *  - 틸트·수차는 SNR ≥ 30 별만 사용 (별이 모자라면 SNR ≥ 10 — ASTAP 의 "extra stars")
 *  - 측광 보정: VMAG = VMAG_ins + (CREF_MAG − CMAG_ins).  여러 기준성의 (카탈로그 − 계기) 차이에서
 *    중앙값 절대편차로 구한 1.5σ 밖을 버리고 평균 → 영점.  정확도는 ±0.5 mag 보다 좋은 정도.
 *  - 한계등급: SNR ≥ 7 로 검출되는 가장 어두운 점광원
 *  - SQM: 별을 기준으로 잰 배경 밝기(mag/arcsec²). 페데스탈(다크 평균)을 빼야 하고,
 *    필터 없는(UV/IR 차단만) 보정 전 원본 1장이어야 한다. 천정 소광 0.28 mag, 고도가 낮으면 0.2811 × 대기질량.
 *
 * 측광·SQM 은 '선형' 영상(FITS 원본)에서만 의미가 있다. JPEG 처럼 스트레치된 영상은 HFD·틸트만 참고용으로 계산한다.
 */

export interface MeasurementPlane {
  /** 휘도 (선형 FITS 는 ADU, JPEG 는 0..255) */
  data: Float32Array;
  w: number;
  h: number;
  /** 별 좌표(솔버 좌표) × 이 값 = 평면 좌표 */
  scale: number;
  linear: boolean;
  saturationLevel: number | null;
  gainEPerAdu?: number;
  pedestal?: number;
  exposureSec?: number;
  dateObs?: string;
  siteLatDeg?: number;
  siteLonDeg?: number;
  stackCount?: number;
}

export interface StarMeasurement {
  /** 검출 별 번호 (detectedStars 의 인덱스) */
  idx: number;
  /** 평면 좌표 */
  x: number;
  y: number;
  hfdPx: number;
  flux: number;
  background: number;
  backgroundSigma: number;
  snr: number;
  peak: number;
  saturated: boolean;
  /** 2차 모멘트로 잰 이심률 e = 1 − b/a */
  ellipticity: number;
  apertureRadiusPx: number;
}

export interface GridCell {
  row: number;
  col: number;
  hfdMedianPx: number | null;
  ellipticityMedian: number | null;
  count: number;
}

export type TiltClass = '없음' | '거의 없음' | '약함' | '보통' | '심함' | '매우 심함';

export interface AberrationReport {
  starsUsed: number;
  snrThreshold: 30 | 10;
  hfdMedianPx: number;
  hfdMedianArcsec: number | null;
  hfdCentrePx: number | null;
  hfdOuterPx: number | null;
  /** HFD_out − HFD_centre (px) */
  offAxisAberrationPx: number | null;
  /** 100·(HFD_out − HFD_centre)/HFD_centre */
  offAxisAberrationPct: number | null;
  corners: { name: '왼쪽 위' | '오른쪽 위' | '왼쪽 아래' | '오른쪽 아래'; hfdMedianPx: number | null; count: number }[];
  tiltPx: number | null;
  tiltPct: number | null;
  tiltClass: TiltClass | null;
  worstCorner: string | null;
  bestCorner: string | null;
  /** HFD = a + b·x + c·y 평면 적합으로 구한 HFD 가 커지는 방향 (영상 위=0°, 시계방향, 도) */
  gradientDirectionDeg: number | null;
  /** 가장자리 ↔ 반대편 가장자리 HFD 차이 (평면 적합, px) */
  gradientSpanPx: number | null;
  grid: GridCell[];
}

export interface PhotometryReport {
  linear: boolean;
  zeroPoint: number | null;
  zeroPointSigma: number | null;
  zeroPointStdErr: number | null;
  referenceStarsUsed: number;
  referenceStarsTotal: number;
  /** 사용한 카탈로그 등급 종류 설명 */
  passbandNote: string;
  /** SNR 7 한계등급 */
  limitingMag: number | null;
  /** 배경 (평면 단위, 페데스탈 빼기 전) */
  skyBackground: number;
  skyBackgroundSigma: number;
  /** 평면 1픽셀의 크기 (″) */
  pixscaleArcsec: number | null;
  /** 천정 대기 소광 보정량 (mag) */
  extinctionMag: number;
  airmass: number | null;
  altitudeDeg: number | null;
  /** 헤더의 페데스탈(없으면 0) */
  pedestalDefault: number;
  sqm: number | null;
  sqmWarnings: string[];
  /**
   * 스트레치된 영상(JPEG 등)용 참고 측광: 밝기가 비선형이라 영점 하나로는 맞지 않으므로
   * 카탈로그 등급 = a + b·계기등급 의 직선(기울기 b 자유)으로 맞추고, 가장 어두운 검출 별로 한계등급을 어림한다.
   */
  approx: {
    slope: number;
    intercept: number;
    sigma: number;
    used: number;
    /** 검출된 별 중 어두운 쪽 5% 지점의 등급 (대략적인 한계등급) */
    limitingMag: number | null;
  } | null;
}

export interface ImageQualityReport {
  measuredStars: number;
  aberration: AberrationReport | null;
  photometry: PhotometryReport | null;
  /** detectedStars 인덱스 → 측정값 (뷰어 표시용) */
  perStar: Map<number, StarMeasurement & { calMag?: number }>;
  notes: string[];
}

// ─── 기본 통계 ────────────────────────────────────────────────────────────────
export function median(values: number[]): number {
  if (!values.length) return NaN;
  const a = [...values].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function madSigma(values: number[], med: number): number {
  return 1.4826 * median(values.map((v) => Math.abs(v - med)));
}

// ─── 별 한 개 측정 ────────────────────────────────────────────────────────────
/**
 * 별 하나의 HFD·플럭스·SNR.
 *  1) 반경 R 고리(R..R+5)에서 배경 중앙값·MAD σ
 *  2) 배경을 뺀 값으로 무게중심 재계산 (2회)
 *  3) HFD = 2·Σ(v·r)/Σv (v > 0, r ≤ R)
 *  4) 조리개 반경 = clamp(1.5·HFD, 3, R) 로 플럭스·SNR (CCD 식: flux/√(flux/gain + n·σ²))
 */
export function measureStar(
  plane: MeasurementPlane,
  x0: number,
  y0: number,
  rMax: number = 12,
  /** 첫 조리개 반경 (검출기의 FWHM 등으로 추정). 없으면 rMax 에서 시작 */
  rStart?: number
): Omit<StarMeasurement, 'idx'> | null {
  const { data, w, h } = plane;
  const R = Math.max(4, Math.round(rMax));
  const Rout = R + 5;
  const cx0 = Math.round(x0);
  const cy0 = Math.round(y0);
  if (cx0 - Rout < 0 || cy0 - Rout < 0 || cx0 + Rout >= w || cy0 + Rout >= h) return null;

  const ring: number[] = [];
  for (let dy = -Rout; dy <= Rout; dy++) {
    for (let dx = -Rout; dx <= Rout; dx++) {
      const r2 = dx * dx + dy * dy;
      if (r2 < R * R || r2 > Rout * Rout) continue;
      const v = data[(cy0 + dy) * w + cx0 + dx];
      if (Number.isFinite(v)) ring.push(v);
    }
  }
  if (ring.length < 20) return null;
  const bg = median(ring);
  const sigma = Math.max(1e-6, madSigma(ring, bg));

  // 무게중심 재계산 (3σ 이상인 화소만)
  let cx = x0;
  let cy = y0;
  for (let it = 0; it < 2; it++) {
    let sx = 0;
    let sy = 0;
    let sv = 0;
    const ix = Math.round(cx);
    const iy = Math.round(cy);
    const rr = Math.min(R, 6);
    for (let dy = -rr; dy <= rr; dy++) {
      for (let dx = -rr; dx <= rr; dx++) {
        if (dx * dx + dy * dy > rr * rr) continue;
        const v = data[(iy + dy) * w + ix + dx] - bg;
        if (v < 3 * sigma) continue;
        sx += v * (ix + dx);
        sy += v * (iy + dy);
        sv += v;
      }
    }
    if (sv <= 0) return null;
    const nx = sx / sv;
    const ny = sy / sv;
    if (Math.hypot(nx - x0, ny - y0) > R * 0.6) return null;
    cx = nx;
    cy = ny;
  }
  const ix = Math.round(cx);
  const iy = Math.round(cy);
  if (ix - Rout < 0 || iy - Rout < 0 || ix + Rout >= w || iy + Rout >= h) return null;

  // HFD: 배경 잡음이 ±로 상쇄되도록 음수 화소도 포함하고, 조리개를 HFD 에 맞춰 두 번 좁힌다
  let peak = -Infinity;
  let peakRaw = -Infinity;
  for (let dy = -3; dy <= 3; dy++)
    for (let dx = -3; dx <= 3; dx++) {
      const raw = data[(iy + dy) * w + ix + dx];
      if (raw > peakRaw) peakRaw = raw;
      if (raw - bg > peak) peak = raw - bg;
    }
  if (peak < 3 * sigma) return null;
  let rH = rStart !== undefined && rStart > 0 ? Math.min(R, Math.max(3, rStart)) : R;
  let hfd = 0;
  let mxx = 0;
  let myy = 0;
  let mxy = 0;
  for (let it = 0; it < 4; it++) {
    let sumV = 0;
    let sumVR = 0;
    mxx = 0;
    myy = 0;
    mxy = 0;
    const ri = Math.ceil(rH);
    for (let dy = -ri; dy <= ri; dy++) {
      for (let dx = -ri; dx <= ri; dx++) {
        const px = ix + dx;
        const py = iy + dy;
        const ddx = px - cx;
        const ddy = py - cy;
        const r = Math.hypot(ddx, ddy);
        if (r > rH) continue;
        const v = data[py * w + px] - bg;
        sumV += v;
        sumVR += v * r;
        if (v > 0) {
          mxx += v * ddx * ddx;
          myy += v * ddy * ddy;
          mxy += v * ddx * ddy;
        }
      }
    }
    if (sumV <= 0) return null;
    const h1 = (2 * sumVR) / sumV;
    if (!(h1 > 0)) return null;
    hfd = h1;
    const msum = mxx + myy;
    if (msum > 0) {
      mxx /= sumV;
      myy /= sumV;
      mxy /= sumV;
    }
    const next = Math.min(R, Math.max(3, 2 * hfd));
    if (Math.abs(next - rH) < 0.3) break;
    rH = next;
  }
  const tr = mxx + myy;
  const det = Math.sqrt(Math.max(0, ((mxx - myy) / 2) ** 2 + mxy * mxy));
  const l1 = tr / 2 + det;
  const l2 = Math.max(1e-9, tr / 2 - det);
  const ellipticity = 1 - Math.sqrt(l2 / Math.max(l1, 1e-9));

  const ap = Math.min(R, Math.max(3, 1.5 * hfd));
  let flux = 0;
  let nAp = 0;
  for (let dy = -R; dy <= R; dy++) {
    for (let dx = -R; dx <= R; dx++) {
      const px = ix + dx;
      const py = iy + dy;
      if (Math.hypot(px - cx, py - cy) > ap) continue;
      flux += data[py * w + px] - bg;
      nAp++;
    }
  }
  const gain = plane.linear ? plane.gainEPerAdu ?? 1 : Infinity;
  const noise = Math.sqrt(Math.max(0, flux) / gain + nAp * sigma * sigma);
  const snr = noise > 0 ? flux / noise : 0;
  const satLevel = plane.saturationLevel;
  const saturated = satLevel !== null ? peakRaw >= 0.97 * satLevel : false;

  return {
    x: cx,
    y: cy,
    hfdPx: hfd,
    flux,
    background: bg,
    backgroundSigma: sigma,
    snr,
    peak,
    saturated,
    ellipticity,
    apertureRadiusPx: ap,
  };
}

// ─── 틸트·수차 (Aberration / CCD inspector) ───────────────────────────────────
function classifyTilt(pct: number): TiltClass {
  if (pct < 5) return '없음';
  if (pct < 10) return '거의 없음';
  if (pct < 15) return '약함';
  if (pct < 20) return '보통';
  if (pct < 30) return '심함';
  return '매우 심함';
}

export function analyseAberration(
  stars: StarMeasurement[],
  w: number,
  h: number,
  pixscaleArcsec: number | null
): AberrationReport | null {
  const usable = stars.filter((s) => !s.saturated && s.hfdPx >= 0.8 && s.hfdPx <= 20);
  let snrThreshold: 30 | 10 = 30;
  let sel = usable.filter((s) => s.snr >= 30);
  if (sel.length < 20) {
    snrThreshold = 10;
    sel = usable.filter((s) => s.snr >= 10);
  }
  if (sel.length < 8) return null;

  const cx = w / 2;
  const cy = h / 2;
  const halfDiag = Math.hypot(cx, cy);
  const rel = (s: StarMeasurement) => Math.hypot(s.x - cx, s.y - cy) / halfDiag;
  const hfdAll = median(sel.map((s) => s.hfdPx));

  const centre = sel.filter((s) => rel(s) <= 0.25).map((s) => s.hfdPx);
  const outer = sel.filter((s) => rel(s) >= 0.75).map((s) => s.hfdPx);
  const hfdCentre = centre.length >= 3 ? median(centre) : null;
  const hfdOuter = outer.length >= 3 ? median(outer) : null;
  const offAxis = hfdCentre !== null && hfdOuter !== null ? hfdOuter - hfdCentre : null;

  const cornerDefs = [
    { name: '왼쪽 위' as const, test: (s: StarMeasurement) => s.x < cx && s.y < cy },
    { name: '오른쪽 위' as const, test: (s: StarMeasurement) => s.x >= cx && s.y < cy },
    { name: '왼쪽 아래' as const, test: (s: StarMeasurement) => s.x < cx && s.y >= cy },
    { name: '오른쪽 아래' as const, test: (s: StarMeasurement) => s.x >= cx && s.y >= cy },
  ];
  // ASTAP: 모서리 영역 = 모서리까지 거리 75% 이상. 별이 3개 미만이면 50% 이상으로 넓힌다.
  const corners = cornerDefs.map((c) => {
    let list = sel.filter((s) => c.test(s) && rel(s) >= 0.75).map((s) => s.hfdPx);
    if (list.length < 3) list = sel.filter((s) => c.test(s) && rel(s) >= 0.5).map((s) => s.hfdPx);
    return { name: c.name, hfdMedianPx: list.length >= 3 ? median(list) : null, count: list.length };
  });
  const valid = corners.filter((c) => c.hfdMedianPx !== null) as { name: string; hfdMedianPx: number; count: number }[];
  let tiltPx: number | null = null;
  let tiltPct: number | null = null;
  let worst: string | null = null;
  let best: string | null = null;
  if (valid.length === 4) {
    const sorted = [...valid].sort((a, b) => a.hfdMedianPx - b.hfdMedianPx);
    best = sorted[0].name;
    worst = sorted[3].name;
    tiltPx = sorted[3].hfdMedianPx - sorted[0].hfdMedianPx;
    tiltPct = (100 * tiltPx) / hfdAll;
  }

  // HFD 평면 적합: hfd = a + b·u + c·v  (u, v = 중심 기준 정규화 좌표, −1..1)
  let gradientDirectionDeg: number | null = null;
  let gradientSpanPx: number | null = null;
  {
    let S = 0, Su = 0, Sv = 0, Suu = 0, Svv = 0, Suv = 0, Sh = 0, Suh = 0, Svh = 0;
    for (const s of sel) {
      const u = (s.x - cx) / cx;
      const v = (s.y - cy) / cy;
      const f = s.hfdPx;
      S++; Su += u; Sv += v; Suu += u * u; Svv += v * v; Suv += u * v; Sh += f; Suh += u * f; Svh += v * f;
    }
    const M = [
      [S, Su, Sv],
      [Su, Suu, Suv],
      [Sv, Suv, Svv],
    ];
    const rhs = [Sh, Suh, Svh];
    const sol = solve3(M, rhs);
    if (sol) {
      const [, b, c] = sol;
      // b, c 는 u, v 가 −1→+1 (반폭) 변할 때 HFD 변화량의 절반
      gradientSpanPx = 2 * Math.hypot(b, c);
      // 영상 위쪽(−y) = 0°, 시계방향(+x 쪽 = 90°)
      gradientDirectionDeg = ((Math.atan2(b, -c) * 180) / Math.PI + 360) % 360;
    }
  }

  const grid: GridCell[] = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const cell = sel.filter(
        (s) => Math.min(2, Math.floor((s.x / w) * 3)) === col && Math.min(2, Math.floor((s.y / h) * 3)) === row
      );
      grid.push({
        row,
        col,
        hfdMedianPx: cell.length >= 2 ? median(cell.map((s) => s.hfdPx)) : null,
        ellipticityMedian: cell.length >= 2 ? median(cell.map((s) => s.ellipticity)) : null,
        count: cell.length,
      });
    }
  }

  return {
    starsUsed: sel.length,
    snrThreshold,
    hfdMedianPx: hfdAll,
    hfdMedianArcsec: pixscaleArcsec ? hfdAll * pixscaleArcsec : null,
    hfdCentrePx: hfdCentre,
    hfdOuterPx: hfdOuter,
    offAxisAberrationPx: offAxis,
    offAxisAberrationPct: offAxis !== null && hfdCentre ? (100 * offAxis) / hfdCentre : null,
    corners,
    tiltPx,
    tiltPct,
    tiltClass: tiltPct !== null ? classifyTilt(tiltPct) : null,
    worstCorner: worst,
    bestCorner: best,
    gradientDirectionDeg,
    gradientSpanPx,
    grid,
  };
}

function solve3(M: number[][], b: number[]): number[] | null {
  const a = M.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < 3; i++) {
    let p = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
    if (Math.abs(a[p][i]) < 1e-12) return null;
    [a[i], a[p]] = [a[p], a[i]];
    for (let r = 0; r < 3; r++) {
      if (r === i) continue;
      const f = a[r][i] / a[i][i];
      for (let c = i; c < 4; c++) a[r][c] -= f * a[i][c];
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

// ─── 측광 영점 ────────────────────────────────────────────────────────────────
/**
 * ASTAP: 기준성마다 (카탈로그 등급 − 계기 등급), 중앙값 절대편차로 구한 σ 의 1.5배 밖은 버리고 평균.
 */
export function calibrateZeroPoint(pairs: { instMag: number; catMag: number }[]): {
  zeroPoint: number;
  sigma: number;
  stdErr: number;
  used: number;
} | null {
  const d = pairs.map((p) => p.catMag - p.instMag).filter(Number.isFinite);
  if (d.length < 3) return null;
  const med = median(d);
  const sig = madSigma(d, med);
  const kept = sig > 0 ? d.filter((v) => Math.abs(v - med) <= 1.5 * sig) : d;
  if (kept.length < 3) return null;
  const mean = kept.reduce((a, v) => a + v, 0) / kept.length;
  const sd = Math.sqrt(kept.reduce((a, v) => a + (v - mean) ** 2, 0) / Math.max(1, kept.length - 1));
  return { zeroPoint: mean, sigma: sd, stdErr: sd / Math.sqrt(kept.length), used: kept.length };
}

/**
 * 기울기까지 맞추는 직선 측광 (스트레치된 영상용 참고값). 1.5σ 밖은 두 번 걸러낸다.
 */
export function fitStretchedPhotometry(pairs: { instMag: number; catMag: number }[]):
  | { slope: number; intercept: number; sigma: number; used: number }
  | null {
  let pts = pairs.filter((p) => Number.isFinite(p.instMag) && Number.isFinite(p.catMag));
  if (pts.length < 5) return null;
  let fit: { slope: number; intercept: number; sigma: number } | null = null;
  for (let iter = 0; iter < 3; iter++) {
    const n = pts.length;
    if (n < 5) return null;
    const mx = pts.reduce((a, p) => a + p.instMag, 0) / n;
    const my = pts.reduce((a, p) => a + p.catMag, 0) / n;
    let sxx = 0;
    let sxy = 0;
    for (const p of pts) {
      sxx += (p.instMag - mx) ** 2;
      sxy += (p.instMag - mx) * (p.catMag - my);
    }
    if (sxx <= 1e-9) return null;
    const slope = sxy / sxx;
    const intercept = my - slope * mx;
    const res = pts.map((p) => p.catMag - (intercept + slope * p.instMag));
    const sigma = Math.sqrt(res.reduce((a, r) => a + r * r, 0) / Math.max(1, n - 2));
    fit = { slope, intercept, sigma };
    if (iter < 2 && sigma > 0) {
      const kept = pts.filter((_, i) => Math.abs(res[i]) <= 1.5 * sigma);
      if (kept.length === pts.length) break;
      pts = kept;
    }
  }
  if (!fit || !(fit.slope > 0)) return null;
  return { ...fit, used: pts.length };
}

/**
 * SNR = 7 이 되는 플럭스 (CCD 식 f/√(f/g + n·σ²) = 7 을 f 에 대해 풂)
 */
export function limitingFlux(snr: number, nPix: number, sigma: number, gain: number): number {
  const a = (snr * snr) / gain;
  return (a + Math.sqrt(a * a + 4 * snr * snr * nPix * sigma * sigma)) / 2;
}

// ─── 고도·대기질량 ─────────────────────────────────────────────────────────────
/** 그리니치 평균 항성시 (도), IAU 1982 근사 */
function gmstDeg(date: Date): number {
  const jd = date.getTime() / 86400000 + 2440587.5;
  const t = (jd - 2451545.0) / 36525;
  const g = 280.46061837 + 360.98564736629 * (jd - 2451545.0) + 0.000387933 * t * t - (t * t * t) / 38710000;
  return ((g % 360) + 360) % 360;
}

export function altitudeDeg(raDeg: number, decDeg: number, latDeg: number, lonEastDeg: number, date: Date): number {
  const d2r = Math.PI / 180;
  const lst = gmstDeg(date) + lonEastDeg;
  const ha = (lst - raDeg) * d2r;
  const sinAlt = Math.sin(decDeg * d2r) * Math.sin(latDeg * d2r) + Math.cos(decDeg * d2r) * Math.cos(latDeg * d2r) * Math.cos(ha);
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) / d2r;
}

/** Pickering (2002) 대기질량 */
export function airmassPickering(altDeg: number): number {
  const h = Math.max(0.5, altDeg);
  return 1 / Math.sin(((h + 244 / (165 + 47 * Math.pow(h, 1.1))) * Math.PI) / 180);
}

/**
 * SQM (mag/arcsec²).
 * 영점은 대기 밖 카탈로그 등급으로 맞췄으므로 별빛의 소광 k·X 가 영점에 들어가 있다.
 * 하늘빛은 대기 안에서 생기므로 지상 SQM 측정기 값과 맞추려면 k·X 를 되돌려 더한다.
 */
export function computeSqm(args: {
  zeroPoint: number;
  skyBackground: number;
  pedestal: number;
  pixscaleArcsec: number;
  extinctionMag: number;
}): number | null {
  const sky = args.skyBackground - args.pedestal;
  if (!(sky > 0) || !(args.pixscaleArcsec > 0)) return null;
  return args.zeroPoint - 2.5 * Math.log10(sky / (args.pixscaleArcsec * args.pixscaleArcsec)) + args.extinctionMag;
}

// ─── 전체 분석 ────────────────────────────────────────────────────────────────
export function analyseImageQuality(args: {
  plane: MeasurementPlane;
  /** 솔버 좌표계의 검출 별 */
  stars: { x: number; y: number; fwhm?: number }[];
  maxStars?: number;
  /** 솔버 좌표 1px 의 크기 (″) */
  pixscaleArcsec?: number | null;
  /** detectedStars 인덱스 ↔ 카탈로그 등급 */
  references?: { imgIdx: number; catMag: number }[];
  passbandNote?: string;
  center?: { raDeg: number; decDeg: number } | null;
}): ImageQualityReport {
  const { plane } = args;
  const notes: string[] = [];
  const maxStars = args.maxStars ?? 600;
  const planePixscale = args.pixscaleArcsec ? args.pixscaleArcsec / plane.scale : null;
  const measured: StarMeasurement[] = [];
  for (let i = 0; i < Math.min(args.stars.length, maxStars); i++) {
    const s = args.stars[i];
    // 가우스 별의 HFD ≈ 1.06·FWHM, 조리개 2·HFD ≈ 2.1·FWHM 에 빛의 99% 이상이 들어온다
    const r0 = s.fwhm ? 2.2 * s.fwhm * plane.scale : undefined;
    const m = measureStar(plane, s.x * plane.scale, s.y * plane.scale, 12, r0);
    if (!m || m.flux <= 0) continue;
    if (m.hfdPx < 0.8 || m.hfdPx > 20) continue;
    measured.push({ idx: i, ...m });
  }
  const perStar = new Map<number, StarMeasurement & { calMag?: number }>();
  for (const m of measured) perStar.set(m.idx, { ...m });

  const aberration = analyseAberration(measured, plane.w, plane.h, planePixscale);
  if (!plane.linear) notes.push('JPEG/PNG 처럼 이미 스트레치된 영상이라 HFD·틸트는 참고값입니다. 정확한 값은 FITS 원본이나 16·32비트 선형 TIFF 로 확인하세요.');

  let photometry: PhotometryReport | null = null;
  const bgVals = measured.map((m) => m.background);
  const skyBackground = bgVals.length ? median(bgVals) : median(sampleArray(plane.data));
  const skySigma = measured.length ? median(measured.map((m) => m.backgroundSigma)) : 0;
  {
    const refs = (args.references ?? [])
      .map((r) => ({ r, m: perStar.get(r.imgIdx) }))
      .filter((x) => x.m && !x.m.saturated && x.m.snr >= 10 && Number.isFinite(x.r.catMag)) as {
      r: { imgIdx: number; catMag: number };
      m: StarMeasurement;
    }[];
    const zp = plane.linear
      ? calibrateZeroPoint(refs.map((x) => ({ instMag: -2.5 * Math.log10(x.m.flux), catMag: x.r.catMag })))
      : null;
    let limitingMag: number | null = null;
    if (zp && aberration) {
      const rAp = Math.max(3, 1.5 * aberration.hfdMedianPx);
      const nPix = Math.PI * rAp * rAp;
      const f = limitingFlux(7, nPix, skySigma, plane.gainEPerAdu ?? 1);
      if (f > 0) limitingMag = zp.zeroPoint - 2.5 * Math.log10(f);
    }
    if (zp) {
      for (const [, m] of perStar) m.calMag = zp.zeroPoint - 2.5 * Math.log10(m.flux);
    }

    // 고도 → 대기질량
    let altitude: number | null = null;
    let airmass: number | null = null;
    if (args.center && plane.dateObs && plane.siteLatDeg !== undefined && plane.siteLonDeg !== undefined) {
      const dt = new Date(/Z|[+-]\d\d:?\d\d$/.test(plane.dateObs) ? plane.dateObs : `${plane.dateObs}Z`);
      if (!Number.isNaN(dt.getTime())) {
        altitude = altitudeDeg(args.center.raDeg, args.center.decDeg, plane.siteLatDeg, plane.siteLonDeg, dt);
        if (altitude > 0) airmass = airmassPickering(altitude);
      }
    }
    const extinctionMag = airmass !== null ? 0.2811 * airmass : 0.28;

    const sqmWarnings: string[] = [];
    if (plane.stackCount) sqmWarnings.push(`${plane.stackCount}장 합성 영상입니다. SQM 은 보정 전 원본 1장으로 재야 정확합니다.`);
    if (plane.pedestal === undefined && plane.linear)
      sqmWarnings.push('헤더에 페데스탈(다크 평균)이 없습니다. 다크 프레임 평균값을 입력하지 않으면 SQM 이 실제보다 밝게(작게) 나옵니다.');
    if (altitude === null) sqmWarnings.push('관측 시각·장소(DATE-OBS, SITELAT/SITELONG)가 없어 천정(소광 0.28 mag)으로 가정했습니다.');
    if (!zp) sqmWarnings.push('측광 영점을 구하지 못했습니다 (기준성 3개 이상 필요).');

    const pedestalDefault = plane.pedestal ?? 0;
    const sqm =
      plane.linear && zp && planePixscale
        ? computeSqm({ zeroPoint: zp.zeroPoint, skyBackground, pedestal: pedestalDefault, pixscaleArcsec: planePixscale, extinctionMag })
        : null;

    photometry = {
      linear: plane.linear,
      zeroPoint: zp?.zeroPoint ?? null,
      zeroPointSigma: zp?.sigma ?? null,
      zeroPointStdErr: zp?.stdErr ?? null,
      referenceStarsUsed: zp?.used ?? 0,
      referenceStarsTotal: refs.length,
      passbandNote: args.passbandNote ?? '',
      limitingMag,
      skyBackground,
      skyBackgroundSigma: skySigma,
      pixscaleArcsec: planePixscale,
      extinctionMag,
      airmass,
      altitudeDeg: altitude,
      pedestalDefault,
      sqm,
      sqmWarnings,
      approx: (() => {
        if (plane.linear) return null;
        const fit = fitStretchedPhotometry(refs.map((x) => ({ instMag: -2.5 * Math.log10(x.m.flux), catMag: x.r.catMag })));
        if (!fit) return null;
        // 검출된 별(SNR ≥ 7) 중 어두운 쪽 5% 지점
        const faint = measured.filter((m) => m.snr >= 7 && m.flux > 0).map((m) => -2.5 * Math.log10(m.flux));
        faint.sort((a, b) => b - a);
        const q = faint.length >= 10 ? faint[Math.floor(faint.length * 0.05)] : null;
        return { ...fit, limitingMag: q !== null ? fit.intercept + fit.slope * q : null };
      })(),
    };
  }

  return { measuredStars: measured.length, aberration, photometry, perStar, notes };
}

function sampleArray(a: Float32Array): number[] {
  const step = Math.max(1, Math.floor(a.length / 50000));
  const out: number[] = [];
  for (let i = 0; i < a.length; i += step) out.push(a[i]);
  return out;
}
