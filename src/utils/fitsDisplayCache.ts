/**
 * FITS 원본의 선형 휘도(화면 크기로 줄인 것)를 작업(jobId)별로 메모리에만 보관한다.
 * 뷰어에서 스트레치(약하게/보통/강하게/자동)를 바꿔 다시 그릴 때 쓴다.
 * 기록(localStorage)에는 넣지 않는다 — 크기가 크고 새로고침하면 사라져도 되는 값이다.
 */
import { linearPlaneToRgba, type FitsStretchMode } from './fitsImage';

interface Entry {
  plane: Float32Array;
  w: number;
  h: number;
}

const cache = new Map<string, Entry>();
const MAX_ENTRIES = 4;

export function setFitsDisplayPlane(jobId: string | number, plane: Float32Array, w: number, h: number): void {
  const key = String(jobId);
  cache.delete(key);
  cache.set(key, { plane, w, h });
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
}

export function hasFitsDisplayPlane(jobId: string | number): boolean {
  return cache.has(String(jobId));
}

/** 지정 스트레치로 다시 그린 JPEG data URL (브라우저 전용) */
export function renderFitsStretch(jobId: string | number, mode: FitsStretchMode): string | null {
  const e = cache.get(String(jobId));
  if (!e || typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = e.w;
  canvas.height = e.h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.putImageData(new ImageData(linearPlaneToRgba(e.plane, e.w, e.h, mode), e.w, e.h), 0, 0);
  return canvas.toDataURL('image/jpeg', 0.92);
}
