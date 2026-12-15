/**
 * 초광각(화각 약 25° ~ 90°) 블라인드 솔버 — 밝은 별 삼각형 해시
 *
 * 전천 quad 인덱스는 quad 지름이 16° 까지이고 어두운 별까지 고르게 뽑아 만들어서,
 * 화각이 50° 를 넘는 사진(예: 마차부자리·페르세우스 일대를 한 장에 담은 사진)에서는
 * 영상의 밝은 별로 만든 quad 와 맞는 인덱스 quad 가 거의 없다.
 * 이런 사진에서는 영상에서 가장 밝은 별들이 곧 하늘의 가장 밝은 별들이므로,
 * 4.4 등보다 밝은 별(약 700개)로 만든 삼각형(변 비율 = 축척·회전과 무관한 코드)을 대조한다.
 *
 *  1. 밝은 별 삼각형 표 (한 번만 만들어 둔다, 한 변 ≤ 36°, 가장 긴 변 ≥ 5°)
 *  2. 영상의 밝은 별 삼각형 코드로 표를 찾아 상사변환 가설을 세운다 (패리티 ±1)
 *  3. 다른 밝은 별이 영상의 밝은 별과 겹치는지 빠르게 본 뒤
 *  4. 6.5 등까지의 별로 TAN WCS 를 적합하고 verify.c 방식 log-odds 로 채택 여부를 정한다
 */
import type { AllSkyIndex, AllSkySolveResult } from './allSkyIndex';
import { allSkyStarToCatalogStar, queryAllSkyCone } from './allSkyIndex';
import {
  computeVerifyLogOdds,
  fitWcsFromMatchedPairs,
  skyCoordsToPixel,
  LOG_ODDS_TO_SOLVE,
  yieldToBrowserIfNeeded,
  computeClockMs,
  type DetectedStarXY,
} from './localPlateSolver';

const D2R = Math.PI / 180;
const BRIGHT_MAG = 4.4;
const VERIFY_MAG = 6.5;
const MAX_SIDE_DEG = 36;
const MIN_LONG_DEG = 5;
const BIN = 0.01;
const NB = Math.round(1 / BIN) + 1;

interface TriTable {
  idx: AllSkyIndex;
  /** 밝은 별 → 전천 인덱스 별 번호 */
  bright: Int32Array;
  bx: Float64Array;
  by: Float64Array;
  bz: Float64Array;
  /** 삼각형: 꼭짓점 3개(밝은 별 번호, 마주 보는 변이 짧은 순), 코드 r1, r2, 긴 변(도) */
  verts: Uint16Array;
  r1: Float32Array;
  r2: Float32Array;
  longDeg: Float32Array;
  /** (r1, r2) 격자 칸 → 삼각형 목록 (CSR) */
  start: Int32Array;
  items: Int32Array;
  /** 검증용 별 (VERIFY_MAG 이하) */
  verify: Int32Array;
}

let cached: TriTable | null = null;

function unit(raDeg: number, decDeg: number): [number, number, number] {
  const ra = raDeg * D2R;
  const de = decDeg * D2R;
  return [Math.cos(de) * Math.cos(ra), Math.cos(de) * Math.sin(ra), Math.sin(de)];
}

