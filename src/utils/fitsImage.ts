/**
 * 최소 FITS 영상 리더 (브라우저용)
 * - BITPIX 8 / 16 / 32 / -32 / -64, BZERO·BSCALE 적용
 * - NAXIS3 = 3 인 RGB 큐브, 또는 2차원 단색/베이어(RAW) 영상
 * - 베이어 영상(BAYERPAT 키워드)은 2×2 슈퍼픽셀로 묶어 색 보간 없이 휘도 영상으로 만든다
 *   (별 위치 측정에는 충분하며 해상도는 절반이 된다)
 * - 헤더에서 촬영 지향 좌표·대상 이름·화각 정보를 읽어 플레이트 솔빙 힌트로 쓴다
 *
 * FITS 표준: 2880바이트 블록, 80자 카드, 데이터는 빅엔디언 (NASA FITS Standard 4.0)
 */

export interface FitsHeader {
  [key: string]: string | number | boolean;
}

export interface FitsPointingHint {
  raDeg?: number;
  decDeg?: number;
  objectName?: string;
  /** 헤더(초점거리·픽셀크기 또는 CDELT/CD)로 계산한 픽셀 스케일 (원본 픽셀 기준, ″/px) */
  pixscaleArcsec?: number;
  /** 헤더에 이미 WCS(CTYPE RA---TAN…)가 있는지 */
  hasWcs: boolean;
  source: string[];
}

export interface DecodedFitsImage {
  width: number;
  height: number;
  /** 베이어 2×2 묶음 등으로 원본보다 작아졌을 때의 배율 (원본 픽셀 = 이 영상 픽셀 × binFactor) */
  binFactor: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
  header: FitsHeader;
  hint: FitsPointingHint;
  /**
   * 스트레치하지 않은 선형 휘도(ADU, 화면 표시 방향 = 위가 첫 행).
   * 측광·HFD·SQM 은 반드시 이 값으로 계산한다 (ASTAP: 스트레치한 영상으로 측광하지 말 것).
   * 베이어 영상은 2×2 합, RGB 큐브는 세 평면의 평균.
   */
  linear: Float32Array;
  /** 측광에 필요한 헤더 값 */
  photometry: FitsPhotometryMeta;
}

export interface FitsPhotometryMeta {
  /** 포화 기준 ADU (SATURATE/DATAMAX, 없으면 정수형 BITPIX 최댓값). 선형 평면 단위(베이어 합이면 ×4) */
  saturationLevel: number | null;
  exposureSec?: number;
  /** DATE-OBS / DATE-AVG (UTC) */
  dateObs?: string;
  siteLatDeg?: number;
  siteLonDeg?: number;
  /** 헤더의 PEDESTAL/OFFSET 값 (선형 평면 단위). 없으면 undefined */
  pedestal?: number;
  /** e-/ADU (EGAIN/GAIN 이 e-/ADU 로 보일 때만) */
  gainEPerAdu?: number;
  /** 여러 장을 합친 영상이면 장 수 (STACKCNT/NCOMBINE/SNAPSHOT) */
  stackCount?: number;
  /** 베이어 2×2 합 등으로 원본 ADU 의 몇 배를 더했는지 */
  sumFactor: number;
}

const BLOCK = 2880;

export function isFitsBuffer(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 80) return false;
  const head = new TextDecoder('ascii').decode(new Uint8Array(buf, 0, 30));
  return /^SIMPLE\s*=\s*T/.test(head);
}

function parseHeader(bytes: Uint8Array, offset: number): { header: FitsHeader; dataStart: number } {
  const header: FitsHeader = {};
  const dec = new TextDecoder('ascii');
  let pos = offset;
  while (pos + 80 <= bytes.length) {
    const card = dec.decode(bytes.subarray(pos, pos + 80));
    pos += 80;
    const key = card.slice(0, 8).trim();
    if (key === 'END') break;
    if (card[8] !== '=') continue;
    const rest = card.slice(10);
    let value: string | number | boolean;
    const trimmed = rest.trim();
    if (trimmed.startsWith("'")) {
      const end = trimmed.indexOf("'", 1);
      value = trimmed.slice(1, end > 0 ? end : undefined).trim();
    } else {
      const raw = trimmed.split('/')[0].trim();
      if (raw === 'T') value = true;
      else if (raw === 'F') value = false;
      else {
        const n = Number(raw.replace(/D/i, 'E'));
        value = Number.isFinite(n) ? n : raw;
      }
    }
    if (!(key in header)) header[key] = value;
  }
  const dataStart = offset + Math.ceil((pos - offset) / BLOCK) * BLOCK;
  return { header, dataStart };
}

