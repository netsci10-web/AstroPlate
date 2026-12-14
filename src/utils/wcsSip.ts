/**
 * TAN-SIP 왜곡 적합 (Shupe et al. 2005, "The SIP Convention for Representing Distortion in FITS Image Headers")
 *
 *   u = x − CRPIX1, v = y − CRPIX2   (픽셀, 이 앱의 0-기준 좌표에서 CRPIX = 영상 중심)
 *   [ξ, η] = CD · [u + f(u,v), v + g(u,v)],   f = Σ A_pq u^p v^q,  g = Σ B_pq u^p v^q  (2 ≤ p+q ≤ 차수)
 *
 * astrometry.net fit-wcs.c 와 같은 방법: 접평면 좌표 (ξ, η) 를 픽셀 다항식으로 최소제곱 적합한 뒤
 * 1차 항을 CD 로, 고차 항에 CD⁻¹ 을 곱해 SIP 계수 A, B 로 바꾼다. 상수항은 CRVAL 이동으로 흡수한다.
 */
import type { AstrometryCalibration, SipDistortion } from '../types/astronomy';

const D2R = Math.PI / 180;

function toTangent(ra: number, dec: number, ra0: number, dec0: number): [number, number] | null {
  const a = ra * D2R;
  const d = dec * D2R;
  const a0 = ra0 * D2R;
  const d0 = dec0 * D2R;
  const cosc = Math.sin(d0) * Math.sin(d) + Math.cos(d0) * Math.cos(d) * Math.cos(a - a0);
  if (cosc <= 0.05) return null;
  return [
    ((Math.cos(d) * Math.sin(a - a0)) / cosc) / D2R,
    ((Math.cos(d0) * Math.sin(d) - Math.sin(d0) * Math.cos(d) * Math.cos(a - a0)) / cosc) / D2R,
  ];
}

function fromTangent(xi: number, eta: number, ra0: number, dec0: number): { ra: number; dec: number } {
  const x = xi * D2R;
  const y = eta * D2R;
  const rho = Math.hypot(x, y);
  if (rho < 1e-15) return { ra: ra0, dec: dec0 };
  const c = Math.atan(rho);
  const d0 = dec0 * D2R;
  const dec = Math.asin(Math.cos(c) * Math.sin(d0) + (y * Math.sin(c) * Math.cos(d0)) / rho);
  const ra = ra0 * D2R + Math.atan2(x * Math.sin(c), rho * Math.cos(d0) * Math.cos(c) - y * Math.sin(d0) * Math.sin(c));
  return { ra: ((((ra / D2R) % 360) + 360) % 360), dec: dec / D2R };
}

/** 다항식 항 목록 (p, q), p+q ≤ order */
function terms(order: number): [number, number][] {
  const t: [number, number][] = [];
  for (let s = 0; s <= order; s++) for (let p = s; p >= 0; p--) t.push([p, s - p]);
  return t;
}

/** 정규방정식 + 가우스 소거 (작은 행렬) */
function lstsq(rows: number[][], rhs: number[]): number[] | null {
  const n = rows[0].length;
  const ata = Array.from({ length: n }, () => new Array(n).fill(0));
  const atb = new Array(n).fill(0);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let i = 0; i < n; i++) {
      atb[i] += row[i] * rhs[r];
      for (let j = 0; j < n; j++) ata[i][j] += row[i] * row[j];
    }
  }
  for (let i = 0; i < n; i++) {
    let piv = i;
    for (let k = i + 1; k < n; k++) if (Math.abs(ata[k][i]) > Math.abs(ata[piv][i])) piv = k;
    if (Math.abs(ata[piv][i]) < 1e-300) return null;
    [ata[i], ata[piv]] = [ata[piv], ata[i]];
    [atb[i], atb[piv]] = [atb[piv], atb[i]];
    for (let k = i + 1; k < n; k++) {
      const f = ata[k][i] / ata[i][i];
      for (let j = i; j < n; j++) ata[k][j] -= f * ata[i][j];
      atb[k] -= f * atb[i];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = atb[i];
    for (let j = i + 1; j < n; j++) s -= ata[i][j] * x[j];
    x[i] = s / ata[i][i];
  }
  return x;
}

/** SIP 보정을 포함한 픽셀(0-기준) → 하늘 */
export function sipPixelToSky(x: number, y: number, sip: SipDistortion): { ra: number; dec: number } {
  const u = x - sip.crpix[0];
  const v = y - sip.crpix[1];
  let f = 0;
  let g = 0;
  for (const [p, q, a] of sip.a) f += a * Math.pow(u, p) * Math.pow(v, q);
  for (const [p, q, b] of sip.b) g += b * Math.pow(u, p) * Math.pow(v, q);
  const U = u + f;
  const V = v + g;
  const xi = sip.cd[0][0] * U + sip.cd[0][1] * V;
  const eta = sip.cd[1][0] * U + sip.cd[1][1] * V;
  return fromTangent(xi, eta, sip.crval[0], sip.crval[1]);
}

