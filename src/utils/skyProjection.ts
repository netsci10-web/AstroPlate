/**
 * 전천성도 투영법 — NoxChart 와 같은 7가지 (이름·코드·식 동일)
 *
 *  방위 투영(중심에서 각거리 c 인 점을 반지름 r(c) 에 놓음, r′(0) = 1):
 *   - hybrid (AUTO): r = (1+d)·sin c / (d + cos c).  시야 ≤70° 는 d=0 (심사도법), ≥115° 는 d=1 (평사도법), 사이는 부드럽게
 *   - lambert-aea (ZEA): r = 2·sin(c/2)          면적 보존
 *   - azimuthal-equidistant (ARC): r = c         중심에서의 거리·방위 보존
 *   - orthographic (SIN): r = sin c              반구만
 *   - stereographic (STG): r = 2·tan(c/2)        각도·원 모양 보존
 *   - gnomonic (TAN): r = tan c                  대원이 모두 직선
 *  원통 투영:
 *   - equirectangular (CAR): x ∝ 적경, y ∝ 적위
 *
 * 화면은 하늘을 올려다본 방향: 북쪽이 위, 동쪽이 왼쪽.
 */

export type ChartProjection =
  | 'hybrid'
  | 'lambert-aea'
  | 'azimuthal-equidistant'
  | 'orthographic'
  | 'equirectangular'
  | 'stereographic'
  | 'gnomonic';

export const CHART_PROJECTIONS: { id: ChartProjection; label: string; code: string; description: string }[] = [
  { id: 'hybrid', label: '하이브리드 방위 투영법', code: 'AUTO', description: '시야각에 따라 심사(≤70°) ↔ 평사(≥115°) 자동 전환' },
  { id: 'lambert-aea', label: '램베르트 정적방위도법', code: 'ZEA', description: '천구의 면적 비율을 정확하게 보존하는 방위 투영' },
  { id: 'azimuthal-equidistant', label: '정거리방위도법', code: 'ARC', description: '중심으로부터의 각거리와 방위를 비례 보존' },
  { id: 'orthographic', label: '정사도법', code: 'SIN', description: '무한 원거리에서 천구를 바라보는 정투영 (반구)' },
  { id: 'equirectangular', label: '등거리원통투영', code: 'CAR', description: '적경·적위를 직교 격자로 원통 전개' },
  { id: 'stereographic', label: '극평사도법', code: 'STG', description: '국소 각도와 원형 형태를 보존하는 광시야 투영' },
  { id: 'gnomonic', label: '심사도법', code: 'TAN', description: '모든 대원을 직선으로 표시하는 접평면 투영' },
];

export function isChartProjection(v: unknown): v is ChartProjection {
  return CHART_PROJECTIONS.some((p) => p.id === v);
}

/** 투영별로 보여 줄 수 있는 최대 가로 시야 (도) */
export function maxFovDeg(p: ChartProjection): number {
  switch (p) {
    case 'gnomonic':
      return 150;
    case 'orthographic':
      return 180;
    case 'stereographic':
    case 'hybrid':
      return 220;
    case 'lambert-aea':
    case 'azimuthal-equidistant':
      return 360;
    default:
      return 360;
  }
}

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

/** 하이브리드 원근 매개변수 d (NoxChart getProjectionPerspectiveD 와 같음) */
export function hybridD(fovDeg: number): number {
  if (fovDeg <= 70) return 0;
  if (fovDeg >= 115) return 1;
  const t = (fovDeg - 70) / 45;
  return t * t * (3 - 2 * t);
}

function radial(c: number, p: ChartProjection, d: number): number {
  switch (p) {
    case 'lambert-aea':
      return 2 * Math.sin(Math.min(c, Math.PI) / 2);
    case 'azimuthal-equidistant':
      return Math.min(c, Math.PI);
    case 'orthographic':
      return Math.sin(Math.min(c, Math.PI / 2));
    case 'stereographic':
      return 2 * Math.tan(Math.min(c, 174 * D2R) / 2);
    case 'gnomonic':
      return Math.tan(Math.min(c, 84 * D2R));
    default: {
      const cc = Math.min(Math.PI * 0.96, c);
      const den = d + Math.cos(cc);
      return den <= 1e-4 ? 1e4 : ((1 + d) * Math.sin(cc)) / den;
    }
  }
}

