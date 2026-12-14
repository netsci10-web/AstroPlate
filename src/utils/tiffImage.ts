/**
 * TIFF 천체사진 읽기 (DeepSkyStacker·Siril·PixInsight·Sequator 가 내보내는 8/16/32비트, 정수·실수, 흑백·RGB).
 * 압축: 없음 · LZW · Deflate · PackBits · JPEG (utif2 가 풀어 줌).
 *
 * FITS 와 같은 모양(DecodedFitsImage)으로 돌려주므로 이후 처리(별 검출·측광·스트레치)를 그대로 쓴다.
 *  - 16·32비트는 스택 직후 저장한 선형 영상일 가능성이 높다. 배경이 아주 어두우면(정규화 중앙값 < 0.08) 선형으로 본다.
 *  - 8비트는 이미 보기 좋게 늘린(스트레치) 사진이므로 JPEG 와 같이 비선형으로 다룬다.
 */
import * as UTIFNs from 'utif2';
import type { DecodedFitsImage } from './fitsImage';

// utif2 는 CommonJS 라 번들러·Node 에 따라 기본 내보내기로 들어온다
const UTIF: any = (UTIFNs as any).default ?? UTIFNs;

export function isTiffBuffer(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 4) return false;
  const b = new Uint8Array(buf, 0, 4);
  return (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a);
}

export interface DecodedTiffImage extends DecodedFitsImage {
  /** 선형(스트레치 전) 영상으로 보이는지 — 측광·SQM 을 할지 정한다 */
  isLinear: boolean;
  bitsPerSample: number;
  channels: number;
}

type Ifd = Record<string, any> & { width: number; height: number; data: Uint8Array; isLE?: boolean };

export function decodeTiffImage(buf: ArrayBuffer): DecodedTiffImage {
  const ifds = UTIF.decode(buf) as Ifd[];
  // 가장 큰 영상(축소 미리보기 IFD 가 아닌 본 영상)을 고른다
  const imgs = ifds.filter((d) => d['t256'] && d['t257']);
  if (!imgs.length) throw new Error('TIFF 파일에서 영상을 찾지 못했습니다.');
  const ifd = imgs.reduce((a, b) => (b['t256'][0] * b['t257'][0] > a['t256'][0] * a['t257'][0] ? b : a));
  UTIF.decodeImage(buf, ifd, ifds);
  const w: number = ifd.width;
  const h: number = ifd.height;
  const bps: number = ifd['t258']?.[0] ?? 8;
  const spp: number = ifd['t277']?.[0] ?? 1;
  const fmt: number = ifd['t339']?.[0] ?? 1; // 1 부호없는 정수, 2 부호 정수, 3 실수
  const planar: number = ifd['t284']?.[0] ?? 1;
  const photometric: number = ifd['t262']?.[0] ?? 1; // 0 흰색이 0, 1 검은색이 0, 2 RGB
  const data: Uint8Array = ifd.data;
  if (!data || !w || !h) throw new Error('TIFF 영상 데이터를 풀지 못했습니다.');
  if (![8, 16, 32, 64].includes(bps)) throw new Error(`${bps}비트 TIFF 는 지원하지 않습니다 (8·16·32비트만).`);
  if (ifd['t317']?.[0] === 3) throw new Error('실수 예측(predictor 3) 압축 TIFF 는 지원하지 않습니다. 압축 없이 다시 저장해 주세요.');

  // 16비트는 utif2 가 이미 리틀 엔디언으로 바꿔 준다. 32·64비트는 파일의 바이트 순서를 따른다.
  const le = bps === 16 ? true : ifd.isLE !== false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const bytesPer = bps / 8;
  const read = (k: number): number => {
    const o = k * bytesPer;
    if (o + bytesPer > data.byteLength) return 0;
    if (bps === 8) return fmt === 2 ? view.getInt8(o) : data[o];
    if (bps === 16) return fmt === 2 ? view.getInt16(o, le) : view.getUint16(o, le);
    if (bps === 32) return fmt === 3 ? view.getFloat32(o, le) : fmt === 2 ? view.getInt32(o, le) : view.getUint32(o, le);
    return view.getFloat64(o, le);
  };
  const nCh = Math.max(1, spp);
  const colorCh = nCh >= 3 && photometric === 2 ? 3 : 1;
  const sample = (i: number, c: number) => (planar === 2 ? read(c * w * h + i) : read(i * nCh + c));

  const n = w * h;
  const ch: Float32Array[] = [];
  for (let c = 0; c < colorCh; c++) {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = sample(i, c);
      if (!Number.isFinite(v)) v = 0;
      a[i] = photometric === 0 && colorCh === 1 ? -v : v;
    }
    ch.push(a);
  }
  if (photometric === 0 && colorCh === 1) {
    // 흰색이 0 인 흑백: 뒤집은 뒤 0 이상으로 옮김
    let mn = Infinity;
    for (const v of ch[0]) if (v < mn) mn = v;
    for (let i = 0; i < n; i++) ch[0][i] -= mn;
  }
  const lum = colorCh === 3 ? new Float32Array(n) : ch[0];
  if (colorCh === 3) for (let i = 0; i < n; i++) lum[i] = (ch[0][i] + ch[1][i] + ch[2][i]) / 3;

  // 선형 여부: 정규화한 배경(중앙값)이 아주 어두운지
  const fullScale = fmt === 3 ? Math.max(1, percentile(lum, 0.99999)) : bps === 32 ? 4294967295 : 2 ** bps - 1;
  const p50 = percentile(lum, 0.5);
  const isLinear = bps >= 16 && p50 / fullScale < 0.08;

  const rgba = stretchColor(ch, lum, w, h, isLinear);
  return {
    width: w,
    height: h,
    binFactor: 1,
    rgba,
    header: { SOURCE: 'TIFF', BITPIX: bps, NAXIS1: w, NAXIS2: h },
    hint: { hasWcs: false, source: [] },
    linear: lum,
    photometry: {
      saturationLevel: fmt === 3 ? null : 0.97 * fullScale,
      sumFactor: 1,
    },
    isLinear,
    bitsPerSample: bps,
    channels: colorCh,
  };
}