/** "05 35 17.3" / "05:35:17.3" / "5h35m17.3s" → 도 (시 단위면 ×15) */
export function parseSexagesimal(text: string, isHours: boolean): number | null {
  const t = String(text).trim();
  if (!t) return null;
  if (/^[+-]?\d+(\.\d+)?$/.test(t)) {
    const v = Number(t);
    return isHours && !/\./.test(t) && Math.abs(v) <= 24 ? v * 15 : v;
  }
  const m = t.match(/^([+-])?\s*(\d+(?:\.\d+)?)[\s:hHdD°]+(\d+(?:\.\d+)?)(?:[\s:mM′']+(\d+(?:\.\d+)?))?/);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const v = Number(m[2]) + Number(m[3]) / 60 + (m[4] ? Number(m[4]) / 3600 : 0);
  return sign * v * (isHours ? 15 : 1);
}

function num(h: FitsHeader, k: string): number | undefined {
  const v = h[k];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function extractFitsPointingHint(h: FitsHeader): FitsPointingHint {
  const hint: FitsPointingHint = { hasWcs: false, source: [] };
  const ctype1 = String(h['CTYPE1'] ?? '');
  if (/^RA--/.test(ctype1) && num(h, 'CRVAL1') !== undefined && num(h, 'CRVAL2') !== undefined) {
    hint.hasWcs = true;
    hint.raDeg = num(h, 'CRVAL1');
    hint.decDeg = num(h, 'CRVAL2');
    hint.source.push('CRVAL1/CRVAL2 (WCS)');
    const cd11 = num(h, 'CD1_1') ?? num(h, 'CDELT1');
    const cd21 = num(h, 'CD2_1') ?? 0;
    if (cd11 !== undefined) hint.pixscaleArcsec = Math.hypot(cd11, cd21) * 3600;
  }
  if (hint.raDeg === undefined) {
    const raKeys: [string, boolean][] = [
      ['RA', false],
      ['OBJCTRA', true],
      ['RA_OBJ', false],
      ['TELRA', false],
    ];
    const decKeys = ['DEC', 'OBJCTDEC', 'DEC_OBJ', 'TELDEC'];
    for (let i = 0; i < raKeys.length; i++) {
      const [rk, isSexHours] = raKeys[i];
      const rv = h[rk];
      const dv = h[decKeys[i]];
      if (rv === undefined || dv === undefined) continue;
      let ra: number | null;
      if (typeof rv === 'number') ra = rv;
      else ra = parseSexagesimal(rv as string, isSexHours || /[:hH\s]/.test(String(rv).trim()));
      const decv = typeof dv === 'number' ? dv : parseSexagesimal(String(dv), false);
      if (ra !== null && decv !== null && decv >= -90 && decv <= 90) {
        hint.raDeg = ((ra % 360) + 360) % 360;
        hint.decDeg = decv;
        hint.source.push(`${rk}/${decKeys[i]}`);
        break;
      }
    }
  }
  const obj = h['OBJECT'];
  if (typeof obj === 'string' && obj.trim()) {
    hint.objectName = obj.trim();
    hint.source.push('OBJECT');
  }
  if (hint.pixscaleArcsec === undefined) {
    const focal = num(h, 'FOCALLEN');
    const pix = num(h, 'XPIXSZ') ?? num(h, 'PIXSIZE1') ?? num(h, 'PIXSIZE');
    const bin = num(h, 'XBINNING') ?? 1;
    if (focal && focal > 0 && pix && pix > 0) {
      // 픽셀 스케일(″/px) = 206.265 × 픽셀크기(µm) × 비닝 / 초점거리(mm)
      hint.pixscaleArcsec = (206.265 * pix * bin) / focal;
      hint.source.push('FOCALLEN/XPIXSZ');
    }
  }
  return hint;
}

function readPlane(
  view: DataView,
  start: number,
  n: number,
  bitpix: number,
  bscale: number,
  bzero: number
): Float32Array {
  const out = new Float32Array(n);
  const bpp = Math.abs(bitpix) / 8;
  for (let i = 0; i < n; i++) {
    const p = start + i * bpp;
    let v: number;
    switch (bitpix) {
      case 8:
        v = view.getUint8(p);
        break;
      case 16:
        v = view.getInt16(p, false);
        break;
      case 32:
        v = view.getInt32(p, false);
        break;
      case -32:
        v = view.getFloat32(p, false);
        break;
      case -64:
        v = view.getFloat64(p, false);
        break;
      default:
        throw new Error(`지원하지 않는 FITS BITPIX=${bitpix}`);
    }
    out[i] = v * bscale + bzero;
  }
  return out;
}

/** 표본 기반 중앙값/백분위 (큰 영상도 빠르게) */
function percentiles(data: Float32Array, ps: number[]): number[] {
  const step = Math.max(1, Math.floor(data.length / 200000));
  const sample: number[] = [];
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (Number.isFinite(v)) sample.push(v);
  }
  sample.sort((a, b) => a - b);
  return ps.map((p) => sample[Math.min(sample.length - 1, Math.max(0, Math.floor(p * (sample.length - 1))))] ?? 0);
}

export type FitsStretchMode = 'linear' | 'low' | 'medium' | 'high' | 'auto';

export const FITS_STRETCH_LABELS: Record<FitsStretchMode, string> = {
  linear: '선형',
  low: '약하게',
  medium: '보통',
  high: '강하게',
  auto: '자동(STF)',
};

/** 미드톤 전달 함수 (PixInsight STF 와 같은 식) */
function mtf(m: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return ((m - 1) * x) / ((2 * m - 1) * x - m);
}

/**
 * 선형 평면 → 0..255.
 *  - medium(기본): 배경(중앙값) 기준 asinh(k=10)
 *  - low / high: asinh k=3 / k=60 (어두운 성운을 더 끌어올림)
 *  - auto: 중앙값−2.8·MAD 를 검은 점으로, 배경이 25% 밝기가 되도록 미드톤 조정 (자동 STF)
 *  - linear: 0.1% ~ 99.95% 선형
 */
export function stretchToByte(plane: Float32Array, mode: FitsStretchMode = 'medium'): Uint8ClampedArray {
  const out = new Uint8ClampedArray(plane.length);
  if (mode === 'linear') {
    const [p001, p9995] = percentiles(plane, [0.001, 0.9995]);
    const range = Math.max(1e-6, p9995 - p001);
    for (let i = 0; i < plane.length; i++) out[i] = Math.round(((plane[i] - p001) / range) * 255);
    return out;
  }
  if (mode === 'auto') {
    const [p50, p999] = percentiles(plane, [0.5, 0.99995]);
    const mad = medianAbsDev(plane, p50);
    const black = p50 - 2.8 * 1.4826 * mad;
    const white = Math.max(p999, black + 1e-6);
    const range = white - black;
    const bgNorm = Math.min(0.999, Math.max(1e-6, (p50 - black) / range));
    // mtf(m, bgNorm) = 0.25 을 만족하는 m
    const target = 0.25;
    const m = (bgNorm * (target - 1)) / (2 * bgNorm * target - bgNorm - target);
    for (let i = 0; i < plane.length; i++) out[i] = Math.round(mtf(m, (plane[i] - black) / range) * 255);
    return out;
  }
  const [p50, p999] = percentiles(plane, [0.5, 0.9995]);
  const lo = p50;
  const range = Math.max(1e-6, p999 - lo);
  const k = mode === 'low' ? 3 : mode === 'high' ? 60 : 10;
  const norm = Math.asinh(k);
  for (let i = 0; i < plane.length; i++) {
    const x = Math.max(0, (plane[i] - lo) / range);
    out[i] = Math.round((Math.asinh(k * x) / norm) * 235 + 12);
  }
  return out;
}

function medianAbsDev(plane: Float32Array, median: number): number {
  const step = Math.max(1, Math.floor(plane.length / 100000));
  const d: number[] = [];
  for (let i = 0; i < plane.length; i += step) {
    const v = plane[i];
    if (Number.isFinite(v)) d.push(Math.abs(v - median));
  }
  d.sort((a, b) => a - b);
  return d[Math.floor(d.length / 2)] ?? 0;
}

/** 회색조 선형 평면을 지정한 스트레치로 RGBA 로 */
export function linearPlaneToRgba(plane: Float32Array, w: number, h: number, mode: FitsStretchMode): Uint8ClampedArray<ArrayBuffer> {
  const g = stretchToByte(plane, mode);
  const rgba = new Uint8ClampedArray(new ArrayBuffer(w * h * 4));
  for (let i = 0; i < w * h; i++) {
    const v = g[i];
    rgba[4 * i] = v;
    rgba[4 * i + 1] = v;
    rgba[4 * i + 2] = v;
    rgba[4 * i + 3] = 255;
  }
  return rgba;
}

/** 면적 평균 축소 (플럭스 비율 보존 — 측광용) */
export function downsampleAreaAverage(plane: Float32Array, w: number, h: number, outW: number, outH: number): Float32Array {
  if (outW === w && outH === h) return plane;
  const out = new Float32Array(outW * outH);
  const sx = w / outW;
  const sy = h / outH;
  for (let oy = 0; oy < outH; oy++) {
    const y0 = oy * sy;
    const y1 = y0 + sy;
    for (let ox = 0; ox < outW; ox++) {
      const x0 = ox * sx;
      const x1 = x0 + sx;
      let sum = 0;
      let wsum = 0;
      for (let y = Math.floor(y0); y < Math.min(h, Math.ceil(y1)); y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        if (wy <= 0) continue;
        const row = y * w;
        for (let x = Math.floor(x0); x < Math.min(w, Math.ceil(x1)); x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          if (wx <= 0) continue;
          const v = plane[row + x];
          if (!Number.isFinite(v)) continue;
          sum += v * wx * wy;
          wsum += wx * wy;
        }
      }
      out[oy * outW + ox] = wsum > 0 ? sum / wsum : 0;
    }
  }
  return out;
}

function readPhotometryMeta(h: FitsHeader, bitpix: number, bzero: number, bscale: number, sumFactor: number): FitsPhotometryMeta {
  const meta: FitsPhotometryMeta = { saturationLevel: null, sumFactor };
  const sat = num(h, 'SATURATE') ?? num(h, 'DATAMAX');
  if (sat && sat > 0) meta.saturationLevel = sat * sumFactor;
  else if (bitpix > 0) {
    // 정수형: 표현 가능한 최댓값 (16비트 + BZERO 32768 → 65535)
    const maxRaw = bitpix === 8 ? 255 : bitpix === 16 ? 32767 : 2147483647;
    meta.saturationLevel = (maxRaw * bscale + bzero) * sumFactor;
  }
  meta.exposureSec = num(h, 'EXPTIME') ?? num(h, 'EXPOSURE');
  const date = h['DATE-AVG'] ?? h['DATE-OBS'];
  if (typeof date === 'string' && date.trim()) meta.dateObs = date.trim();
  const lat = h['SITELAT'] ?? h['OBSLAT'] ?? h['LAT-OBS'];
  const lon = h['SITELONG'] ?? h['OBSLONG'] ?? h['LONG-OBS'];
  const latDeg = typeof lat === 'number' ? lat : typeof lat === 'string' ? parseSexagesimal(lat, false) : null;
  const lonDeg = typeof lon === 'number' ? lon : typeof lon === 'string' ? parseSexagesimal(lon, false) : null;
  if (latDeg !== null && latDeg !== undefined && Math.abs(latDeg) <= 90) meta.siteLatDeg = latDeg;
  if (lonDeg !== null && lonDeg !== undefined && Math.abs(lonDeg) <= 360) meta.siteLonDeg = lonDeg;
  const ped = num(h, 'PEDESTAL') ?? num(h, 'OFFSET_ADU');
  if (ped !== undefined) meta.pedestal = ped * sumFactor;
  const gain = num(h, 'EGAIN') ?? num(h, 'GAINE');
  if (gain && gain > 0 && gain < 100) meta.gainEPerAdu = gain;
  const stack = num(h, 'STACKCNT') ?? num(h, 'NCOMBINE') ?? num(h, 'SNAPSHOT');
  if (stack && stack > 1) meta.stackCount = stack;
  return meta;
}

export function decodeFitsImage(buf: ArrayBuffer): DecodedFitsImage {
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  let { header, dataStart } = parseHeader(bytes, 0);

  // 1차 HDU 에 영상이 없으면 첫 IMAGE 확장을 찾는다 (압축 영상 ZIMAGE 는 미지원)
  if (!num(header, 'NAXIS')) {
    const ext = parseHeader(bytes, dataStart);
    if (String(ext.header['XTENSION'] ?? '').startsWith('IMAGE')) {
      header = { ...header, ...ext.header };
      dataStart = ext.dataStart;
    } else {
      throw new Error('FITS 파일에서 영상 데이터를 찾지 못했습니다 (압축 FITS·테이블 전용 파일은 지원하지 않음).');
    }
  }

  const bitpix = num(header, 'BITPIX') ?? 16;
  const w = num(header, 'NAXIS1') ?? 0;
  const h = num(header, 'NAXIS2') ?? 0;
  const naxis3 = (num(header, 'NAXIS') ?? 2) >= 3 ? num(header, 'NAXIS3') ?? 1 : 1;
  if (!w || !h) throw new Error('FITS 영상 크기(NAXIS1/NAXIS2)를 읽을 수 없습니다.');
  const bscale = num(header, 'BSCALE') ?? 1;
  const bzero = num(header, 'BZERO') ?? 0;
  const planeBytes = w * h * (Math.abs(bitpix) / 8);
  if (dataStart + planeBytes * Math.min(naxis3, 3) > buf.byteLength) {
    throw new Error('FITS 데이터가 헤더에 적힌 크기보다 짧습니다.');
  }

  let outW = w;
  let outH = h;
  let binFactor = 1;
  let sumFactor = 1;
  let r: Uint8ClampedArray;
  let g: Uint8ClampedArray;
  let b: Uint8ClampedArray;
  let lin: Float32Array;

  if (naxis3 >= 3) {
    const pr = readPlane(view, dataStart, w * h, bitpix, bscale, bzero);
    const pg = readPlane(view, dataStart + planeBytes, w * h, bitpix, bscale, bzero);
    const pb = readPlane(view, dataStart + 2 * planeBytes, w * h, bitpix, bscale, bzero);
    r = stretchToByte(pr);
    g = stretchToByte(pg);
    b = stretchToByte(pb);
    lin = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) lin[i] = (pr[i] + pg[i] + pb[i]) / 3;
  } else {
    const plane = readPlane(view, dataStart, w * h, bitpix, bscale, bzero);
    const bayer = String(header['BAYERPAT'] ?? header['COLORTYP'] ?? '').trim().toUpperCase();
    if (/^[RGB]{4}$/.test(bayer)) {
      // 2×2 슈퍼픽셀 합 → 휘도 (색 필터 차이로 생기는 격자 무늬 제거)
      outW = Math.floor(w / 2);
      outH = Math.floor(h / 2);
      binFactor = 2;
      const binned = new Float32Array(outW * outH);
      for (let y = 0; y < outH; y++) {
        const r0 = 2 * y * w;
        const r1 = r0 + w;
        for (let x = 0; x < outW; x++) {
          const c = 2 * x;
          binned[y * outW + x] = plane[r0 + c] + plane[r0 + c + 1] + plane[r1 + c] + plane[r1 + c + 1];
        }
      }
      r = g = b = stretchToByte(binned);
      lin = binned;
      sumFactor = 4;
    } else {
      r = g = b = stretchToByte(plane);
      lin = plane;
    }
  }

  // FITS 는 첫 행이 영상의 '아래쪽'으로 표시되는 것이 관례 (ROWORDER 가 TOP-DOWN 이면 그대로)
  const topDown = String(header['ROWORDER'] ?? '').toUpperCase() === 'TOP-DOWN';
  const rgba = new Uint8ClampedArray(outW * outH * 4);
  const linear = new Float32Array(outW * outH);
  for (let y = 0; y < outH; y++) {
    const srcRow = topDown ? y : outH - 1 - y;
    for (let x = 0; x < outW; x++) {
      const si = srcRow * outW + x;
      const di = (y * outW + x) * 4;
      rgba[di] = r[si];
      rgba[di + 1] = g[si];
      rgba[di + 2] = b[si];
      rgba[di + 3] = 255;
      linear[y * outW + x] = lin[si];
    }
  }

  const hint = extractFitsPointingHint(header);
  // hint.pixscaleArcsec 는 '원본 화소' 기준으로 둔다 (헤더의 FOCALLEN/XPIXSZ·CD 행렬이 원본 화소 기준).
  // 솔버가 원본 크기(originalWidth = 이 영상 × binFactor)로 처리 영상 축척을 다시 계산하므로,
  // 여기서 binFactor 를 곱하면 베이어 영상에서 축척이 두 배로 잘못 잡혀 풀이가 실패했다.
  const photometry = readPhotometryMeta(header, bitpix, bzero, bscale, sumFactor);
  return { width: outW, height: outH, binFactor, rgba, header, hint, linear, photometry };
}
