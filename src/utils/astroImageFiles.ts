/**
 * 브라우저 Image 로 열 수 없는 천체사진 파일(FITS·TIFF, gzip 으로 묶은 .fits.gz 포함)을 한곳에서 연다.
 */
import { decodeFitsImage, isFitsBuffer, type DecodedFitsImage } from './fitsImage';
import { decodeTiffImage, isTiffBuffer } from './tiffImage';

export const ASTRO_FILE_ACCEPT =
  'image/jpeg,image/png,image/webp,image/tiff,.jpg,.jpeg,.png,.webp,.tif,.tiff,.fits,.fit,.fts,.fits.gz,.fit.gz,.fts.gz';

export const ASTRO_FILE_FORMATS_LABEL = 'JPEG · PNG · WebP · TIFF(8/16/32비트) · FITS(.fits .fit .fts, .gz 압축 포함)';

export interface DecodedAstroFile {
  kind: 'fits' | 'tiff';
  decoded: DecodedFitsImage;
  /** 스트레치 전 선형 값인지 (FITS 는 항상, TIFF 는 16·32비트이고 배경이 어두울 때) */
  isLinear: boolean;
  /** 사용자에게 보일 한 줄 설명 (예: 'TIFF 16비트 RGB · 선형') */
  summary: string;
}

const GZ_RE = /\.gz$/i;

function isGzip(buf: ArrayBuffer): boolean {
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  return b[0] === 0x1f && b[1] === 0x8b;
}

async function gunzip(buf: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof DecompressionStream === 'undefined') throw new Error('이 브라우저는 .gz 압축 풀기를 지원하지 않습니다. 압축을 푼 파일을 올려 주세요.');
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

/** 이름이나 첫 바이트로 FITS·TIFF 인지 (JPEG·PNG 등은 false) */
export async function isAstroRawFile(file: File): Promise<boolean> {
  if (/\.(fits?|fts)(\.gz)?$/i.test(file.name) || /\.tiff?$/i.test(file.name)) return true;
  const head = await file.slice(0, 80).arrayBuffer();
  return isFitsBuffer(head) || isTiffBuffer(head) || isGzip(head);
}

/** FITS·TIFF 파일을 연다. 해당하지 않으면 null */
export async function decodeAstroFile(file: File): Promise<DecodedAstroFile | null> {
  let buf = await file.arrayBuffer();
  if (GZ_RE.test(file.name) || isGzip(buf)) buf = await gunzip(buf);
  if (isFitsBuffer(buf) || /\.(fits?|fts)(\.gz)?$/i.test(file.name)) {
    const decoded = decodeFitsImage(buf);
    return { kind: 'fits', decoded, isLinear: true, summary: `FITS ${decoded.width}×${decoded.height} · 선형` };
  }
  if (isTiffBuffer(buf)) {
    const t = decodeTiffImage(buf);
    return {
      kind: 'tiff',
      decoded: t,
      isLinear: t.isLinear,
      summary: `TIFF ${t.bitsPerSample}비트 ${t.channels === 3 ? 'RGB' : '흑백'} ${t.width}×${t.height} · ${t.isLinear ? '선형' : '스트레치됨'}`,
    };
  }
  return null;
}

/** 업로드 미리보기용 주소: FITS·TIFF 는 작게 풀어서 JPEG 로, 그 밖은 파일 주소 그대로 */
export async function makeAstroPreviewUrl(file: File, maxDim = 640): Promise<{ url: string; summary?: string }> {
  if (!(await isAstroRawFile(file))) return { url: URL.createObjectURL(file) };
  const d = await decodeAstroFile(file);
  if (!d) return { url: URL.createObjectURL(file) };
  const { width, height, rgba } = d.decoded;
  const full = document.createElement('canvas');
  full.width = width;
  full.height = height;
  full.getContext('2d')!.putImageData(new ImageData(rgba, width, height), 0, 0);
  const s = Math.min(1, maxDim / Math.max(width, height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(width * s));
  c.height = Math.max(1, Math.round(height * s));
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(full, 0, 0, c.width, c.height);
  return { url: c.toDataURL('image/jpeg', 0.85), summary: d.summary };
}