function inverseRadial(rho: number, p: ChartProjection, d: number): number | null {
  if (rho <= 0) return 0;
  switch (p) {
    case 'lambert-aea':
      return rho > 2 ? null : 2 * Math.asin(rho / 2);
    case 'azimuthal-equidistant':
      return rho > Math.PI ? null : rho;
    case 'orthographic':
      return rho > 1 ? null : Math.asin(rho);
    case 'stereographic':
      return 2 * Math.atan(rho / 2);
    case 'gnomonic':
      return Math.atan(rho);
    default: {
      if (d <= 1e-6) return Math.atan(rho);
      if (d >= 1 - 1e-6) return 2 * Math.atan(rho / 2);
      const a = 1 + d;
      return Math.atan2(rho, a) + Math.asin(Math.max(-1, Math.min(1, (rho * d) / Math.hypot(a, rho))));
    }
  }
}

/** 투영에서 보이는 최소 cos c (뒤쪽 반구 등 잘라냄) */
function minCos(p: ChartProjection, d: number): number {
  switch (p) {
    case 'orthographic':
      return 0;
    case 'gnomonic':
      return 0.04;
    case 'stereographic':
      return -0.96;
    case 'lambert-aea':
    case 'azimuthal-equidistant':
      return -0.985;
    default:
      return -d + 0.04;
  }
}

export interface ChartView {
  projection: ChartProjection;
  /** 화면 중심 */
  ra0: number;
  dec0: number;
  /** 가로 시야 (도). CAR 이면 가로 적경 폭 */
  fovDeg: number;
  /** CAR 의 세로 적위 폭 (다른 투영은 화면 비율로 정해짐) */
  decSpanDeg: number;
  width: number;
  height: number;
  /** 화면 중심을 축으로 시계방향 회전 (도). 0 이면 북쪽이 위 */
  rotationDeg?: number;
  /** 좌우 뒤집기 (거울상 사진에 맞출 때). 회전보다 먼저 적용 */
  mirror?: boolean;
}

export interface Projector {
  view: ChartView;
  /** 하늘 → 화면 (보이지 않으면 null) */
  project: (raDeg: number, decDeg: number) => { x: number; y: number } | null;
  /** 화면 → 하늘 (하늘 밖이면 null) */
  unproject: (x: number, y: number) => { ra: number; dec: number } | null;
  /** 화면 중심 근처 1화소의 각크기 (도) */
  degPerPx: number;
  /** 원통 투영처럼 적경 0h/24h 이음매가 있는지 */
  cylindrical: boolean;
}

export function makeProjector(view: ChartView): Projector {
  const base = makeBaseProjector(view);
  const rot = ((view.rotationDeg ?? 0) * Math.PI) / 180;
  const mir = Boolean(view.mirror);
  if (Math.abs(rot) < 1e-9 && !mir) return base;
  const cx = view.width / 2;
  const cy = view.height / 2;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return {
    ...base,
    project: (ra, dec) => {
      const q = base.project(ra, dec);
      if (!q) return null;
      const dx = (q.x - cx) * (mir ? -1 : 1);
      const dy = q.y - cy;
      return { x: cx + c * dx - s * dy, y: cy + s * dx + c * dy };
    },
    unproject: (x, y) => {
      const { dx, dy } = screenDeltaToBase(x - cx, y - cy, view);
      return base.unproject(cx + dx, cy + dy);
    },
  };
}

/** 회전·뒤집힌 화면에서의 이동량을 북쪽이 위인 기준 화면의 이동량으로 (끌어 옮기기용) */
export function screenDeltaToBase(dx: number, dy: number, view: Pick<ChartView, 'rotationDeg' | 'mirror'>): { dx: number; dy: number } {
  const rot = ((view.rotationDeg ?? 0) * Math.PI) / 180;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const bx = c * dx + s * dy;
  const by = -s * dx + c * dy;
  return { dx: view.mirror ? -bx : bx, dy: by };
}

/**
 * 사진이 바르게(사진 위쪽이 화면 위, 원본과 같은 좌우) 보이도록 하는 회전·뒤집기.
 * corners: 사진 모서리의 하늘 좌표 [왼쪽 위, 오른쪽 위, 오른쪽 아래, 왼쪽 아래]
 */