function percentile(a: Float32Array, q: number): number {
  const step = Math.max(1, Math.floor(a.length / 200000));
  const s: number[] = [];
  for (let i = 0; i < a.length; i += step) s.push(a[i]);
  s.sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))] ?? 0;
}

function mtf(m: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return ((m - 1) * x) / ((2 * m - 1) * x - m);
}

/**
 * 화면용 8비트 RGBA. 선형 영상은 자동 STF(배경 25% 밝기, 세 채널 같은 값으로 연결),
 * 이미 늘린 영상은 0.01%~99.99% 를 0~255 로 그대로 옮긴다.
 */
function stretchColor(ch: Float32Array[], lum: Float32Array, w: number, h: number, isLinear: boolean): Uint8ClampedArray<ArrayBuffer> {
  const n = w * h;
  const out = new Uint8ClampedArray(new ArrayBuffer(n * 4));
  let f: (v: number) => number;
  if (isLinear) {
    const p50 = percentile(lum, 0.5);
    const step = Math.max(1, Math.floor(n / 200000));
    const dev: number[] = [];
    for (let i = 0; i < n; i += step) dev.push(Math.abs(lum[i] - p50));
    dev.sort((a, b) => a - b);
    const mad = dev[dev.length >> 1] ?? 0;
    const black = p50 - 2.8 * 1.4826 * mad;
    const white = Math.max(percentile(lum, 0.99995), black + 1e-6);
    const range = white - black;
    const bg = Math.min(0.999, Math.max(1e-6, (p50 - black) / range));
    const t = 0.25;
    const m = (bg * (t - 1)) / (2 * bg * t - bg - t);
    f = (v) => mtf(m, (v - black) / range) * 255;
  } else {
    const lo = percentile(lum, 0.0001);
    const hi = Math.max(percentile(lum, 0.9999), lo + 1e-6);
    f = (v) => ((v - lo) / (hi - lo)) * 255;
  }
  for (let i = 0; i < n; i++) {
    const r = f(ch[0][i]);
    out[4 * i] = r;
    out[4 * i + 1] = ch.length === 3 ? f(ch[1][i]) : r;
    out[4 * i + 2] = ch.length === 3 ? f(ch[2][i]) : r;
    out[4 * i + 3] = 255;
  }
  return out;
}