/** 하늘 → SIP 포함 픽셀 (뉴턴 반복으로 역변환) */
export function sipSkyToPixel(ra: number, dec: number, sip: SipDistortion): { x: number; y: number } | null {
  const t = toTangent(ra, dec, sip.crval[0], sip.crval[1]);
  if (!t) return null;
  const [c11, c12] = sip.cd[0];
  const [c21, c22] = sip.cd[1];
  const det = c11 * c22 - c12 * c21;
  if (!det) return null;
  // 선형 해 (U, V)
  const U = (c22 * t[0] - c12 * t[1]) / det;
  const V = (-c21 * t[0] + c11 * t[1]) / det;
  let u = U;
  let v = V;
  for (let it = 0; it < 12; it++) {
    let f = 0;
    let g = 0;
    let fu = 0;
    let fv = 0;
    let gu = 0;
    let gv = 0;
    for (const [p, q, a] of sip.a) {
      f += a * Math.pow(u, p) * Math.pow(v, q);
      if (p > 0) fu += a * p * Math.pow(u, p - 1) * Math.pow(v, q);
      if (q > 0) fv += a * q * Math.pow(u, p) * Math.pow(v, q - 1);
    }
    for (const [p, q, b] of sip.b) {
      g += b * Math.pow(u, p) * Math.pow(v, q);
      if (p > 0) gu += b * p * Math.pow(u, p - 1) * Math.pow(v, q);
      if (q > 0) gv += b * q * Math.pow(u, p) * Math.pow(v, q - 1);
    }
    const r1 = u + f - U;
    const r2 = v + g - V;
    const j11 = 1 + fu;
    const j12 = fv;
    const j21 = gu;
    const j22 = 1 + gv;
    const jd = j11 * j22 - j12 * j21;
    if (!jd) break;
    const du = (j22 * r1 - j12 * r2) / jd;
    const dv = (-j21 * r1 + j11 * r2) / jd;
    u -= du;
    v -= dv;
    if (Math.abs(du) + Math.abs(dv) < 1e-6) break;
  }
  return { x: u + sip.crpix[0], y: v + sip.crpix[1] };
}

/**
 * 일치 쌍으로 TAN-SIP 을 적합한다.
 * 별이 충분하지 않거나(차수 2: 15개 미만) 잔차가 의미 있게 줄지 않으면 null (상사변환 TAN 유지).
 */
export function fitSipFromPairs(
  pairs: { x: number; y: number; raDeg: number; decDeg: number }[],
  cal: AstrometryCalibration,
  imageWidth: number,
  imageHeight: number,
  tanRmsPx: number
): SipDistortion | null {
  const order = pairs.length >= 60 ? 3 : pairs.length >= 15 ? 2 : 0;
  if (order === 0) return null;
  const T = terms(order);
  const crpix: [number, number] = [imageWidth / 2, imageHeight / 2];
  let crval: [number, number] = [cal.ra, cal.dec];

  let coefX: number[] | null = null;
  let coefY: number[] | null = null;
  for (let iter = 0; iter < 3; iter++) {
    const rows: number[][] = [];
    const bx: number[] = [];
    const by: number[] = [];
    for (const p of pairs) {
      const t = toTangent(p.raDeg, p.decDeg, crval[0], crval[1]);
      if (!t) continue;
      const u = p.x - crpix[0];
      const v = p.y - crpix[1];
      rows.push(T.map(([a, b]) => Math.pow(u, a) * Math.pow(v, b)));
      bx.push(t[0]);
      by.push(t[1]);
    }
    if (rows.length < T.length + 4) return null;
    coefX = lstsq(rows, bx);
    coefY = lstsq(rows, by);
    if (!coefX || !coefY) return null;
    // 상수항(영상 중심의 접평면 좌표) 만큼 CRVAL 이동 후 다시 적합
    const shifted = fromTangent(coefX[0], coefY[0], crval[0], crval[1]);
    crval = [shifted.ra, shifted.dec];
    if (Math.hypot(coefX[0], coefY[0]) * 3600 < 1e-3) break;
  }
  if (!coefX || !coefY) return null;

  // 1차 항 → CD,  고차 항 → CD⁻¹ 를 곱해 SIP A, B
  const iU = T.findIndex(([a, b]) => a === 1 && b === 0);
  const iV = T.findIndex(([a, b]) => a === 0 && b === 1);
  const cd: [[number, number], [number, number]] = [
    [coefX[iU], coefX[iV]],
    [coefY[iU], coefY[iV]],
  ];
  const det = cd[0][0] * cd[1][1] - cd[0][1] * cd[1][0];
  if (!det) return null;
  const inv = [
    [cd[1][1] / det, -cd[0][1] / det],
    [-cd[1][0] / det, cd[0][0] / det],
  ];
  const a: [number, number, number][] = [];
  const b: [number, number, number][] = [];
  T.forEach(([p, q], k) => {
    if (p + q < 2) return;
    a.push([p, q, inv[0][0] * coefX![k] + inv[0][1] * coefY![k]]);
    b.push([p, q, inv[1][0] * coefX![k] + inv[1][1] * coefY![k]]);
  });

  const sip: SipDistortion = { order, crpix, crval, cd, a, b, rmsPx: 0, tanRmsPx: tanRmsPx };
  let se = 0;
  let n = 0;
  for (const p of pairs) {
    const px = sipSkyToPixel(p.raDeg, p.decDeg, sip);
    if (!px) continue;
    se += (px.x - p.x) ** 2 + (px.y - p.y) ** 2;
    n++;
  }
  if (!n) return null;
  sip.rmsPx = Math.sqrt(se / n);
  // 자유도 보정: 계수 수가 늘어난 만큼 잔차가 줄어드는 것은 당연하므로, 자유도로 나눈 잔차가 10% 이상 줄 때만 채택
  const dofTan = Math.max(1, 2 * pairs.length - 4);
  const dofSip = Math.max(1, 2 * pairs.length - 2 * T.length);
  const tanVar = (tanRmsPx * tanRmsPx * 2 * pairs.length) / dofTan;
  const sipVar = (sip.rmsPx * sip.rmsPx * 2 * n) / dofSip;
  if (!(sipVar < tanVar * 0.81)) return null;
  sip.rmsPx = Number(sip.rmsPx.toFixed(3));
  return sip;
}