function buildTable(idx: AllSkyIndex): TriTable {
  if (cached && cached.idx === idx) return cached;
  const br: number[] = [];
  const ver: number[] = [];
  for (let i = 0; i < idx.n; i++) {
    const m = idx.mag[i];
    if (m <= BRIGHT_MAG) br.push(i);
    if (m <= VERIFY_MAG) ver.push(i);
  }
  br.sort((a, b) => idx.mag[a] - idx.mag[b]);
  const n = br.length;
  const bx = new Float64Array(n);
  const by = new Float64Array(n);
  const bz = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const u = unit(idx.ra[br[k]], idx.dec[br[k]]);
    bx[k] = u[0];
    by[k] = u[1];
    bz[k] = u[2];
  }
  const cosMax = Math.cos(MAX_SIDE_DEG * D2R);
  const ang = new Float32Array(n * n);
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const d = bx[i] * bx[j] + by[i] * by[j] + bz[i] * bz[j];
      const a = d > cosMax ? Math.acos(Math.min(1, d)) / D2R : -1;
      ang[i * n + j] = a;
      ang[j * n + i] = a;
    }
  const V: number[] = [];
  const R1: number[] = [];
  const R2: number[] = [];
  const LG: number[] = [];
  for (let i = 0; i < n; i++) {
    const nb: number[] = [];
    for (let j = i + 1; j < n; j++) if (ang[i * n + j] > 0) nb.push(j);
    for (let a = 0; a < nb.length; a++) {
      const j = nb[a];
      const dij = ang[i * n + j];
      for (let b = a + 1; b < nb.length; b++) {
        const k = nb[b];
        const djk = ang[j * n + k];
        if (djk <= 0) continue;
        const dik = ang[i * n + k];
        // 마주 보는 변: i↔djk, j↔dik, k↔dij
        const tri: [number, number][] = [
          [djk, i],
          [dik, j],
          [dij, k],
        ];
        tri.sort((p, q) => p[0] - q[0]);
        const long = tri[2][0];
        if (long < MIN_LONG_DEG) continue;
        V.push(tri[0][1], tri[1][1], tri[2][1]);
        R1.push(tri[0][0] / long);
        R2.push(tri[1][0] / long);
        LG.push(long);
      }
    }
  }
  const m = LG.length;
  const counts = new Int32Array(NB * NB + 1);
  const cellOf = new Int32Array(m);
  for (let t = 0; t < m; t++) {
    const c = Math.min(NB - 1, Math.floor(R1[t] / BIN)) * NB + Math.min(NB - 1, Math.floor(R2[t] / BIN));
    cellOf[t] = c;
    counts[c + 1]++;
  }
  for (let c = 0; c < NB * NB; c++) counts[c + 1] += counts[c];
  const fill = counts.slice(0, NB * NB);
  const items = new Int32Array(m);
  for (let t = 0; t < m; t++) items[fill[cellOf[t]]++] = t;
  cached = {
    idx,
    bright: Int32Array.from(br),
    bx,
    by,
    bz,
    verts: Uint16Array.from(V),
    r1: Float32Array.from(R1),
    r2: Float32Array.from(R2),
    longDeg: Float32Array.from(LG),
    start: counts,
    items,
    verify: Int32Array.from(ver),
  };
  return cached;
}

/** 단위벡터 c 를 중심으로 한 접평면 기저 */
function tangentBasis(c: [number, number, number]) {
  let e: [number, number, number] = [-c[1], c[0], 0];
  let ne = Math.hypot(e[0], e[1]);
  if (ne < 1e-9) {
    e = [1, 0, 0];
    ne = 1;
  }
  e = [e[0] / ne, e[1] / ne, 0];
  const nv: [number, number, number] = [c[1] * e[2] - c[2] * e[1], c[2] * e[0] - c[0] * e[2], c[0] * e[1] - c[1] * e[0]];
  return { e, n: nv };
}

