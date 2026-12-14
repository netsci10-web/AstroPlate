/**
 * 천구 좌표(적경·적위) 격자: 사진 화각에 맞는 간격을 골라 선을 픽셀 좌표의 꺾은선으로 만든다.
 * 선은 WCS(TAN, 있으면 SIP 포함)로 한 점씩 투영하므로 회전·좌우반전·왜곡이 그대로 반영된다.
 */
import type { AstrometryCalibration as AstroCalibration } from '../types/astronomy';
import { pixelToSkyCoords } from './coordinateMath';
import { skyCoordsToPixel } from './localPlateSolver';

export interface GridLine {
  kind: 'ra' | 'dec';
  /** 도 */
  value: number;
  label: string;
  points: { x: number; y: number }[][];
  /** 라벨 상자의 왼쪽 위 (사진 가장자리 안쪽, 겹치면 null) */
  labelAt: { x: number; y: number; angleDeg: number } | null;
}

// 적위 간격 (도): 1′ ~ 30°
const DEC_STEPS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1800].map((m) => m / 60);
// 적경 간격 (도): 5초 ~ 2시간 (1h = 15°)
const RA_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200].map((s) => (s / 3600) * 15);

function pickStep(steps: number[], span: number, target = 5): number {
  for (const s of steps) if (span / s <= target) return s;
  return steps[steps.length - 1];
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export function formatRaLabel(deg: number, stepDeg: number): string {
  const totalSec = Math.round((((deg % 360) + 360) % 360) * 240); // 1° = 240초
  const h = Math.floor(totalSec / 3600) % 24;
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (stepDeg * 240 < 60) return `${h}h${pad(m)}m${pad(s)}s`;
  return `${h}h${pad(m)}m`;
}

export function formatDecLabel(deg: number, stepDeg: number): string {
  const sign = deg < 0 ? '−' : '+';
  const totalMin = Math.round(Math.abs(deg) * 60);
  const d = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (stepDeg >= 1) return `${sign}${d}°`;
  return `${sign}${d}°${pad(m)}′`;
}

export function buildCelestialGrid(cal: AstroCalibration, width: number, height: number, fontScale = 1, reserved: { x0: number; y0: number; x1: number; y1: number }[] = []): GridLine[] {
  if (!cal || !(cal.pixscale > 0) || !(width > 0) || !(height > 0)) return [];
  const toSky = (x: number, y: number) =>
    pixelToSkyCoords(x, y, width, height, cal.ra, cal.dec, cal.pixscale, cal.orientation || 0, cal.parity || 1);
  const toPx = (ra: number, dec: number) => skyCoordsToPixel(ra, dec, width, height, cal);

  // 사진 테두리를 따라 하늘 좌표 범위를 잰다
  const border: { ra: number; dec: number }[] = [];
  const N = 24;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    border.push(toSky(t * width, 0), toSky(t * width, height), toSky(0, t * height), toSky(width, t * height));
  }
  let decMin = Math.min(...border.map((p) => p.dec));
  let decMax = Math.max(...border.map((p) => p.dec));

  // 천구 극이 사진 안에 있으면 적경은 0~360° 전체
  const poleInside = (decPole: number) => {
    const p = toPx(0, decPole);
    return p !== null && p.x >= 0 && p.y >= 0 && p.x <= width && p.y <= height;
  };
  const northPole = poleInside(90);
  const southPole = poleInside(-90);
  if (northPole) decMax = 90;
  if (southPole) decMin = -90;

  let raMin: number;
  let raMax: number;
  if (northPole || southPole) {
    raMin = 0;
    raMax = 360;
  } else {
    // 중심 적경 기준으로 펼쳐 0h 경계를 넘어가도 연속이 되게
    const rel = border.map((p) => ((p.ra - cal.ra + 540) % 360) - 180);
    raMin = cal.ra + Math.min(...rel);
    raMax = cal.ra + Math.max(...rel);
  }

  const decStep = pickStep(DEC_STEPS, decMax - decMin);
  // 적경 간격은 실제 하늘 길이(cos δ 배)가 적위 간격과 비슷해지도록
  const cosDec = Math.max(0.05, Math.cos((cal.dec * Math.PI) / 180));
  const raSpan = raMax - raMin;
  const raStep =
    RA_STEPS.find((s) => s * cosDec >= decStep * 0.6 && raSpan / s <= 8) ?? pickStep(RA_STEPS, raSpan, 8);

  const inside = (p: { x: number; y: number } | null, m = 0) =>
    p !== null && p.x >= -m && p.y >= -m && p.x <= width + m && p.y <= height + m;

  const lines: GridLine[] = [];
  const SAMPLES = 80;
  const margin = Math.hypot(width, height);

  const trace = (sample: (t: number) => { ra: number; dec: number }) => {
    const segs: { x: number; y: number }[][] = [];
    let cur: { x: number; y: number }[] = [];
    for (let i = 0; i <= SAMPLES; i++) {
      const s = sample(i / SAMPLES);
      const p = toPx(s.ra, s.dec);
      if (p && inside(p, margin)) cur.push({ x: Number(p.x.toFixed(1)), y: Number(p.y.toFixed(1)) });
      else if (cur.length) {
        if (cur.length > 1) segs.push(cur);
        cur = [];
      }
    }
    if (cur.length > 1) segs.push(cur);
    return segs;
  };

  /** 꺾은선이 사진 테두리와 만나는 모든 점 (변, 교차 각도 포함) */
  type Crossing = { x: number; y: number; edge: 'top' | 'bottom' | 'left' | 'right'; perp: number; angleDeg: number };
  const crossings = (segs: { x: number; y: number }[][]): Crossing[] => {
    const out: Crossing[] = [];
    for (const seg of segs) {
      for (let i = 1; i < seg.length; i++) {
        const a = seg[i - 1];
        const b = seg[i];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
        const tryEdge = (edge: Crossing['edge'], fixed: number, horizontal: boolean) => {
          const av = horizontal ? a.y : a.x;
          const bv = horizontal ? b.y : b.x;
          if ((av - fixed) * (bv - fixed) > 0 || av === bv) return;
          const t = (fixed - av) / (bv - av);
          const x = horizontal ? a.x + t * dx : fixed;
          const y = horizontal ? fixed : a.y + t * dy;
          if (x < 0 || x > width || y < 0 || y > height) return;
          // 변에 수직으로 만날수록 라벨이 선에 바로 붙어 읽기 쉽다
          const perp = horizontal ? Math.abs(dy) / len : Math.abs(dx) / len;
          out.push({ x, y, edge, perp, angleDeg: ang });
        };
        tryEdge('top', 0, true);
        tryEdge('bottom', height, true);
        tryEdge('left', 0, false);
        tryEdge('right', width, false);
      }
    }
    return out;
  };

  // 적위선 (같은 적위, 적경을 따라)
  const d0 = Math.ceil(decMin / decStep) * decStep;
  for (let dec = d0; dec <= decMax + 1e-9 && lines.length < 40; dec += decStep) {
    if (Math.abs(dec) >= 90 - 1e-9) continue;
    const segs = trace((t) => ({ ra: raMin + t * (raMax - raMin), dec }));
    if (!segs.some((s) => s.some((p) => inside(p)))) continue;
    lines.push({ kind: 'dec', value: dec, label: formatDecLabel(dec, decStep), points: segs, labelAt: null, crossings: crossings(segs) } as GridLine & { crossings: Crossing[] });
  }
  // 적경선 (같은 적경, 적위를 따라)
  const r0 = Math.ceil(raMin / raStep) * raStep;
  const decLo = Math.max(-89.999, decMin - decStep);
  const decHi = Math.min(89.999, decMax + decStep);
  for (let ra = r0; ra <= raMax + 1e-9 && lines.length < 80; ra += raStep) {
    if (northPole || southPole ? ra >= 360 - 1e-9 : false) continue;
    const segs = trace((t) => ({ ra, dec: decLo + t * (decHi - decLo) }));
    if (!segs.some((s) => s.some((p) => inside(p)))) continue;
    lines.push({ kind: 'ra', value: ((ra % 360) + 360) % 360, label: formatRaLabel(ra, raStep), points: segs, labelAt: null, crossings: crossings(segs) } as GridLine & { crossings: Crossing[] });
  }
  // 라벨 배치: 선마다 가장 수직으로 만나는 변을 우선, 적경은 위·아래 변, 적위는 왼쪽·오른쪽 변을 조금 더 선호.
  // 이미 놓인 라벨과 겹치면 다음 후보, 모두 겹치면 라벨 생략.
  // 다른 표시(별자리 이름, 나침반)가 차지한 자리는 처음부터 막아 둔다
  const placed: { x0: number; y0: number; x1: number; y1: number }[] = [...reserved];
  const fs = 12 * fontScale;
  for (const l of lines as (GridLine & { crossings: Crossing[] })[]) {
    const w = labelWidth(l.label, fontScale);
    const h = fs + 7 * fontScale;
    const prefer = (c: Crossing) =>
      c.perp + (l.kind === 'ra' ? (c.edge === 'bottom' ? 0.3 : c.edge === 'top' ? 0.2 : 0) : c.edge === 'left' ? 0.3 : c.edge === 'right' ? 0.2 : 0);
    const cands = [...l.crossings].sort((a, b) => prefer(b) - prefer(a));
    for (const c of cands) {
      const gap = 4 * fontScale;
      let x = c.edge === 'left' ? gap : c.edge === 'right' ? width - w - gap : c.x - w / 2;
      let y = c.edge === 'top' ? gap : c.edge === 'bottom' ? height - h - gap : c.y - h / 2;
      x = Math.max(2, Math.min(width - w - 2, x));
      y = Math.max(2, Math.min(height - h - 2, y));
      const box = { x0: x - 2, y0: y - 2, x1: x + w + 2, y1: y + h + 2 };
      if (placed.some((p) => box.x0 < p.x1 && box.x1 > p.x0 && box.y0 < p.y1 && box.y1 > p.y0)) continue;
      placed.push(box);
      l.labelAt = { x, y, angleDeg: c.angleDeg };
      break;
    }
    delete (l as { crossings?: Crossing[] }).crossings;
  }
  return lines;
}

/** 격자 라벨 상자 폭 (SVG 단위) */
export function labelWidth(label: string, fontScale = 1): number {
  return label.length * 12 * fontScale * 0.62 + 8 * fontScale;
}