/**
 * 역방향 SIP 계수 AP, BP (중간좌표 U,V → 픽셀 u,v):  u = U + Σ AP_pq U^p V^q,  v = V + Σ BP_pq U^p V^q
 * astrometry.net(sip-utils) 처럼 영상 전체 격자에서 순방향을 계산한 뒤 최소제곱으로 적합하고,
 * 차수는 순방향 + 1 로 둔다. 외부 프로그램(ASTAP·PixInsight·Aladin·DS9)이 하늘 → 픽셀을 반복 계산 없이 구할 수 있다.
 */
export function fitInverseSip(
  sip: SipDistortion,
  imageWidth: number,
  imageHeight: number
): { order: number; ap: [number, number, number][]; bp: [number, number, number][]; maxErrPx: number } | null {
  const order = sip.order + 1;
  const T = terms(order);
  const N = 24;
  const rows: number[][] = [];
  const bu: number[] = [];
  const bv: number[] = [];
  const samples: [number, number, number, number][] = [];
  for (let iy = 0; iy <= N; iy++) {
    for (let ix = 0; ix <= N; ix++) {
      const u = (ix / N) * imageWidth - sip.crpix[0];
      const v = (iy / N) * imageHeight - sip.crpix[1];
      let f = 0;
      let g = 0;
      for (const [p, q, a] of sip.a) f += a * Math.pow(u, p) * Math.pow(v, q);
      for (const [p, q, b] of sip.b) g += b * Math.pow(u, p) * Math.pow(v, q);
      const U = u + f;
      const V = v + g;
      rows.push(T.map(([p, q]) => Math.pow(U, p) * Math.pow(V, q)));
      bu.push(u - U);
      bv.push(v - V);
      samples.push([u, v, U, V]);
    }
  }
  const cu = lstsq(rows, bu);
  const cv = lstsq(rows, bv);
  if (!cu || !cv) return null;
  const ap: [number, number, number][] = T.map(([p, q], k) => [p, q, cu[k]]);
  const bp: [number, number, number][] = T.map(([p, q], k) => [p, q, cv[k]]);
  let maxErr = 0;
  for (const [u, v, U, V] of samples) {
    let du = 0;
    let dv = 0;
    for (const [p, q, c] of ap) du += c * Math.pow(U, p) * Math.pow(V, q);
    for (const [p, q, c] of bp) dv += c * Math.pow(U, p) * Math.pow(V, q);
    maxErr = Math.max(maxErr, Math.hypot(U + du - u, V + dv - v));
  }
  return { order, ap, bp, maxErrPx: maxErr };
}