export function photoUprightTransform(
  view: Omit<ChartView, 'rotationDeg' | 'mirror'>,
  corners: { ra: number; dec: number }[]
): { rotationDeg: number; mirror: boolean } | null {
  const base = makeBaseProjector(view);
  const p = corners.map((q) => base.project(q.ra, q.dec));
  if (p.length !== 4 || p.some((q) => !q)) return null;
  const [tl, tr, br, bl] = p as { x: number; y: number }[];
  const ux = (tl.x + tr.x - bl.x - br.x) / 2;
  const uy = (tl.y + tr.y - bl.y - br.y) / 2;
  const rx = (tr.x + br.x - tl.x - bl.x) / 2;
  const ry = (tr.y + br.y - tl.y - bl.y) / 2;
  // 화면(y 아래)에서 바른 사진은 오른쪽×위 = 1·(−1) − 0 = −1. 양수면 거울상
  const mirror = rx * uy - ry * ux > 0;
  const mx = mirror ? -ux : ux;
  const ang = Math.atan2(uy, mx);
  let deg = ((-Math.PI / 2 - ang) * 180) / Math.PI;
  deg = ((deg % 360) + 540) % 360 - 180;
  return { rotationDeg: deg, mirror };
}

function makeBaseProjector(view: ChartView): Projector {
  const { width: W, height: H } = view;
  const ra0 = view.ra0;
  const dec0 = view.dec0;

  if (view.projection === 'equirectangular') {
    const fx = W / view.fovDeg;
    const fy = H / view.decSpanDeg;
    return {
      view,
      cylindrical: true,
      degPerPx: view.fovDeg / W,
      project: (ra, dec) => {
        let diff = (((ra - ra0) % 360) + 360) % 360;
        if (diff > 180) diff -= 360;
        return { x: W / 2 - diff * fx, y: H / 2 - (dec - dec0) * fy };
      },
      unproject: (x, y) => {
        const dec = dec0 - (y - H / 2) / fy;
        if (dec > 90 || dec < -90) return null;
        const ra = ra0 - (x - W / 2) / fx;
        return { ra: ((ra % 360) + 360) % 360, dec };
      },
    };
  }

  const p = view.projection;
  const fov = Math.min(view.fovDeg, maxFovDeg(p));
  const d = p === 'hybrid' ? hybridD(fov) : 0;
  const scale = W / 2 / radial((fov / 2) * D2R, p, d);
  const cutoff = minCos(p, d);
  const sd0 = Math.sin(dec0 * D2R);
  const cd0 = Math.cos(dec0 * D2R);

  return {
    view,
    cylindrical: false,
    degPerPx: R2D / scale,
    project: (ra, dec) => {
      const dRa = (ra - ra0) * D2R;
      const sd = Math.sin(dec * D2R);
      const cd = Math.cos(dec * D2R);
      const cosC = sd0 * sd + cd0 * cd * Math.cos(dRa);
      if (cosC < cutoff) return null;
      const xe = cd * Math.sin(dRa); // 동쪽
      const yn = cd0 * sd - sd0 * cd * Math.cos(dRa); // 북쪽
      const sinC = Math.hypot(xe, yn);
      if (sinC < 1e-12) return { x: W / 2, y: H / 2 };
      const c = Math.atan2(sinC, cosC);
      const k = (scale * radial(c, p, d)) / sinC;
      return { x: W / 2 - k * xe, y: H / 2 - k * yn };
    },
    unproject: (x, y) => {
      const dx = (W / 2 - x) / scale; // 동쪽
      const dy = (H / 2 - y) / scale; // 북쪽
      const rho = Math.hypot(dx, dy);
      const c = inverseRadial(rho, p, d);
      if (c === null) return null;
      if (Math.cos(c) < cutoff) return null;
      if (rho < 1e-12) return { ra: ((ra0 % 360) + 360) % 360, dec: dec0 };
      const sc = Math.sin(c);
      const cc = Math.cos(c);
      const dec = Math.asin(Math.max(-1, Math.min(1, cc * sd0 + (dy / rho) * sc * cd0)));
      const ra = ra0 + Math.atan2((dx / rho) * sc, cd0 * cc - sd0 * (dy / rho) * sc) * R2D;
      return { ra: ((ra % 360) + 360) % 360, dec: dec * R2D };
    },
  };
}