export async function solveUltraWideField(
  idx: AllSkyIndex,
  detectedStars: DetectedStarXY[],
  W: number,
  H: number,
  opts: { pixscaleRange?: [number, number]; timeBudgetMs?: number } = {}
): Promise<AllSkySolveResult | null> {
  const t0 = computeClockMs();
  // 초광각 사진은 가장 밝은 별 삼각형에서 바로 풀린다(보통 0.3초). 좁은 사진에서 오래 헛돌지 않게 짧게 끊는다.
  const budget = opts.timeBudgetMs ?? 1500;
  const tb = buildTable(idx);
  await yieldToBrowserIfNeeded(8);
  const diag = Math.hypot(W, H);
  // 대각선 화각 20° ~ 130° 에 해당하는 축척만
  const [psMinU, psMaxU] = opts.pixscaleRange ?? [0, Infinity];
  const psMin = Math.max((20 * 3600) / diag, psMinU);
  const psMax = Math.min((130 * 3600) / diag, psMaxU);
  if (psMin > psMax) return null;
  const nTop = Math.min(detectedStars.length, 15);
  if (nTop < 6) return null;
  const top = detectedStars.slice(0, nTop);
  const quick = detectedStars.slice(0, Math.min(detectedStars.length, 45));
  const quickTol = Math.max(4, diag * 0.0045);
  const tol = 0.004;
  const sigma0Px = Math.max(1.5, diag * 0.0012);
  let hypotheses = 0;

  // 영상 삼각형 (밝은 별 순서가 앞선 것부터)
  const imgTris: { v: [number, number, number]; r1: number; r2: number; L: number; rank: number }[] = [];
  for (let a = 0; a < nTop; a++)
    for (let b = a + 1; b < nTop; b++)
      for (let c = b + 1; c < nTop; c++) {
        const P = [top[a], top[b], top[c]];
        const opp: [number, number][] = [
          [Math.hypot(P[1].x - P[2].x, P[1].y - P[2].y), a],
          [Math.hypot(P[0].x - P[2].x, P[0].y - P[2].y), b],
          [Math.hypot(P[0].x - P[1].x, P[0].y - P[1].y), c],
        ];
        opp.sort((p, q) => p[0] - q[0]);
        const L = opp[2][0];
        if (L < diag * 0.15) continue;
        imgTris.push({ v: [opp[0][1], opp[1][1], opp[2][1]], r1: opp[0][0] / L, r2: opp[1][0] / L, L, rank: a + b + c });
      }
  imgTris.sort((p, q) => p.rank - q.rank);

  const cosQuick = Math.cos(Math.min(89, (diag / 2) * (psMax / 3600) * 1.1) * D2R);

  for (const it of imgTris) {
    const zx = it.v.map((k) => top[k].x);
    const zy = it.v.map((k) => top[k].y);
    const c1lo = Math.max(0, Math.floor((it.r1 - tol) / BIN));
    const c1hi = Math.min(NB - 1, Math.floor((it.r1 + tol) / BIN));
    const c2lo = Math.max(0, Math.floor((it.r2 - tol) / BIN));
    const c2hi = Math.min(NB - 1, Math.floor((it.r2 + tol) / BIN));
    for (let c1 = c1lo; c1 <= c1hi; c1++)
      for (let c2 = c2lo; c2 <= c2hi; c2++) {
        const cell = c1 * NB + c2;
        for (let p = tb.start[cell]; p < tb.start[cell + 1]; p++) {
          const t = tb.items[p];
          if (Math.abs(tb.r1[t] - it.r1) > tol || Math.abs(tb.r2[t] - it.r2) > tol) continue;
          const scale = (tb.longDeg[t] * 3600) / it.L;
          if (scale < psMin || scale > psMax) continue;
          const vs = [tb.verts[3 * t], tb.verts[3 * t + 1], tb.verts[3 * t + 2]];
          // 삼각형 무게중심을 접점으로
          let cx = 0;
          let cy = 0;
          let cz = 0;
          for (const k of vs) {
            cx += tb.bx[k];
            cy += tb.by[k];
            cz += tb.bz[k];
          }
          const cn = Math.hypot(cx, cy, cz);
          const cvec: [number, number, number] = [cx / cn, cy / cn, cz / cn];
          const { e, n } = tangentBasis(cvec);
          const wx: number[] = [];
          const wy: number[] = [];
          for (const k of vs) {
            const d = tb.bx[k] * cvec[0] + tb.by[k] * cvec[1] + tb.bz[k] * cvec[2];
            wx.push((tb.bx[k] * e[0] + tb.by[k] * e[1] + tb.bz[k] * e[2]) / d);
            wy.push((tb.bx[k] * n[0] + tb.by[k] * n[1] + tb.bz[k] * n[2]) / d);
          }
          if ((hypotheses & 255) === 0 && computeClockMs() - t0 > budget) return null;
          for (const par of [1, -1]) {
            hypotheses++;
            // z = a·w + b (복소수 상사변환), 패리티 −1 이면 w 의 켤레
            const wyp = wy.map((y) => y * par);
            const mwx = (wx[0] + wx[1] + wx[2]) / 3;
            const mwy = (wyp[0] + wyp[1] + wyp[2]) / 3;
            const mzx = (zx[0] + zx[1] + zx[2]) / 3;
            const mzy = (zy[0] + zy[1] + zy[2]) / 3;
            let nr = 0;
            let ni = 0;
            let dd = 0;
            for (let k = 0; k < 3; k++) {
              const ax = wx[k] - mwx;
              const ay = wyp[k] - mwy;
              const bxx = zx[k] - mzx;
              const byy = zy[k] - mzy;
              // (b · conj(a))
              nr += bxx * ax + byy * ay;
              ni += byy * ax - bxx * ay;
              dd += ax * ax + ay * ay;
            }
            if (dd <= 0) continue;
            const ar = nr / dd;
            const ai = ni / dd;
            const bR = mzx - (ar * mwx - ai * mwy);
            const bI = mzy - (ar * mwy + ai * mwx);
            const proj = (x: number, y: number) => ({ x: ar * x - ai * y * par + bR, y: ar * y * par + ai * x + bI });
            let bad = false;
            for (let k = 0; k < 3 && !bad; k++) {
              const q = proj(wx[k], wy[k]);
              if (Math.hypot(q.x - zx[k], q.y - zy[k]) > quickTol * 1.5) bad = true;
            }
            if (bad) continue;
            // 다른 밝은 별이 영상의 밝은 별과 겹치는지
            let hits = 0;
            const used = new Set<number>(it.v.map((k) => k));
            const pairs: { x: number; y: number; raDeg: number; decDeg: number }[] = it.v.map((k, m) => ({
              x: top[k].x,
              y: top[k].y,
              raDeg: idx.ra[tb.bright[vs[m]]],
              decDeg: idx.dec[tb.bright[vs[m]]],
            }));
            for (let k = 0; k < tb.bright.length; k++) {
              if (vs.includes(k)) continue;
              const d = tb.bx[k] * cvec[0] + tb.by[k] * cvec[1] + tb.bz[k] * cvec[2];
              if (d < cosQuick) continue;
              const x = (tb.bx[k] * e[0] + tb.by[k] * e[1] + tb.bz[k] * e[2]) / d;
              const y = (tb.bx[k] * n[0] + tb.by[k] * n[1] + tb.bz[k] * n[2]) / d;
              const q = proj(x, y);
              if (q.x < 0 || q.y < 0 || q.x >= W || q.y >= H) continue;
              let bi = -1;
              let bd = quickTol;
              for (let s = 0; s < quick.length; s++) {
                if (used.has(s)) continue;
                const dist = Math.hypot(quick[s].x - q.x, quick[s].y - q.y);
                if (dist < bd) {
                  bd = dist;
                  bi = s;
                }
              }
              if (bi >= 0) {
                hits++;
                used.add(bi);
                pairs.push({ x: quick[bi].x, y: quick[bi].y, raDeg: idx.ra[tb.bright[k]], decDeg: idx.dec[tb.bright[k]] });
              }
            }
            if (hits < 5) continue;
            const res = refine(idx, tb, detectedStars, W, H, pairs, sigma0Px);
            if (res) return { ...res, hypothesesTested: hypotheses, quadsTried: imgTris.length };
          }
        }
      }
    await yieldToBrowserIfNeeded(8);
    if (computeClockMs() - t0 > budget) break;
  }
  return null;
}