/** FITS WCS 헤더 카드 (TAN 또는 TAN-SIP). 원본 해상도로 환산해 내보낼 수 있다 */
export function buildWcsHeaderCards(
  cal: AstrometryCalibration,
  imageWidth: number,
  imageHeight: number,
  options: { toSourceResolution?: boolean } = {}
): string[] {
  const k =
    options.toSourceResolution && cal.source_width && cal.source_width > 0 ? cal.source_width / imageWidth : 1;
  const W = Math.round(imageWidth * k);
  const H = Math.round(imageHeight * k);
  const card = (key: string, val: string, comment: string) =>
    `${key.padEnd(8, ' ')}= ${val.padStart(20, ' ')} / ${comment}`.padEnd(80, ' ').slice(0, 80);
  const str = (key: string, val: string, comment: string) =>
    `${key.padEnd(8, ' ')}= '${val.padEnd(8, ' ')}'${' '.repeat(Math.max(1, 20 - val.length - 2))}/ ${comment}`
      .padEnd(80, ' ')
      .slice(0, 80);
  // 처리 좌표 x_p(0-기준 화소 중심) ↔ 원본 x_o: x_o = (x_p + 0.5)·k − 0.5,  FITS 1-기준 = 0-기준 + 1
  const toFitsPix = (xp: number) => (xp + 0.5) * k - 0.5 + 1;

  let cd: number[][];
  let crval: [number, number];
  let crpixP: [number, number];
  if (cal.sip) {
    cd = cal.sip.cd.map((r) => r.map((v) => v / k));
    crval = cal.sip.crval;
    crpixP = cal.sip.crpix;
  } else {
    const t = (cal.orientation || 0) * D2R;
    const p = cal.parity || 1;
    const s = (cal.pixscale || 1) / 3600 / k;
    cd = [
      [-p * s * Math.cos(t), s * Math.sin(t)],
      [-p * s * Math.sin(t), -s * Math.cos(t)],
    ];
    crval = [cal.ra, cal.dec];
    crpixP = [imageWidth / 2, imageHeight / 2];
  }
  const cards = [
    card('SIMPLE', 'T', 'AstroPlate WCS header'),
    card('BITPIX', '8', ''),
    card('NAXIS', '0', 'WCS header only'),
    card('WCSAXES', '2', ''),
    str('CTYPE1', cal.sip ? 'RA---TAN-SIP' : 'RA---TAN', 'gnomonic projection' + (cal.sip ? ' + SIP' : '')),
    str('CTYPE2', cal.sip ? 'DEC--TAN-SIP' : 'DEC--TAN', ''),
    str('CUNIT1', 'deg', ''),
    str('CUNIT2', 'deg', ''),
    str('RADESYS', 'ICRS', ''),
    card('EQUINOX', '2000.0', ''),
    card('CRPIX1', toFitsPix(crpixP[0]).toFixed(4), 'FITS 1-based; row 1 = top row (JPEG order)'),
    card('CRPIX2', toFitsPix(crpixP[1]).toFixed(4), ''),
    card('CRVAL1', crval[0].toFixed(8), 'deg'),
    card('CRVAL2', crval[1].toFixed(8), 'deg'),
    card('CD1_1', cd[0][0].toExponential(10), ''),
    card('CD1_2', cd[0][1].toExponential(10), ''),
    card('CD2_1', cd[1][0].toExponential(10), ''),
    card('CD2_2', cd[1][1].toExponential(10), ''),
    card('IMAGEW', String(W), 'image width (px)'),
    card('IMAGEH', String(H), 'image height (px)'),
  ];
  if (cal.sip) {
    cards.push(card('A_ORDER', String(cal.sip.order), 'SIP polynomial order'));
    for (const [p, q, a] of cal.sip.a) cards.push(card(`A_${p}_${q}`, (a / Math.pow(k, p + q - 1)).toExponential(10), ''));
    cards.push(card('B_ORDER', String(cal.sip.order), ''));
    for (const [p, q, b] of cal.sip.b) cards.push(card(`B_${p}_${q}`, (b / Math.pow(k, p + q - 1)).toExponential(10), ''));
    // 역방향 계수 (AP, BP) — 원본 해상도 단위로 같은 방식(÷k^(p+q−1))으로 환산
    const inv = fitInverseSip(cal.sip, imageWidth, imageHeight);
    if (inv) {
      cards.push(card('AP_ORDER', String(inv.order), `inverse SIP, max err ${(inv.maxErrPx * k).toFixed(3)} px`));
      for (const [p, q, c] of inv.ap) cards.push(card(`AP_${p}_${q}`, (c / Math.pow(k, p + q - 1)).toExponential(10), ''));
      cards.push(card('BP_ORDER', String(inv.order), ''));
      for (const [p, q, c] of inv.bp) cards.push(card(`BP_${p}_${q}`, (c / Math.pow(k, p + q - 1)).toExponential(10), ''));
    }
  }
  cards.push('END'.padEnd(80, ' '));
  return cards;
}