function refine(
  idx: AllSkyIndex,
  tb: TriTable,
  detectedStars: DetectedStarXY[],
  W: number,
  H: number,
  seedPairs: { x: number; y: number; raDeg: number; decDeg: number }[],
  sigma0Px: number
): Omit<AllSkySolveResult, 'hypothesesTested' | 'quadsTried'> | null {
  const mean = seedPairs.reduce(
    (acc, p) => {
      const u = unit(p.raDeg, p.decDeg);
      return [acc[0] + u[0], acc[1] + u[1], acc[2] + u[2]];
    },
    [0, 0, 0]
  );
  const ra0 = ((Math.atan2(mean[1], mean[0]) / D2R) % 360 + 360) % 360;
  const dec0 = Math.asin(mean[2] / Math.hypot(mean[0], mean[1], mean[2])) / D2R;
  let fit = fitWcsFromMatchedPairs(seedPairs, W, H, ra0, dec0);
  if (!fit) return null;
  let finalPairs: { imgIdx: number; star: number }[] = [];
  let finalLogOdds = -Infinity;
  for (let iter = 0; iter < 3; iter++) {
    const cal = fit.calibration;
    const ref: { x: number; y: number }[] = [];
    const star: number[] = [];
    const cosR = Math.cos(Math.min(89, cal.radius * 1.05) * D2R);
    const c = unit(cal.ra, cal.dec);
    for (let s = 0; s < tb.verify.length; s++) {
      const i = tb.verify[s];
      const u = unit(idx.ra[i], idx.dec[i]);
      if (u[0] * c[0] + u[1] * c[1] + u[2] * c[2] < cosR) continue;
      const p = skyCoordsToPixel(idx.ra[i], idx.dec[i], W, H, cal);
      if (!p || p.x < 0 || p.y < 0 || p.x >= W || p.y >= H) continue;
      ref.push(p);
      star.push(i);
    }
    if (ref.length < 8) return null;
    // 밝은 기준별부터 (검출 별 수의 3배까지만) — 어두운 별이 너무 많으면 우연 일치가 늘어난다
    const orderRef = ref.map((_, k) => k).sort((a, b) => idx.mag[star[a]] - idx.mag[star[b]]);
    const keep = orderRef.slice(0, Math.max(30, Math.min(ref.length, detectedStars.length * 2)));
    const refK = keep.map((k) => ref[k]);
    const starK = keep.map((k) => star[k]);
    const nT = Math.min(detectedStars.length, Math.max(40, refK.length * 2));
    const v = computeVerifyLogOdds(detectedStars.slice(0, nT), refK, W, H, sigma0Px);
    if (v.matches.length < 8) return null;
    finalLogOdds = v.logOdds;
    finalPairs = v.matches.map((m) => ({ imgIdx: m.ti, star: starK[m.ri] }));
    const refit = fitWcsFromMatchedPairs(
      finalPairs.map((p) => ({ x: detectedStars[p.imgIdx].x, y: detectedStars[p.imgIdx].y, raDeg: idx.ra[p.star], decDeg: idx.dec[p.star] })),
      W,
      H,
      cal.ra,
      cal.dec
    );
    if (!refit) break;
    fit = refit;
  }
  const diag = Math.hypot(W, H);
  if (finalLogOdds < LOG_ODDS_TO_SOLVE || fit.rmsPx > Math.max(3.6, diag * 0.003)) return null;
  const pool = queryAllSkyCone(idx, fit.calibration.ra, fit.calibration.dec, Math.min(60, fit.calibration.radius * 1.05))
    .filter((i) => idx.mag[i] <= VERIFY_MAG)
    .map((i) => allSkyStarToCatalogStar(idx, i));
  return {
    calibration: fit.calibration,
    matchedPairs: finalPairs.map((p) => ({ imgIdx: p.imgIdx, catStar: allSkyStarToCatalogStar(idx, p.star) })),
    logOdds: finalLogOdds,
    rmsPx: fit.rmsPx,
    referencePool: pool,
  };
}
