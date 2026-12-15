import React, { useState, useRef, useMemo, useEffect, useLayoutEffect, useCallback } from 'react';
import {
  Compass,
  Globe,
  Sparkles,
  ExternalLink,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Eye,
  EyeOff,
  Sliders,
  Maximize2,
  Minimize2,
  Crosshair,
  ChevronDown,
  Search,
  Filter,
  Tag,
  GitCommit,
  Check,
  Globe2,
  LocateFixed,
  ScanSearch,
  RotateCw,
  Images,
} from 'lucide-react';
import { SolvedAstroData } from '../types/astronomy';
import { degToRA_HMS, degToDec_DMS, computeFieldCorners, angularSeparation as angularSeparationDeg } from '../utils/coordinateMath';
import { IAU_CONSTELLATIONS } from '../utils/constellations';
import { AladinSurveyModal } from './AladinSurveyModal';
import { HIPS_SURVEYS, HipsTileStore, renderHybridSky, renderPhotoLayer, renderPhotoLayers, type HipsSurveyId, type PhotoLayer } from '../utils/hipsSky';
import type { AnalysisHistoryItem } from '../types/astronomy';
import { formatDecLabel, formatRaLabel } from '../utils/celestialGrid';
import { CHART_PROJECTIONS, isChartProjection, makeProjector, maxFovDeg, photoUprightTransform, screenDeltaToBase, type ChartProjection } from '../utils/skyProjection';
import { skyCoordsToPixel as wcsSkyToPixel } from '../utils/localPlateSolver';
import { getCachedChartStars, loadChartStarCatalog, type ChartBgStar } from '../utils/chartStarCatalog';
import { getLoadedAllSkyIndex, queryAllSkyCone } from '../utils/allSkyIndex';
import {
  BRIGHT_STARS,
  CONSTELLATION_FIGURES,
  MILKY_WAY_COORDINATES,
  DEEP_SKY_OBJECTS,
  CatalogStar,
  ConstellationFigure,
  DeepSkyCatalogObject,
} from '../data/celestialCatalog';

interface CelestialStarChartProps {
  data: SolvedAstroData;
  onSelectConstellation?: (code: string) => void;
  /** 보관된 작업기록 전체 — '분석한 사진 모두 표시'에 쓴다 */
  archivedJobs?: AnalysisHistoryItem[];
  /** 성도에서 보관된 사진을 눌렀을 때 그 작업을 연다 */
  onOpenArchivedJob?: (jobId: number | string) => void;
}

type ChartTheme = 'deep_navy' | 'true_black' | 'blueprint';
type LineBrightness = 'glow' | 'sharp' | 'amber' | 'subtle' | 'off';
type ConstellationFilter = 'all' | 'major' | 'matched_only';

const MAX_ZOOM = 120;

interface GridPolyline {
  value: number;
  segs: { x: number; y: number }[][];
}

export const CelestialStarChart: React.FC<CelestialStarChartProps> = ({
  data,
  onSelectConstellation,
  archivedJobs,
  onOpenArchivedJob,
}) => {
  // Mode & Navigation State
  const [chartMode, setChartMode] = useState<'all_sky' | 'focused'>('focused');
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [panOffset, setPanOffset] = useState<{ raDeg: number; decDeg: number }>({ raDeg: 0, decDeg: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Drag Pan state
  const isDraggingRef = useRef(false);
  const dragStartRef = useRef<{
    x: number;
    y: number;
    initRa: number;
    initDec: number;
    initCenterDec: number;
    rectW: number;
    rectH: number;
  }>({
    x: 0,
    y: 0,
    initRa: 0,
    initDec: 0,
    initCenterDec: 0,
    rectW: 1000,
    rectH: 540,
  });
  const pendingDragPosRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const dragRafRef = useRef<number | null>(null);

  // Canvas layers (직접 캔버스 렌더링으로 드래그 중 60fps 실시간 추적)
  const skyCanvasRef = useRef<HTMLCanvasElement>(null);
  const starsCanvasRef = useRef<HTMLCanvasElement>(null);
  const photoCanvasRef = useRef<HTMLCanvasElement>(null);
  const [chartSize, setChartSize] = useState<{ width: number; height: number }>({ width: 1000, height: 540 });
  const [catalogStars, setCatalogStars] = useState<ChartBgStar[]>(() => getCachedChartStars() ?? []);

  useEffect(() => {
    let alive = true;
    loadChartStarCatalog()
      .then((list) => {
        if (alive && list.length > 0) setCatalogStars(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Display & Visibility Controls
  const [showConstellationLines, setShowConstellationLines] = useState(true);
  const [lineStyle, setLineStyle] = useState<LineBrightness>('glow');
  const [lineWidth, setLineWidth] = useState<'thin' | 'normal' | 'thick'>('thin');
  const [showConstellationNames, setShowConstellationNames] = useState(true);
  const [constellationFilter, setConstellationFilter] = useState<ConstellationFilter>('all');
  const [showStarNames, setShowStarNames] = useState(true);
  const [showStars, setShowStars] = useState(true);
  const [showDeepSkyObjects, setShowDeepSkyObjects] = useState(true);
  const [showDsoLabels, setShowDsoLabels] = useState(true);
  const [showGrid, setShowGrid] = useState(true);
  const [showMilkyWay, setShowMilkyWay] = useState(true);
  // 하이브리드 실사 배경 (NoxChart 와 같은 HiPS 서베이) — 설정 기억
  const readPref = <T,>(key: string, fallback: T): T => {
    try {
      const v = localStorage.getItem(`astroplate_chart_${key}`);
      return v === null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  };
  const [showHybridSky, setShowHybridSky] = useState<boolean>(() => readPref('hybrid', true));
  const [projection, setProjection] = useState<ChartProjection>(() => {
    const v = readPref<string>('projection', 'hybrid');
    return isChartProjection(v) ? v : 'hybrid';
  });
  const [showProjectionMenu, setShowProjectionMenu] = useState(false);
  /** 누르고 있는 동안 true → 내 사진을 숨기고 그 자리의 성도 별을 보여 줌 */
  const [peekChart, setPeekChart] = useState(false);
  // 사진 방향으로 성도 돌리기 (사진 위쪽이 화면 위, 원본과 같은 좌우)
  const [alignToPhoto, setAlignToPhoto] = useState(false);
  // 주변 별자리(사진이 속한 별자리 외)의 선·이름 진하기 — 설정에서 조절, 기억
  const [neighborLineOpacity, setNeighborLineOpacity] = useState<number>(() => readPref('neighborLine', 0.45));
  const [neighborLabelOpacity, setNeighborLabelOpacity] = useState<number>(() => readPref('neighborLabel', 0.55));
  const [neighborLabelSize, setNeighborLabelSize] = useState<'small' | 'normal' | 'large'>(() => readPref('neighborLabelSize', 'small'));
  const [hipsSurvey, setHipsSurvey] = useState<HipsSurveyId>(() => readPref('survey', 'dss2' as HipsSurveyId));
  const [skyOpacity, setSkyOpacity] = useState<number>(() => readPref('skyOpacity', 0.9));
  const [showPhotoOverlay, setShowPhotoOverlay] = useState<boolean>(() => readPref('photo', true));
  const [photoOpacity, setPhotoOpacity] = useState<number>(() => readPref('photoOpacity', 0.65));
  useEffect(() => {
    try {
      localStorage.setItem('astroplate_chart_hybrid', JSON.stringify(showHybridSky));
      localStorage.setItem('astroplate_chart_projection', JSON.stringify(projection));
      localStorage.setItem('astroplate_chart_neighborLine', JSON.stringify(neighborLineOpacity));
      localStorage.setItem('astroplate_chart_neighborLabel', JSON.stringify(neighborLabelOpacity));
      localStorage.setItem('astroplate_chart_neighborLabelSize', JSON.stringify(neighborLabelSize));
      localStorage.setItem('astroplate_chart_survey', JSON.stringify(hipsSurvey));
      localStorage.setItem('astroplate_chart_skyOpacity', JSON.stringify(skyOpacity));
      localStorage.setItem('astroplate_chart_photo', JSON.stringify(showPhotoOverlay));
      localStorage.setItem('astroplate_chart_photoOpacity', JSON.stringify(photoOpacity));
    } catch {}
  }, [showHybridSky, hipsSurvey, skyOpacity, showPhotoOverlay, photoOpacity, projection, neighborLineOpacity, neighborLabelOpacity, neighborLabelSize]);
  const [theme, setTheme] = useState<ChartTheme>('deep_navy');
  const [showControlsMenu, setShowControlsMenu] = useState(false);

  // Per-constellation visibility state (allows hiding specific constellation lines and/or labels)
  const [hiddenConstellationLines, setHiddenConstellationLines] = useState<Set<string>>(new Set());
  const [hiddenConstellationLabels, setHiddenConstellationLabels] = useState<Set<string>>(new Set());
  const [showConstellationSelector, setShowConstellationSelector] = useState(false);
  const [constellationSearchQuery, setConstellationSearchQuery] = useState('');

  // Hover & selection inspection
  const [hoveredCoords, setHoveredCoords] = useState<{ ra: string; dec: string; rawRa: number; rawDec: number } | null>(null);
  const [hoveredConstellation, setHoveredConstellation] = useState<ConstellationFigure | null>(null);
  const [hoveredStar, setHoveredStar] = useState<CatalogStar | null>(null);
  const [hoveredDso, setHoveredDso] = useState<DeepSkyCatalogObject | null>(null);
  const [selectedConstCode, setSelectedConstCode] = useState<string | null>(null);

  const cal = data.calibration;
  const centerRa = cal?.ra || 0;
  const centerDec = cal?.dec || 0;
  const fieldRadiusDeg = cal?.radius || 1.5;
  const widthArcsec = cal?.width_arcsec || (cal?.radius ? cal.radius * 7200 : 3600);
  const heightArcsec = cal?.height_arcsec || widthArcsec;
  const orientation = cal?.orientation || 0;
  const parity = cal?.parity || 1.0;

  // Primary matched constellation
  const primaryConstellation = data.matchedConstellations[0];

  // All available constellation codes (union of CONSTELLATION_FIGURES and IAU_CONSTELLATIONS)
  const allConstellationCodes = useMemo(() => {
    const codes = new Set<string>();
    CONSTELLATION_FIGURES.forEach((f) => codes.add(f.code));
    Object.keys(IAU_CONSTELLATIONS).forEach((c) => codes.add(c));
    return Array.from(codes);
  }, []);

  // Per-constellation visibility helpers
  const isConstellationLineVisible = useCallback(
    (code: string) => {
      if (!showConstellationLines || lineStyle === 'off') return false;
      if (constellationFilter === 'matched_only' && !data.matchedConstellations.some((m) => m.code === code)) {
        return false;
      }
      return !hiddenConstellationLines.has(code);
    },
    [showConstellationLines, lineStyle, constellationFilter, data.matchedConstellations, hiddenConstellationLines]
  );

  const isConstellationLabelVisible = useCallback(
    (code: string) => {
      if (!showConstellationNames) return false;
      if (constellationFilter === 'matched_only' && !data.matchedConstellations.some((m) => m.code === code)) {
        return false;
      }
      return !hiddenConstellationLabels.has(code);
    },
    [showConstellationNames, constellationFilter, data.matchedConstellations, hiddenConstellationLabels]
  );

  const isConstellationVisible = useCallback(
    (code: string) => {
      return !hiddenConstellationLines.has(code) || !hiddenConstellationLabels.has(code);
    },
    [hiddenConstellationLines, hiddenConstellationLabels]
  );

  const toggleSingleConstellation = useCallback((code: string) => {
    const currentlyHidden = hiddenConstellationLines.has(code) && hiddenConstellationLabels.has(code);
    setHiddenConstellationLines((prev) => {
      const next = new Set(prev);
      if (currentlyHidden) next.delete(code);
      else next.add(code);
      return next;
    });
    setHiddenConstellationLabels((prev) => {
      const next = new Set(prev);
      if (currentlyHidden) next.delete(code);
      else next.add(code);
      return next;
    });
  }, [hiddenConstellationLines, hiddenConstellationLabels]);

  const toggleSingleConstellationLine = useCallback((code: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setHiddenConstellationLines((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  }, []);

  const toggleSingleConstellationLabel = useCallback((code: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setHiddenConstellationLabels((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  }, []);

  // Presets for quick DSO / Constellation filtering
  const handleShowAllConstellations = () => {
    setShowConstellationLines(true);
    if (lineStyle === 'off') setLineStyle('glow');
    setShowConstellationNames(true);
    setConstellationFilter('all');
    setHiddenConstellationLines(new Set());
    setHiddenConstellationLabels(new Set());
  };

  const handleHideAllConstellationsForDso = () => {
    setShowConstellationLines(false);
    setShowConstellationNames(false);
    setShowDeepSkyObjects(true);
    setShowDsoLabels(true);
  };

  const handleShowOnlyMatchedConstellations = () => {
    setShowConstellationLines(true);
    if (lineStyle === 'off') setLineStyle('glow');
    setShowConstellationNames(true);
    const matchedCodes = new Set(data.matchedConstellations.map((m) => m.code));
    const toHide = allConstellationCodes.filter((c) => !matchedCodes.has(c));
    setHiddenConstellationLines(new Set(toHide));
    setHiddenConstellationLabels(new Set(toHide));
  };

  const handleHideMatchedConstellationsForFovDso = () => {
    setShowConstellationLines(true);
    if (lineStyle === 'off') setLineStyle('glow');
    setShowConstellationNames(true);
    setShowDeepSkyObjects(true);
    setShowDsoLabels(true);
    const matchedCodes = data.matchedConstellations.map((m) => m.code);
    setHiddenConstellationLines(new Set(matchedCodes));
    setHiddenConstellationLabels(new Set(matchedCodes));
  };

  const isDsoCleanModeActive = !showConstellationLines && !showConstellationNames && showDeepSkyObjects;

  // SVG / Canvas dimensions synced to container size (100% pixel-accurate alignment)
  const width = chartSize.width;
  const height = chartSize.height;

  // Effective center considering user pan
  const currentCenterRa = (centerRa + panOffset.raDeg + 360) % 360;
  const currentCenterDec = Math.max(-89.9, Math.min(89.9, centerDec + panOffset.decDeg));

  // Field spans based on mode and zoom
  const fovSpan = chartMode === 'all_sky' ? 360 / zoomLevel : 75 / zoomLevel;
  const decSpan = chartMode === 'all_sky' ? 180 / zoomLevel : 45 / zoomLevel;

  // All-sky center offset for panning in all-sky mode
  const allSkyCenterRa = ((180 + panOffset.raDeg) % 360 + 360) % 360;

  // ─── 투영 (NoxChart 와 같은 7가지) ──────────────────────────────────────────
  const viewCenterRa = chartMode === 'all_sky' ? allSkyCenterRa : currentCenterRa;
  const viewCenterDec = chartMode === 'all_sky' ? panOffset.decDeg : currentCenterDec;
  const chartFovDeg = projection === 'equirectangular' ? fovSpan : Math.min(maxFovDeg(projection), fovSpan);
  // 사진을 바르게 보이게 하는 회전·뒤집기 — 사진 중심에서 한 번 계산해 두고 옮겨도 그대로 쓴다
  const photoUpright = useMemo(() => {
    if (!alignToPhoto) return null;
    const corners = computeFieldCorners(centerRa, centerDec, widthArcsec, heightArcsec, orientation, parity);
    return photoUprightTransform(
      { projection, ra0: centerRa, dec0: centerDec, fovDeg: chartFovDeg, decSpanDeg: decSpan, width, height },
      corners
    );
  }, [alignToPhoto, centerRa, centerDec, widthArcsec, heightArcsec, orientation, parity, projection, chartFovDeg, decSpan, width, height]);
  const projector = useMemo(
    () =>
      makeProjector({
        projection,
        ra0: viewCenterRa,
        dec0: viewCenterDec,
        // 원통(CAR)은 가로 = 적경 폭, 방위 투영은 가로 = 실제 하늘 시야
        fovDeg: chartFovDeg,
        decSpanDeg: decSpan,
        width,
        height,
        rotationDeg: photoUpright?.rotationDeg ?? 0,
        mirror: photoUpright?.mirror ?? false,
      }),
    [projection, viewCenterRa, viewCenterDec, chartFovDeg, decSpan, width, height, photoUpright]
  );
  const toggleAlignToPhoto = () => {
    setAlignToPhoto((on) => {
      if (!on) {
        // 사진을 중심에 두고 돌린다. 원통 투영(CAR)은 사진을 비스듬히 늘려 바르게 세울 수 없어 AUTO 로 바꾼다
        if (projection === 'equirectangular') setProjection('hybrid');
        setChartMode('focused');
        setPanOffset({ raDeg: 0, decDeg: 0 });
      }
      return !on;
    });
  };
  const proj = projector.project;
  /** 두 점을 잇는 선을 그려도 되는지 (원통 이음매·반대편 하늘 제외) */
  const segmentOk = (a: { x: number; y: number } | null, b: { x: number; y: number } | null) =>
    Boolean(a && b) && Math.hypot(a!.x - b!.x, a!.y - b!.y) < width * (projector.cylindrical ? 0.5 : 0.75);
  const OFF = { x: -9999, y: -9999 };

  // 최신 투영·모드 정보 ref (window mousemove 리스너에서 즉시 참조)
  const dragContextRef = useRef({
    projector,
    fovSpan,
    decSpan,
    chartMode,
    centerDec,
    width,
    height,
  });
  dragContextRef.current = { projector, fovSpan, decSpan, chartMode, centerDec, width, height };

  const applyDragAt = useCallback((clientX: number, clientY: number) => {
    const ctx = dragContextRef.current;
    const start = dragStartRef.current;
    const rectW = Math.max(1, start.rectW);
    const rectH = Math.max(1, start.rectH);

    // 돌린 화면에서 끈 방향을 북쪽이 위인 화면 기준으로 되돌린다
    const { dx, dy } = screenDeltaToBase(clientX - start.x, clientY - start.y, ctx.projector.view);

    // 방위 투영은 화면 1px 이 실제 하늘 각도이므로 적경 이동량을 시작 적위의 cos δ 로 나눈다
    const raDelta = ctx.projector.cylindrical
      ? (dx / rectW) * ctx.fovSpan
      : ((dx / rectW) * ctx.width * ctx.projector.degPerPx) / Math.max(0.08, Math.cos((start.initCenterDec * Math.PI) / 180));
    const decDelta = ctx.projector.cylindrical
      ? (dy / rectH) * ctx.decSpan
      : (dy / rectH) * ctx.height * ctx.projector.degPerPx;

    const baseDec = ctx.chartMode === 'all_sky' ? 0 : ctx.centerDec;
    const minDecOffset = -89.9 - baseDec;
    const maxDecOffset = 89.9 - baseDec;
    const nextDec = Math.max(minDecOffset, Math.min(maxDecOffset, start.initDec + decDelta));

    setPanOffset({
      raDeg: start.initRa + raDelta,
      decDeg: nextDec,
    });
  }, []);

  const stopWindowDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWindowDragRef.current?.(), []);

  // Convert SVG mouse position to celestial coordinates (hover readout only; drag runs on window)
  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (isDraggingRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * width;
    const y = ((e.clientY - rect.top) / rect.height) * height;

    // Coordinate readout (투영의 역변환)
    const sky = projector.unproject(x, y);
    if (!sky) {
      setHoveredCoords(null);
      return;
    }
    const ra = sky.ra;
    const dec = sky.dec;

    setHoveredCoords({
      ra: degToRA_HMS(ra),
      dec: degToDec_DMS(dec),
      rawRa: ra,
      rawDec: dec,
    });
  };

  const handleMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    isDraggingRef.current = true;
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      initRa: panOffset.raDeg,
      initDec: panOffset.decDeg,
      initCenterDec: viewCenterDec,
      rectW: rect.width,
      rectH: rect.height,
    };

    const onWinMove = (ev: MouseEvent) => {
      if (!isDraggingRef.current) return;
      pendingDragPosRef.current = { clientX: ev.clientX, clientY: ev.clientY };
      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          const pos = pendingDragPosRef.current;
          if (pos && isDraggingRef.current) applyDragAt(pos.clientX, pos.clientY);
        });
      }
    };

    const cleanup = () => {
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
      window.removeEventListener('blur', onWinUp);
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      pendingDragPosRef.current = null;
      stopWindowDragRef.current = null;
    };

    const onWinUp = () => {
      if (pendingDragPosRef.current && isDraggingRef.current) {
        applyDragAt(pendingDragPosRef.current.clientX, pendingDragPosRef.current.clientY);
      }
      isDraggingRef.current = false;
      cleanup();
    };

    stopWindowDragRef.current?.();
    stopWindowDragRef.current = cleanup;
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
    window.addEventListener('blur', onWinUp);
  };

  const handleMouseUp = () => {
    isDraggingRef.current = false;
    stopWindowDragRef.current?.();
  };

  // Reset to Photo FOV location
  const handleResetToFOV = () => {
    setPanOffset({ raDeg: 0, decDeg: 0 });
    setZoomLevel(1);
    setChartMode('focused');
  };

  // Reset to default All-Sky
  const handleResetAllSky = () => {
    setAlignToPhoto(false);
    setPanOffset({ raDeg: 0, decDeg: 0 });
    setZoomLevel(1);
    setChartMode('all_sky');
  };

  // Fullscreen toggle
  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      containerRef.current?.requestFullscreen?.();
      setIsFullscreen(true);
    } else {
      document.exitFullscreen?.();
      setIsFullscreen(false);
    }
  };

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // 4 corners of photo's Field of View on the celestial sphere
  const fovCorners = useMemo(() => {
    return computeFieldCorners(centerRa, centerDec, widthArcsec, heightArcsec, orientation, parity);
  }, [centerRa, centerDec, widthArcsec, heightArcsec, orientation, parity]);

  // SVG points string for photo FOV polygon
  const photoCenterPx = proj(centerRa, centerDec) ?? OFF;
  const primaryLabelPx =
    (primaryConstellation &&
      proj(
        IAU_CONSTELLATIONS[primaryConstellation.code]?.raHours * 15 || centerRa,
        IAU_CONSTELLATIONS[primaryConstellation.code]?.decDeg || centerDec
      )) ||
    OFF;

  // 사진 화각 윤곽: 모서리 사이를 잘게 나눠 투영 (방위 투영에서는 변이 휘어 보일 수 있음)
  const fovPolygonXY = useMemo(() => {
    const pts: { x: number; y: number }[] = [];
    for (let i = 0; i < fovCorners.length; i++) {
      const a = fovCorners[i];
      const b = fovCorners[(i + 1) % fovCorners.length];
      let dRa = b.ra - a.ra;
      if (dRa > 180) dRa -= 360;
      if (dRa < -180) dRa += 360;
      for (let k = 0; k < 12; k++) {
        const t = k / 12;
        const q = projector.project(a.ra + dRa * t, a.dec + (b.dec - a.dec) * t);
        if (q) pts.push(q);
      }
    }
    return pts;
  }, [fovCorners, projector]);
  const fovPolygonPoints = fovPolygonXY.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' ');

  // ─── 하이브리드 실사 배경 ─────────────────────────────────────────────────
  // 성도와 똑같은 투영식(raToX/decToY 의 역)으로 화소마다 하늘 좌표를 구해 HiPS 서베이 화소를 가져온다.
  // 그래서 별·별자리선·사진 화각 상자가 실사 배경과 정확히 겹친다.
  const hipsStoreRef = useRef<HipsTileStore | null>(null);
  if (!hipsStoreRef.current) hipsStoreRef.current = new HipsTileStore(200);
  const lastSkyViewRef = useRef<{
    survey: HipsSurveyId;
    projector: typeof projector;
    skyOpacity: number;
    theme: ChartTheme;
    width: number;
    height: number;
  } | null>(null);
  const [skyStatus, setSkyStatus] = useState<{ loading: boolean; error: string | null; order: number; hasSky: boolean }>({
    loading: false,
    error: null,
    order: 0,
    hasSky: false,
  });
  const [tileTick, setTileTick] = useState(0);
  useEffect(() => hipsStoreRef.current!.subscribe(() => setTileTick((t) => t + 1)), []);

  // 내 사진 (풀린 WCS 로 성도에 겹쳐 그림)
  const [photoRaster, setPhotoRaster] = useState<{ data: Uint8ClampedArray; w: number; h: number } | null>(null);
  const photoSrc = data.rawImageUrl || data.imageUrl || '';
  useEffect(() => {
    setPhotoRaster(null);
    if (!photoSrc || !cal) return;
    let alive = true;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (!alive) return;
      try {
        const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.naturalWidth * k));
        c.height = Math.max(1, Math.round(img.naturalHeight * k));
        const ctx = c.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, c.width, c.height);
        setPhotoRaster({ data: ctx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height });
      } catch {
        // 다른 출처 이미지라 화소를 읽을 수 없으면 사진 겹치기만 생략
      }
    };
    img.src = photoSrc;
    return () => {
      alive = false;
    };
  }, [photoSrc, cal]);

  const photoLayer = useMemo<PhotoLayer | null>(() => {
    if (!showPhotoOverlay || !photoRaster || !cal || !(cal.pixscale > 0)) return null;
    const calW = cal.width_arcsec ? Math.round(cal.width_arcsec / cal.pixscale) : photoRaster.w;
    const calH = cal.height_arcsec ? Math.round(cal.height_arcsec / cal.pixscale) : photoRaster.h;
    const sx = photoRaster.w / calW;
    const sy = photoRaster.h / calH;
    return {
      ...photoRaster,
      opacity: photoOpacity,
      centerRa: cal.ra,
      centerDec: cal.dec,
      radiusDeg: (cal.radius || Math.hypot(calW, calH) * cal.pixscale / 7200) * 1.05,
      project: (ra, dec) => {
        const p = wcsSkyToPixel(ra, dec, calW, calH, cal as never);
        return p ? { x: p.x * sx, y: p.y * sy } : null;
      },
    };
  }, [showPhotoOverlay, photoRaster, cal, photoOpacity]);

  // 사진이 성도 위에 그려져 있으면 사진 영역에는 아무것도 겹치지 않게 (윤곽선만 남김)
  const photoVisible = Boolean(showHybridSky && photoLayer && fovPolygonXY.length >= 3);
  // 사진을 숨기는 동안에는 성도 표시도 사진 영역에 다시 보이게 (마스크 해제)
  const photoMaskOn = photoVisible && !peekChart;
  // 사진 화각 이름표는 사진 바깥(오른쪽, 자리가 없으면 왼쪽)에 둔다
  const fovCallout = (() => {
    const W = 165;
    if (!photoVisible) return { x: photoCenterPx.x + 12, y: photoCenterPx.y - 12 };
    const xs = fovPolygonXY.map((q) => q.x);
    const ys = fovPolygonXY.map((q) => q.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    let x = maxX + 12;
    if (x + W > width - 8) x = minX - W - 12;
    if (x < 8) x = Math.max(8, Math.min(width - W - 8, maxX + 12));
    let y = Math.max(28, Math.min(height - 8, (minY + maxY) / 2 + 6));
    // 좌우 어디에도 자리가 없으면 위/아래
    if (x + W > minX && x < maxX) y = minY - 14 > 28 ? minY - 14 : Math.min(height - 8, maxY + 32);
    return { x, y };
  })();

  const themeBg: [number, number, number] =
    theme === 'true_black' ? [0, 0, 0] : theme === 'blueprint' ? [8, 26, 48] : [6, 10, 23];

  // ─── 직접 캔버스 렌더링 (비동기 toBlob 제거 → 드래그 중 즉시 60fps 추적) ───
  const latestSkyRef = useRef({
    showHybridSky,
    hipsSurvey,
    projector,
    skyOpacity,
    themeBg,
    width,
    height,
  });
  latestSkyRef.current = { showHybridSky, hipsSurvey, projector, skyOpacity, themeBg, width, height };
  const pendingSkyRafRef = useRef<number | null>(null);
  const skySettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const drawSkyCanvas = useCallback((scale: number) => {
    const canvas = skyCanvasRef.current;
    const s = latestSkyRef.current;
    if (!canvas) return;
    if (!s.showHybridSky) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const store = hipsStoreRef.current!;
    const outW = Math.max(1, Math.round(s.width * scale));
    const outH = Math.max(1, Math.round(s.height * scale));
    const res = renderHybridSky({
      store,
      survey: s.hipsSurvey,
      outW,
      outH,
      toSky: (px, py) => s.projector.unproject(px / scale, py / scale),
      degPerPx: s.projector.degPerPx / scale,
      opacity: s.skyOpacity,
      bg: s.themeBg,
      photo: null,
      fast: scale < 0.9,
    });
    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW;
      canvas.height = outH;
    }
    canvas.getContext('2d')!.putImageData(res.image, 0, 0);
    const nextLoading = !res.hasSky || res.pendingFraction > 0.002;
    const nextError = store.allskyFailed(s.hipsSurvey) ? store.lastError ?? '실사 배경을 불러오지 못했습니다.' : null;
    setSkyStatus((prev) =>
      prev.loading === nextLoading && prev.error === nextError && prev.order === res.usedOrder && prev.hasSky === res.hasSky
        ? prev
        : { loading: nextLoading, error: nextError, order: res.usedOrder, hasSky: res.hasSky }
    );
  }, []);

  useEffect(() => {
    if (!showHybridSky) {
      if (skySettleTimerRef.current) {
        clearTimeout(skySettleTimerRef.current);
        skySettleTimerRef.current = null;
      }
      const canvas = skyCanvasRef.current;
      if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const fullScale = Math.min(1.5, window.devicePixelRatio || 1);
    const prev = lastSkyViewRef.current;
    const isTileOnlyUpdate =
      prev !== null &&
      prev.survey === hipsSurvey &&
      prev.projector === projector &&
      prev.skyOpacity === skyOpacity &&
      prev.theme === theme &&
      prev.width === width &&
      prev.height === height;
    lastSkyViewRef.current = { survey: hipsSurvey, projector, skyOpacity, theme, width, height };

    if (isTileOnlyUpdate) {
      if (!isDraggingRef.current && pendingSkyRafRef.current === null) {
        pendingSkyRafRef.current = requestAnimationFrame(() => {
          pendingSkyRafRef.current = null;
          drawSkyCanvas(fullScale);
        });
      }
      return;
    }

    // 드래그·이동 중에는 이미 예약된 rAF 를 취소하지 않고 그대로 그려 매 프레임 즉각 따라오게 함
    if (pendingSkyRafRef.current === null) {
      pendingSkyRafRef.current = requestAnimationFrame(() => {
        pendingSkyRafRef.current = null;
        drawSkyCanvas(isDraggingRef.current ? 0.38 : 0.48);
      });
    }
    if (skySettleTimerRef.current) clearTimeout(skySettleTimerRef.current);
    skySettleTimerRef.current = setTimeout(() => {
      skySettleTimerRef.current = null;
      drawSkyCanvas(fullScale);
    }, 120);
  }, [showHybridSky, hipsSurvey, projector, skyOpacity, theme, width, height, tileTick, drawSkyCanvas]);

  useEffect(
    () => () => {
      if (pendingSkyRafRef.current !== null) cancelAnimationFrame(pendingSkyRafRef.current);
      if (skySettleTimerRef.current) clearTimeout(skySettleTimerRef.current);
    },
    []
  );

  // ─── 배경 별 성도 캔버스 (실제 HYG + Tycho-2 3,764개 + 확대 시 전천 인덱스 심우주 별) ───
  useLayoutEffect(() => {
    const canvas = starsCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(1, Math.round(width * dpr));
    const ch = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);
    if (!showStars) return;

    ctx.save();
    ctx.scale(dpr, dpr);

    const fov = projector.view.projection === 'equirectangular' ? fovSpan : Math.min(maxFovDeg(projection), fovSpan);
    const maxMag = fov > 180 ? 6.2 : fov > 90 ? 6.7 : 14.0;
    const sizeBoost = fov > 140 ? 0.92 : fov > 60 ? 1.05 : 1.18;

    const drawStarDot = (
      sx: number,
      sy: number,
      mag: number,
      rCol: number,
      gCol: number,
      bCol: number,
      isDeepField = false
    ) => {
      if (sx < -6 || sx > width + 6 || sy < -6 || sy > height + 6) return;
      // 등급에 따른 자연스러운 점 크기·밝기
      const magNorm = Math.max(0, 7.2 - mag);
      const radius = isDeepField
        ? Math.max(0.6, Math.min(1.35, (10.5 - mag) * 0.22))
        : Math.max(0.75, Math.min(3.4, (0.55 + magNorm * 0.34) * sizeBoost));
      const alpha = isDeepField
        ? Math.max(0.32, Math.min(0.82, 0.3 + (10.5 - mag) * 0.12))
        : Math.max(0.45, Math.min(1, 0.42 + magNorm * 0.11));

      // 밝은 별(3.8등급 이하)은 부드러운 별빛 후광 추가
      if (!isDeepField && mag < 3.8) {
        const haloR = radius * (mag < 1.8 ? 3.2 : 2.3);
        ctx.fillStyle = `rgba(${rCol},${gCol},${bCol},${(alpha * (mag < 1.8 ? 0.24 : 0.16)).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = `rgba(${rCol},${gCol},${bCol},${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fill();

      // 아주 밝은 별 중심 하이라이트
      if (!isDeepField && mag < 3.0) {
        ctx.fillStyle = `rgba(255,255,255,${Math.min(0.95, alpha).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(sx, sy, radius * 0.55, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    for (let i = 0; i < catalogStars.length; i++) {
      const st = catalogStars[i];
      if (st.mag > maxMag) break;
      const p = projector.project(st.ra, st.dec);
      if (!p) continue;
      drawStarDot(p.x, p.y, st.mag, st.r, st.g, st.b, false);
    }

    // 확대 구간(≤ 55°)에서 전천 인덱스가 이미 메모리에 있으면 6.3~10.5등급 심우주 배경 별도 추가로 표시
    if (fov <= 55) {
      const allSkyIdx = getLoadedAllSkyIndex();
      if (allSkyIdx) {
        const coneRadius = Math.min(35, fov * 0.85);
        const ids = queryAllSkyCone(allSkyIdx, viewCenterRa, viewCenterDec, coneRadius);
        const limit = Math.min(ids.length, fov <= 15 ? 2400 : 1400);
        for (let k = 0; k < limit; k++) {
          const idx = ids[k];
          const m = allSkyIdx.mag[idx];
          if (m < 6.0 || m > 10.6) continue;
          const p = projector.project(allSkyIdx.ra[idx], allSkyIdx.dec[idx]);
          if (!p) continue;
          drawStarDot(p.x, p.y, m, 224, 236, 255, true);
        }
      }
    }

    // 내 사진이 겹쳐진 영역에서는 별 마커를 깨끗이 지워 사진 가림 방지
    if (photoMaskOn && fovPolygonXY.length >= 3) {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.beginPath();
      ctx.moveTo(fovPolygonXY[0].x, fovPolygonXY[0].y);
      for (let i = 1; i < fovPolygonXY.length; i++) {
        ctx.lineTo(fovPolygonXY[i].x, fovPolygonXY[i].y);
      }
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }, [catalogStars, showStars, projector, width, height, fovSpan, projection, viewCenterRa, viewCenterDec, photoMaskOn, fovPolygonXY]);

  // ─── 내 사진 층 (직접 캔버스 렌더링, 비동기 toBlob 제거) ───
  const latestPhotoRef = useRef({
    showHybridSky,
    photoLayer,
    peekChart,
    projector,
    fovPolygonXY,
    width,
    height,
  });
  latestPhotoRef.current = { showHybridSky, photoLayer, peekChart, projector, fovPolygonXY, width, height };
  const pendingPhotoRafRef = useRef<number | null>(null);
  const photoSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const drawPhotoCanvas = useCallback((scale: number) => {
    const canvas = photoCanvasRef.current;
    const p = latestPhotoRef.current;
    if (!canvas) return;
    if (!p.showHybridSky || !p.photoLayer || p.peekChart || p.fovPolygonXY.length < 3) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const outW = Math.max(1, Math.round(p.width * scale));
    const outH = Math.max(1, Math.round(p.height * scale));
    const xs = p.fovPolygonXY.map((q) => q.x * scale);
    const ys = p.fovPolygonXY.map((q) => q.y * scale);
    const img = renderPhotoLayer({
      outW,
      outH,
      toSky: (px, py) => p.projector.unproject(px / scale, py / scale),
      photo: p.photoLayer,
      bbox: { x0: Math.min(...xs) - 2, y0: Math.min(...ys) - 2, x1: Math.max(...xs) + 2, y1: Math.max(...ys) + 2 },
    });
    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW;
      canvas.height = outH;
    }
    canvas.getContext('2d')!.putImageData(img, 0, 0);
  }, []);

  useEffect(() => {
    if (!showHybridSky || !photoLayer || peekChart || fovPolygonXY.length < 3) {
      if (photoSettleTimerRef.current) {
        clearTimeout(photoSettleTimerRef.current);
        photoSettleTimerRef.current = null;
      }
      const canvas = photoCanvasRef.current;
      if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const fullScale = Math.min(1.5, window.devicePixelRatio || 1);
    if (pendingPhotoRafRef.current === null) {
      pendingPhotoRafRef.current = requestAnimationFrame(() => {
        pendingPhotoRafRef.current = null;
        drawPhotoCanvas(isDraggingRef.current ? 0.45 : 0.55);
      });
    }
    if (photoSettleTimerRef.current) clearTimeout(photoSettleTimerRef.current);
    photoSettleTimerRef.current = setTimeout(() => {
      photoSettleTimerRef.current = null;
      drawPhotoCanvas(fullScale);
    }, 130);
  }, [showHybridSky, photoLayer, peekChart, projector, width, height, drawPhotoCanvas]);

  useEffect(
    () => () => {
      if (pendingPhotoRafRef.current !== null) cancelAnimationFrame(pendingPhotoRafRef.current);
      if (photoSettleTimerRef.current) clearTimeout(photoSettleTimerRef.current);
    },
    []
  );

  // ─── 분석한 사진 모두 보기 (보관된 작업기록의 사진을 풀린 위치에 한꺼번에) ───
  const archiveCanvasRef = useRef<HTMLCanvasElement>(null);
  const [showArchive, setShowArchive] = useState(false);
  // '사진 모두'일 때 성도(사진을 뺀 모든 표시)의 밝기 — 기억해 둔다
  const [archiveChartBrightness, setArchiveChartBrightness] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('astroplate_chart_archive_brightness'));
      return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.35;
    } catch {
      return 0.35;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('astroplate_chart_archive_brightness', String(archiveChartBrightness));
    } catch {}
  }, [archiveChartBrightness]);
  type ArchiveEntry = {
    jobId: string;
    title: string;
    src: string;
    cal: NonNullable<SolvedAstroData['calibration']>;
    calW: number;
    calH: number;
    corners: { ra: number; dec: number }[];
  };
  const archiveEntries = useMemo<ArchiveEntry[]>(() => {
    const out: ArchiveEntry[] = [];
    const seen = new Set<string>();
    for (const j of archivedJobs ?? []) {
      const id = String(j.jobId);
      if (seen.has(id) || id === String(data.jobId)) continue;
      const c = j.solvedData?.calibration;
      if (!c || !(c.pixscale > 0) || !Number.isFinite(c.ra) || !Number.isFinite(c.dec)) continue;
      const src = j.rawImageUrl || j.solvedData?.rawImageUrl || j.imageUrl || j.solvedData?.imageUrl || '';
      seen.add(id);
      const wA = c.width_arcsec || (c.radius ? c.radius * 7200 : 3600);
      const hA = c.height_arcsec || wA;
      out.push({
        jobId: id,
        title: j.title || j.primaryConstellationKo || `Job #${id}`,
        src: src.startsWith('idb:') ? '' : src,
        cal: c,
        calW: Math.max(1, Math.round(wA / c.pixscale)),
        calH: Math.max(1, Math.round(hA / c.pixscale)),
        corners: computeFieldCorners(c.ra, c.dec, wA, hA, c.orientation || 0, c.parity || 1),
      });
    }
    // 오래된 사진이 아래, 최근 사진이 위에 오게
    return out.reverse();
  }, [archivedJobs, data.jobId]);

  // 사진 화소 (보관함 사진을 작게 줄여 읽어 둔다)
  const archiveRasterCache = useRef(new Map<string, { data: Uint8ClampedArray; w: number; h: number } | null>());
  const [archiveTick, setArchiveTick] = useState(0);
  useEffect(() => {
    if (!showArchive) return;
    let alive = true;
    (async () => {
      for (const e of archiveEntries) {
        if (!alive) return;
        const key = `${e.jobId}|${e.src}`;
        if (!e.src || archiveRasterCache.current.has(key)) continue;
        const raster = await new Promise<{ data: Uint8ClampedArray; w: number; h: number } | null>((resolve) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            try {
              const k = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
              const c = document.createElement('canvas');
              c.width = Math.max(1, Math.round(img.naturalWidth * k));
              c.height = Math.max(1, Math.round(img.naturalHeight * k));
              const ctx = c.getContext('2d', { willReadFrequently: true });
              if (!ctx) return resolve(null);
              ctx.drawImage(img, 0, 0, c.width, c.height);
              resolve({ data: ctx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height });
            } catch {
              resolve(null);
            }
          };
          img.onerror = () => resolve(null);
          img.src = e.src;
        });
        archiveRasterCache.current.set(key, raster);
        if (alive) setArchiveTick((t) => t + 1);
      }
    })();
    return () => {
      alive = false;
    };
  }, [showArchive, archiveEntries]);

  const archiveLayers = useMemo(() => {
    if (!showArchive) return [];
    const layers: { entry: ArchiveEntry; photo: PhotoLayer | null }[] = [];
    for (const e of archiveEntries) {
      const r = archiveRasterCache.current.get(`${e.jobId}|${e.src}`) ?? null;
      const sx = r ? r.w / e.calW : 1;
      const sy = r ? r.h / e.calH : 1;
      layers.push({
        entry: e,
        photo: r
          ? {
              ...r,
              opacity: photoOpacity,
              centerRa: e.cal.ra,
              centerDec: e.cal.dec,
              radiusDeg: (e.cal.radius || (Math.hypot(e.calW, e.calH) * e.cal.pixscale) / 7200) * 1.05,
              project: (ra, dec) => {
                const p = wcsSkyToPixel(ra, dec, e.calW, e.calH, e.cal as never);
                return p ? { x: p.x * sx, y: p.y * sy } : null;
              },
            }
          : null,
      });
    }
    return layers;
    // archiveTick: 사진 화소가 새로 읽힐 때마다 다시 만든다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showArchive, archiveEntries, archiveTick, photoOpacity]);

  // 화면에서의 윤곽 (변을 잘게 나눠 투영)
  const archiveOutlines = useMemo(() => {
    if (!showArchive) return [];
    return archiveEntries.map((e) => {
      const pts: { x: number; y: number }[] = [];
      const sky: { ra: number; dec: number }[] = [];
      let broken = false;
      for (let i = 0; i < e.corners.length; i++) {
        const a = e.corners[i];
        const b = e.corners[(i + 1) % e.corners.length];
        let dRa = b.ra - a.ra;
        if (dRa > 180) dRa -= 360;
        if (dRa < -180) dRa += 360;
        for (let k = 0; k < 6; k++) {
          const t = k / 6;
          const ra = a.ra + dRa * t;
          const dec = a.dec + (b.dec - a.dec) * t;
          const q = projector.project(ra, dec);
          if (q) {
            pts.push(q);
            sky.push({ ra, dec });
          } else broken = true;
        }
      }
      // 원통형 투영에서 경도 이음매(화면 좌우 끝)에 걸려 찢어진 윤곽만 뺀다:
      // 이웃한 두 점의 화면 거리가 하늘 거리로 기대되는 값보다 훨씬 크면 이음매를 건넌 것이다.
      // (예전에는 윤곽이 화면 절반보다 크면 뺐는데, 그러면 크게 확대했을 때 사진이 사라졌다)
      if (projector.cylindrical && pts.length >= 3) {
        for (let i = 0; i < pts.length && !broken; i++) {
          const j = (i + 1) % pts.length;
          let dRa = sky[j].ra - sky[i].ra;
          if (dRa > 180) dRa -= 360;
          if (dRa < -180) dRa += 360;
          const expect = (Math.abs(dRa) + Math.abs(sky[j].dec - sky[i].dec)) / projector.degPerPx;
          if (Math.hypot(pts[j].x - pts[i].x, pts[j].y - pts[i].y) > expect * 3 + 40) broken = true;
        }
      }
      const center = projector.project(e.cal.ra, e.cal.dec);
      return { entry: e, pts: broken ? [] : pts, center };
    });
  }, [showArchive, archiveEntries, projector, width, height]);

  const latestArchiveRef = useRef({ archiveLayers, archiveOutlines, projector, width, height, showArchive, peekChart });
  latestArchiveRef.current = { archiveLayers, archiveOutlines, projector, width, height, showArchive, peekChart };
  const pendingArchiveRafRef = useRef<number | null>(null);
  const archiveSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drawArchiveCanvas = useCallback((scale: number) => {
    const canvas = archiveCanvasRef.current;
    const p = latestArchiveRef.current;
    if (!canvas) return;
    if (!p.showArchive || p.peekChart) {
      canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const outW = Math.max(1, Math.round(p.width * scale));
    const outH = Math.max(1, Math.round(p.height * scale));
    const photos: { photo: PhotoLayer; bbox: { x0: number; y0: number; x1: number; y1: number } }[] = [];
    for (let i = 0; i < p.archiveLayers.length; i++) {
      const ph = p.archiveLayers[i].photo;
      const ol = p.archiveOutlines[i];
      if (!ph || !ol || ol.pts.length < 3) continue;
      const xs = ol.pts.map((q) => q.x * scale);
      const ys = ol.pts.map((q) => q.y * scale);
      photos.push({ photo: ph, bbox: { x0: Math.min(...xs) - 2, y0: Math.min(...ys) - 2, x1: Math.max(...xs) + 2, y1: Math.max(...ys) + 2 } });
    }
    if (canvas.width !== outW || canvas.height !== outH) {
      canvas.width = outW;
      canvas.height = outH;
    }
    const img = renderPhotoLayers({
      outW,
      outH,
      toSky: (px, py) => p.projector.unproject(px / scale, py / scale),
      photos,
    });
    canvas.getContext('2d')!.putImageData(img, 0, 0);
  }, []);

  useEffect(() => {
    if (!showArchive || peekChart) {
      if (archiveSettleTimerRef.current) {
        clearTimeout(archiveSettleTimerRef.current);
        archiveSettleTimerRef.current = null;
      }
      const canvas = archiveCanvasRef.current;
      if (canvas) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const fullScale = Math.min(1.5, window.devicePixelRatio || 1);
    if (pendingArchiveRafRef.current === null) {
      pendingArchiveRafRef.current = requestAnimationFrame(() => {
        pendingArchiveRafRef.current = null;
        drawArchiveCanvas(isDraggingRef.current ? 0.4 : 0.5);
      });
    }
    if (archiveSettleTimerRef.current) clearTimeout(archiveSettleTimerRef.current);
    archiveSettleTimerRef.current = setTimeout(() => {
      archiveSettleTimerRef.current = null;
      drawArchiveCanvas(fullScale);
    }, 140);
  }, [showArchive, archiveLayers, archiveOutlines, peekChart, projector, width, height, drawArchiveCanvas]);

  useEffect(
    () => () => {
      if (pendingArchiveRafRef.current !== null) cancelAnimationFrame(pendingArchiveRafRef.current);
      if (archiveSettleTimerRef.current) clearTimeout(archiveSettleTimerRef.current);
    },
    []
  );

  const toggleArchive = () => {
    const next = !showArchive;
    setShowArchive(next);
    if (next) {
      // 여러 사진을 한눈에 보도록 전천 모드로
      setChartMode('all_sky');
      setZoomLevel(1);
      setPanOffset({ raDeg: 0, decDeg: 0 });
    }
  };

  const toggleAlignToPhotoRef = useRef(toggleAlignToPhoto);
  toggleAlignToPhotoRef.current = toggleAlignToPhoto;
  // 누르는 동안 사진 숨기기 (버튼·H 키) — 떼면 다시 보임
  useEffect(() => {
    const isTyping = (t: EventTarget | null) =>
      t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    const down = (e: KeyboardEvent) => {
      if ((e.key === 'h' || e.key === 'H' || e.key === 'ㅗ') && !e.repeat && !isTyping(e.target)) setPeekChart(true);
      if ((e.key === 'r' || e.key === 'R' || e.key === 'ㄱ') && !e.repeat && !isTyping(e.target) && !e.ctrlKey && !e.metaKey)
        toggleAlignToPhotoRef.current();
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === 'h' || e.key === 'H' || e.key === 'ㅗ') setPeekChart(false);
    };
    const blur = () => setPeekChart(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, []);

  // 좌표 격자: 화면에 보이는 하늘 범위를 역투영으로 잰 뒤 간격을 정하고, 선을 투영해 곡선으로 그린다
  const gridSteps = useMemo(() => {
    const DEC = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1800].map((m) => m / 60);
    const RA = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200].map((x) => (x / 3600) * 15);
    const samples: { ra: number; dec: number }[] = [];
    for (let i = 0; i <= 24; i++)
      for (let j = 0; j <= 14; j++) {
        const q = projector.unproject((i / 24) * width, (j / 14) * height);
        if (q) samples.push(q);
      }
    if (!samples.length) return { decStep: 30, raStep: 30, dec: [], ra: [] as GridPolyline[] };
    let decMin = Math.min(...samples.map((q) => q.dec));
    let decMax = Math.max(...samples.map((q) => q.dec));
    const poleN = proj(0, 90);
    const poleS = proj(0, -90);
    const inside = (q: { x: number; y: number } | null) => q && q.x >= 0 && q.y >= 0 && q.x <= width && q.y <= height;
    if (inside(poleN)) decMax = 90;
    if (inside(poleS)) decMin = -90;
    const rel = samples.map((q) => ((q.ra - viewCenterRa + 540) % 360) - 180);
    let raLo = viewCenterRa + Math.min(...rel);
    let raHi = viewCenterRa + Math.max(...rel);
    if (inside(poleN) || inside(poleS) || raHi - raLo > 300) {
      raLo = 0;
      raHi = 360;
    }
    const decStep = DEC.find((d) => (decMax - decMin) / d <= 7) ?? 30;
    const cosDec = Math.max(0.05, Math.cos((viewCenterDec * Math.PI) / 180));
    const raStep =
      RA.find((r) => (projector.cylindrical ? true : r * cosDec >= decStep * 0.6) && (raHi - raLo) / r <= 9) ?? 30;
    const trace = (fn: (t: number) => [number, number], n: number) => {
      const segs: { x: number; y: number }[][] = [];
      let cur: { x: number; y: number }[] = [];
      let prev: { x: number; y: number } | null = null;
      for (let i = 0; i <= n; i++) {
        const [ra, dec] = fn(i / n);
        const q = proj(ra, dec);
        if (!q || (prev && !segmentOk(prev, q))) {
          if (cur.length > 1) segs.push(cur);
          cur = q ? [q] : [];
        } else cur.push(q);
        prev = q;
      }
      if (cur.length > 1) segs.push(cur);
      return segs;
    };
    const lo = Math.max(-89.999, decMin - decStep);
    const hi = Math.min(89.999, decMax + decStep);
    const dec: GridPolyline[] = [];
    for (let d = Math.ceil(decMin / decStep) * decStep; d <= decMax + 1e-9 && dec.length < 40; d += decStep) {
      if (Math.abs(d) >= 90 - 1e-9) continue;
      const v = Number(d.toFixed(6));
      dec.push({ value: v, segs: trace((t) => [raLo + t * (raHi - raLo), v], 160) });
    }
    const ra: GridPolyline[] = [];
    for (let r = Math.ceil(raLo / raStep) * raStep; r < raHi - 1e-9 + (raHi - raLo >= 360 ? 0 : raStep * 1e-6) && ra.length < 60; r += raStep) {
      const v = ((Number(r.toFixed(6)) % 360) + 360) % 360;
      ra.push({ value: v, segs: trace((t) => [v, lo + t * (hi - lo)], 120) });
    }
    return { decStep, raStep, dec, ra };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projector]);

  // 성도 위 + / − 버튼과 마우스 휠로 화각 확대·축소 (×1.5 단계)
  const zoomBy = useCallback((factor: number) => {
    setZoomLevel((z) => Number(Math.max(0.6, Math.min(MAX_ZOOM, z * factor)).toFixed(2)));
  }, []);
  const chartAreaRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = chartAreaRef.current;
    if (!el) return;
    const syncSize = () => {
      const w = Math.max(320, Math.round(el.clientWidth));
      const h = Math.max(240, Math.round(el.clientHeight));
      setChartSize((prev) => (Math.abs(prev.width - w) < 2 && Math.abs(prev.height - h) < 2 ? prev : { width: w, height: h }));
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    // React 의 onWheel 은 passive 라 페이지 스크롤을 막지 못하므로 직접 등록
    const onWheel = (e: WheelEvent) => {
      // 성도 위에 띄운 조절 상자(밝기 슬라이더 등) 위에서는 확대·축소하지 않음
      if ((e.target as HTMLElement | null)?.closest?.('[data-chart-overlay]')) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.25 : 1 / 1.25);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener('wheel', onWheel);
    };
  }, [zoomBy]);
  const shownFovDeg = projector.view.projection === 'equirectangular' ? fovSpan : Math.min(maxFovDeg(projection), fovSpan);
  const fmtFov = (d: number) => (d >= 10 ? `${d.toFixed(0)}°` : d >= 1 ? `${d.toFixed(1)}°` : `${(d * 60).toFixed(0)}′`);

  // 사진 화각에 맞춰 확대 (사진 가로가 화면 가로의 약 1/3)
  const handleZoomToPhoto = () => {
    const photoWidthDeg = widthArcsec / 3600;
    // 원통(CAR)은 적경 폭이 1/cos δ 만큼 넓어지고, 방위 투영은 실제 하늘 각도 그대로
    const raWidth =
      projection === 'equirectangular' ? photoWidthDeg / Math.max(0.1, Math.cos((centerDec * Math.PI) / 180)) : photoWidthDeg;
    const z = 75 / Math.max(0.05, raWidth * 3);
    setChartMode('focused');
    setPanOffset({ raDeg: 0, decDeg: 0 });
    setZoomLevel(Number(Math.max(0.6, Math.min(MAX_ZOOM, z)).toFixed(2)));
  };

  const [isAladinOpen, setIsAladinOpen] = useState(false);

  // Line stroke width based on setting
  const strokeWidthPx = lineWidth === 'thick' ? 2.6 : lineWidth === 'normal' ? 1.8 : 1.2;

  // Filtered constellations for rendering lines
  const activeConstellations = useMemo(() => {
    return CONSTELLATION_FIGURES.filter((fig) => isConstellationLineVisible(fig.code));
  }, [isConstellationLineVisible]);

  // Combined list of constellations for the per-constellation selector panel
  const selectorConstellationList = useMemo(() => {
    const matchedCodes = new Set(data.matchedConstellations.map((m) => m.code));
    const items = CONSTELLATION_FIGURES.map((fig) => {
      const dsoList = DEEP_SKY_OBJECTS.filter((d) => d.constellation === fig.code);
      return {
        code: fig.code,
        nameKo: fig.nameKo,
        nameEn: fig.nameEn,
        family: fig.family,
        isMatched: matchedCodes.has(fig.code),
        isPrimary: primaryConstellation?.code === fig.code,
        dsoCount: dsoList.length,
        dsoNames: dsoList.map((d) => d.catalogId).join(', '),
      };
    });

    // Sort: primary first, then matched, then by DSO count descending, then alphabetically
    items.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      if (a.isMatched !== b.isMatched) return a.isMatched ? -1 : 1;
      if (b.dsoCount !== a.dsoCount) return b.dsoCount - a.dsoCount;
      return a.nameKo.localeCompare(b.nameKo, 'ko');
    });

    if (!constellationSearchQuery.trim()) return items;
    const q = constellationSearchQuery.trim().toLowerCase();
    return items.filter(
      (item) =>
        item.nameKo.toLowerCase().includes(q) ||
        item.nameEn.toLowerCase().includes(q) ||
        item.code.toLowerCase().includes(q) ||
        item.dsoNames.toLowerCase().includes(q)
    );
  }, [data.matchedConstellations, primaryConstellation, constellationSearchQuery]);

  // Count of visible constellations
  const visibleConstellationCount = useMemo(() => {
    if (!showConstellationLines && !showConstellationNames) return 0;
    return CONSTELLATION_FIGURES.filter(
      (f) => isConstellationLineVisible(f.code) || isConstellationLabelVisible(f.code)
    ).length;
  }, [showConstellationLines, showConstellationNames, isConstellationLineVisible, isConstellationLabelVisible]);

  // Milky way SVG path generator (breaks path across meridian wrap seam)
  const milkyWayPath = useMemo(() => {
    if (MILKY_WAY_COORDINATES.length === 0) return '';
    let path = '';
    let prev: { x: number; y: number } | null = null;
    for (const [ra, dec] of MILKY_WAY_COORDINATES) {
      const q = proj(ra, dec);
      if (!q) {
        prev = null;
        continue;
      }
      path += segmentOk(prev, q) ? ` L ${q.x},${q.y}` : ` M ${q.x},${q.y}`;
      prev = q;
    }
    return path.trim();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projector]);

  // Helper to split lines across meridian in All-sky mode
  const renderConstellationLine = (
    [ra1, dec1, ra2, dec2]: [number, number, number, number],
    key: string,
    isPrimary: boolean,
    isMatched: boolean,
    isHovered: boolean
  ) => {
    let strokeColor = '#38bdf8'; // Default electric sky blue
    let strokeOpacity = 0.85;

    if (lineStyle === 'amber') {
      strokeColor = '#fbbf24';
    } else if (lineStyle === 'sharp') {
      strokeColor = '#f8fafc';
      strokeOpacity = 0.95;
    } else if (lineStyle === 'subtle') {
      strokeColor = '#818cf8';
      strokeOpacity = 0.6;
    }

    if (isPrimary) {
      strokeColor = '#38bdf8'; // Glowing neon cyan for solved constellation
      strokeOpacity = 1.0;
    } else if (isMatched) {
      strokeColor = '#a855f7'; // Purple-indigo for adjacent matched
      strokeOpacity = 0.9;
    }

    if (isHovered) {
      strokeColor = '#facc15'; // Brilliant gold on hover
      strokeOpacity = 1.0;
    }

    // 주변 별자리 선은 설정한 진하기만큼 흐리게 (사진의 별자리·마우스를 올린 별자리는 그대로)
    if (!isPrimary && !isHovered) strokeOpacity *= neighborLineOpacity;
    const currentWidth = isPrimary || isHovered ? strokeWidthPx * 1.4 : strokeWidthPx;

    const p1 = proj(ra1, dec1);
    const p2 = proj(ra2, dec2);
    if (!p1 || !p2) return null;
    const x1 = p1.x;
    const y1 = p1.y;
    const x2 = p2.x;
    const y2 = p2.y;
    // 방위 투영에서 화면 반대편으로 튀는 선(뒤쪽 하늘)은 그리지 않음
    if (!projector.cylindrical && !segmentOk(p1, p2)) return null;

    // Check if line wraps across left/right boundary of the viewport (원통 투영의 0h/24h 이음매)
    if (projector.cylindrical && Math.abs(x1 - x2) > width * 0.5) {
      const isP1Left = x1 < x2;
      const lx = isP1Left ? x1 : x2;
      const ly = isP1Left ? y1 : y2;
      const rx = isP1Left ? x2 : x1;
      const ry = isP1Left ? y2 : y1;
      const midY = (ly + ry) / 2;

      return (
        <g key={key}>
          <line
            x1={lx}
            y1={ly}
            x2={0}
            y2={midY}
            stroke={strokeColor}
            strokeWidth={currentWidth}
            strokeOpacity={strokeOpacity}
            strokeLinecap="round"
            filter={lineStyle === 'glow' || isPrimary ? 'url(#line-glow)' : undefined}
          />
          <line
            x1={width}
            y1={midY}
            x2={rx}
            y2={ry}
            stroke={strokeColor}
            strokeWidth={currentWidth}
            strokeOpacity={strokeOpacity}
            strokeLinecap="round"
            filter={lineStyle === 'glow' || isPrimary ? 'url(#line-glow)' : undefined}
          />
        </g>
      );
    }

    // Skip if totally outside viewport in focused mode
    if (chartMode === 'focused') {
      const margin = 100;
      if (
        (x1 < -margin && x2 < -margin) ||
        (x1 > width + margin && x2 > width + margin) ||
        (y1 < -margin && y2 < -margin) ||
        (y1 > height + margin && y2 > height + margin)
      ) {
        return null;
      }
    }

    return (
      <line
        key={key}
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        stroke={strokeColor}
        strokeWidth={currentWidth}
        strokeOpacity={strokeOpacity}
        strokeLinecap="round"
        filter={lineStyle === 'glow' || isPrimary || isHovered ? 'url(#line-glow)' : undefined}
      />
    );
  };

  return (
    <div
      ref={containerRef}
      className={`rounded-2xl border transition-all duration-300 flex flex-col shadow-2xl ${
        isFullscreen
          ? 'fixed inset-0 z-50 bg-slate-950 p-4 rounded-none'
          : 'bg-slate-900 border-slate-800 p-3 flex-1 min-h-0 h-full'
      }`}
    >
      {/* Header Bar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 mb-2 pb-2 border-b border-slate-800">
        <div className="min-w-0">
          <div className="flex items-center space-x-2">
            <Globe className="w-4 h-4 text-sky-400 animate-pulse shrink-0" />
            <h3 className="text-sm sm:text-base font-bold text-white tracking-tight flex items-center space-x-2 truncate">
              <span>실시간 전천 성도 (Celestial Star Chart)</span>
              <span className="hidden xl:inline text-[11px] px-2 py-0.5 rounded-full bg-sky-950 text-sky-300 border border-sky-800 font-medium">
                고선명 별자리 &amp; 딥스카이 성도
              </span>
            </h3>
          </div>
        </div>

        {/* View Mode Controls & Quick Toggles */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Chart Mode Toggle */}
          <div className="bg-slate-950 rounded-xl p-1 flex items-center space-x-1 border border-slate-800 shadow-inner">
            <button
              onClick={() => {
                setChartMode('focused');
                setZoomLevel(1);
                setPanOffset({ raDeg: 0, decDeg: 0 });
              }}
              aria-label="화각 집중 모드"
              data-tip="화각 집중 모드 (사진 주변)"
              className={`text-xs p-2 rounded-lg font-semibold transition-all flex items-center space-x-1.5 ${
                chartMode === 'focused'
                  ? 'bg-slate-700 text-amber-300 shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Crosshair className="w-4 h-4" />
            </button>
            <button
              onClick={() => {
                setChartMode('all_sky');
                setZoomLevel(1);
                setPanOffset({ raDeg: 0, decDeg: 0 });
              }}
              aria-label="전천 모드"
              data-tip="전천 (All-Sky 360°)"
              className={`text-xs p-2 rounded-lg font-semibold transition-all flex items-center space-x-1.5 ${
                chartMode === 'all_sky'
                  ? 'bg-slate-700 text-amber-300 shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Globe className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={toggleArchive}
              aria-label="분석한 사진 모두 표시"
              aria-pressed={showArchive}
              data-tip={`분석한 사진 모두 전천성도에 표시 (보관된 사진 ${archiveEntries.length + 1}장)`}
              className={`text-xs px-2 py-2 rounded-lg font-semibold transition-all flex items-center space-x-1.5 ${
                showArchive ? 'bg-rose-950/90 text-rose-200 border border-rose-700/70 shadow-sm' : 'text-slate-400 hover:text-white border border-transparent'
              }`}
            >
              <Images className="w-4 h-4" />
              <span className="hidden sm:inline">사진 모두</span>
              <span className="font-mono text-[10px] opacity-80">{archiveEntries.length + 1}</span>
            </button>
          </div>

          {/* Direct Quick Visibility Toggles for Lines, Labels, DSOs, and Per-Constellation Selector */}
          <div className="bg-slate-950 rounded-xl p-1 flex flex-wrap items-center gap-1 border border-slate-800">
            {/* 1. Constellation Lines Toggle */}
            <button
              type="button"
              onClick={() => {
                const next = !(showConstellationLines && lineStyle !== 'off');
                setShowConstellationLines(next);
                if (next && lineStyle === 'off') setLineStyle('glow');
              }}
              aria-label="별자리 선"
              data-tip="별자리 선 켜기/끄기"
              className={`text-xs p-2 rounded-lg font-medium transition-all flex items-center space-x-1.5 ${
                showConstellationLines && lineStyle !== 'off'
                  ? 'bg-sky-950/90 text-sky-300 border border-sky-700/70 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <GitCommit className="w-4 h-4" />
            </button>

            {/* 2. Constellation Labels Toggle */}
            <button
              type="button"
              onClick={() => setShowConstellationNames((v) => !v)}
              aria-label="별자리 이름"
              data-tip="별자리 이름 켜기/끄기"
              className={`text-xs p-2 rounded-lg font-medium transition-all flex items-center space-x-1.5 ${
                showConstellationNames
                  ? 'bg-indigo-950/90 text-indigo-300 border border-indigo-700/70 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Tag className="w-4 h-4" />
            </button>

            {/* 3. Deep Sky Objects (DSO) Toggle */}
            <button
              type="button"
              onClick={() => setShowDeepSkyObjects((v) => !v)}
              aria-label="딥스카이 천체"
              data-tip="딥스카이(DSO) 켜기/끄기"
              className={`text-xs p-2 rounded-lg font-medium transition-all flex items-center space-x-1.5 ${
                showDeepSkyObjects
                  ? 'bg-emerald-950/90 text-emerald-300 border border-emerald-700/70 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Sparkles className="w-4 h-4" />
            </button>

            {/* 4. DSO Clean View Quick Toggle (Hides constellation lines/labels for unobstructed DSO view) */}
            <button
              type="button"
              onClick={() => {
                if (isDsoCleanModeActive) {
                  handleShowAllConstellations();
                } else {
                  handleHideAllConstellationsForDso();
                }
              }}
              aria-label="DSO 클린 뷰"
              data-tip="DSO 클린 뷰 (별자리 숨기고 딥스카이만)"
              className={`text-xs p-2 rounded-lg font-semibold transition-all flex items-center space-x-1.5 ${
                isDsoCleanModeActive
                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/60 shadow-sm'
                  : 'text-slate-400 hover:text-amber-300 border border-transparent'
              }`}
            >
              {isDsoCleanModeActive ? <EyeOff className="w-4 h-4 text-amber-400" /> : <Eye className="w-4 h-4" />}
            </button>

            {/* 5. Specific Constellation Filter Drawer Toggle */}
            <button
              type="button"
              onClick={() => setShowConstellationSelector((v) => !v)}
              aria-label="별자리 선택"
              data-tip="별자리 골라 보기"
              className={`text-xs px-2 py-2 rounded-lg font-semibold transition-all flex items-center space-x-1.5 ${
                showConstellationSelector || hiddenConstellationLines.size > 0 || hiddenConstellationLabels.size > 0
                  ? 'bg-purple-950/90 text-purple-200 border border-purple-600/70 shadow-sm'
                  : 'text-slate-300 hover:text-white bg-slate-900 border border-slate-800'
              }`}
            >
              <Filter className="w-4 h-4 text-purple-400" />
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-slate-950 text-purple-300 border border-purple-800/60">
                {visibleConstellationCount}/{CONSTELLATION_FIGURES.length}
              </span>
            </button>
          </div>

          {/* 투영법 선택 (NoxChart 와 같은 7가지) */}
          <div className="relative">
            <button
              onClick={() => {
                setShowProjectionMenu((v) => !v);
                setShowControlsMenu(false);
              }}
              className="text-xs px-2 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center space-x-1 transition-all shadow-sm"
              aria-label="투영법 선택"
              data-tip={`투영법: ${(CHART_PROJECTIONS.find((p) => p.id === projection) ?? CHART_PROJECTIONS[0]).label}`}
            >
              <Globe2 className="w-4 h-4 text-emerald-400" />
              <span className="text-[10px] font-mono text-emerald-300">{(CHART_PROJECTIONS.find((p) => p.id === projection) ?? CHART_PROJECTIONS[0]).code}</span>
              <ChevronDown className="w-3 h-3 text-slate-400" />
            </button>
            {showProjectionMenu && (
              <div className="absolute left-0 mt-2 w-80 bg-slate-950 border border-slate-700 rounded-2xl shadow-2xl p-2 z-40 space-y-1.5">
                {CHART_PROJECTIONS.map((pm) => {
                  const active = pm.id === projection;
                  return (
                    <button
                      key={pm.id}
                      onClick={() => {
                        setProjection(pm.id);
                        setShowProjectionMenu(false);
                      }}
                      className={`w-full text-left rounded-xl px-3 py-2 border transition-colors ${
                        active
                          ? 'bg-slate-100 text-slate-900 border-white'
                          : 'bg-slate-900/80 text-slate-200 border-slate-700 hover:bg-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 font-bold text-[13px]">
                          <span
                            className={`inline-block w-2.5 h-2.5 rounded-full border ${
                              active ? 'bg-slate-900 border-slate-900' : 'border-slate-500'
                            }`}
                          />
                          {pm.label}
                        </span>
                        <span className={`text-[10px] font-mono ${active ? 'text-slate-600' : 'text-slate-400'}`}>{pm.code}</span>
                      </div>
                      <div className={`text-[11px] mt-0.5 pl-[18px] ${active ? 'text-slate-600' : 'text-slate-400'}`}>
                        {pm.description}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Quick Visibility Settings Menu Button */}
          <div className="relative">
            <button
              onClick={() => {
                setShowControlsMenu(!showControlsMenu);
                setShowProjectionMenu(false);
              }}
              className="text-xs px-2 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center space-x-1 transition-all shadow-sm"
              aria-label="성도 세부 설정"
              data-tip="성도 세부 설정 (실사·별자리·표시)"
            >
              <Sliders className="w-4 h-4 text-sky-400" />
              <ChevronDown className="w-3 h-3 text-slate-400" />
            </button>

            {/* Dropdown Menu for Visual Clarity */}
            {showControlsMenu && (
              <div className="absolute left-0 mt-2 w-80 max-w-[calc(100vw-2rem)] max-h-[70vh] overflow-y-auto bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl p-4 z-40 space-y-3.5 text-xs">
                <div className="flex items-center justify-between pb-2 border-b border-slate-800">
                  <span className="font-bold text-white flex items-center space-x-1.5">
                    <Eye className="w-4 h-4 text-sky-400" />
                    <span>별자리 및 딥스카이 시인성 설정</span>
                  </span>
                  <button
                    onClick={() => setShowControlsMenu(false)}
                    className="text-slate-400 hover:text-white text-xs px-1.5 py-0.5 rounded"
                  >
                    닫기
                  </button>
                </div>

                {/* 0. 하이브리드 실사 배경 */}
                <div className="space-y-2 pb-2 border-b border-slate-800">
                  <label className="flex items-center justify-between text-slate-200 font-medium cursor-pointer">
                    <span>하이브리드 실사 배경 (HiPS)</span>
                    <input
                      type="checkbox"
                      checked={showHybridSky}
                      onChange={(e) => setShowHybridSky(e.target.checked)}
                      className="rounded bg-slate-800 border-slate-700 text-emerald-500 focus:ring-0"
                    />
                  </label>
                  {showHybridSky && (
                    <>
                      <div className="grid grid-cols-3 gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
                        {(Object.keys(HIPS_SURVEYS) as HipsSurveyId[]).map((id) => (
                          <button
                            key={id}
                            onClick={() => setHipsSurvey(id)}
                            className={`py-1 rounded-lg text-[10px] font-medium ${
                              hipsSurvey === id ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white hover:bg-slate-800'
                            }`}
                            title={HIPS_SURVEYS[id].label}
                          >
                            {id === 'dss2' ? 'DSS2 가시광' : id === '2mass' ? '2MASS' : 'AllWISE'}
                          </button>
                        ))}
                      </div>
                      <label className="flex items-center justify-between gap-2 text-slate-300">
                        <span className="whitespace-nowrap">실사 밝기</span>
                        <input
                          type="range"
                          min={0.2}
                          max={1}
                          step={0.05}
                          value={skyOpacity}
                          onChange={(e) => setSkyOpacity(Number(e.target.value))}
                          className="w-32 accent-emerald-500"
                        />
                      </label>
                    </>
                  )}
                  <label className="flex items-center justify-between text-slate-200 font-medium cursor-pointer">
                    <span>내 사진 겹치기 (풀린 위치에)</span>
                    <input
                      type="checkbox"
                      checked={showPhotoOverlay}
                      onChange={(e) => setShowPhotoOverlay(e.target.checked)}
                      className="rounded bg-slate-800 border-slate-700 text-rose-500 focus:ring-0"
                    />
                  </label>
                  {showPhotoOverlay && (
                    <label className="flex items-center justify-between gap-2 text-slate-300">
                      <span className="whitespace-nowrap">사진 투명도</span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={photoOpacity}
                        onChange={(e) => setPhotoOpacity(Number(e.target.value))}
                        className="w-32 accent-rose-500"
                      />
                    </label>
                  )}
                  {showPhotoOverlay && !showHybridSky && (
                    <p className="text-[10px] text-slate-500">사진 겹치기는 실사 배경을 켰을 때 함께 그려집니다.</p>
                  )}
                </div>

                {/* 주변 별자리 진하기 */}
                <div className="space-y-2 pb-2 border-b border-slate-800">
                  <div className="text-slate-200 font-medium">주변 별자리 (사진의 별자리 제외)</div>
                  <label className="flex items-center justify-between gap-2 text-slate-300">
                    <span className="whitespace-nowrap">선 진하기</span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={neighborLineOpacity}
                      onChange={(e) => setNeighborLineOpacity(Number(e.target.value))}
                      className="w-32 accent-sky-500"
                    />
                    <span className="w-8 text-right font-mono text-[10px] text-slate-400">{Math.round(neighborLineOpacity * 100)}%</span>
                  </label>
                  <label className="flex items-center justify-between gap-2 text-slate-300">
                    <span className="whitespace-nowrap">이름 진하기</span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={neighborLabelOpacity}
                      onChange={(e) => setNeighborLabelOpacity(Number(e.target.value))}
                      className="w-32 accent-sky-500"
                    />
                    <span className="w-8 text-right font-mono text-[10px] text-slate-400">{Math.round(neighborLabelOpacity * 100)}%</span>
                  </label>
                  <div className="flex items-center justify-between gap-2 text-slate-300">
                    <span className="whitespace-nowrap">이름 크기</span>
                    <div className="grid grid-cols-3 gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800 w-40">
                      {(['small', 'normal', 'large'] as const).map((sz) => (
                        <button
                          key={sz}
                          onClick={() => setNeighborLabelSize(sz)}
                          className={`py-0.5 rounded-lg text-[10px] font-medium ${
                            neighborLabelSize === sz ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white hover:bg-slate-800'
                          }`}
                        >
                          {sz === 'small' ? '작게' : sz === 'normal' ? '보통' : '크게'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* 1. Constellation Line Brightness/Style */}
                <div className="space-y-1.5">
                  <label className="text-slate-300 font-medium block">별자리 선 스타일 & 밝기</label>
                  <div className="grid grid-cols-2 gap-1.5 bg-slate-950 p-1.5 rounded-xl border border-slate-800">
                    {[
                      { id: 'glow', label: '✨ 네온 발광 (추천)' },
                      { id: 'sharp', label: '⚪ 고선명 화이트' },
                      { id: 'amber', label: '🌟 황금빛 클래식' },
                      { id: 'subtle', label: '🔹 은은한 보라 (DSO 강조)' },
                      { id: 'off', label: '❌ 별자리 선 숨김' },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        onClick={() => {
                          setLineStyle(opt.id as LineBrightness);
                          setShowConstellationLines(opt.id !== 'off');
                        }}
                        className={`px-2 py-1.5 rounded-lg text-left text-[11px] font-medium transition-all ${
                          (showConstellationLines ? lineStyle : 'off') === opt.id
                            ? 'bg-sky-600 text-white shadow'
                            : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 2. Line Thickness */}
                <div className="space-y-1.5">
                  <label className="text-slate-300 font-medium block">별자리 선 굵기</label>
                  <div className="flex rounded-xl bg-slate-950 p-1 border border-slate-800">
                    {[
                      { id: 'thin', label: '보통 (1.2px)' },
                      { id: 'normal', label: '선명 (1.8px)' },
                      { id: 'thick', label: '굵게 (2.6px)' },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        onClick={() => setLineWidth(opt.id as 'thin' | 'normal' | 'thick')}
                        className={`flex-1 py-1 rounded-lg text-center text-[11px] font-medium transition-all ${
                          lineWidth === opt.id
                            ? 'bg-indigo-600 text-white shadow'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 3. Constellation Scope Filter */}
                <div className="space-y-1.5">
                  <label className="text-slate-300 font-medium block">별자리 표시 범위</label>
                  <div className="grid grid-cols-2 gap-1.5 bg-slate-950 p-1 rounded-xl border border-slate-800">
                    <button
                      type="button"
                      onClick={() => setConstellationFilter('all')}
                      className={`py-1.5 rounded-lg text-center text-[11px] font-medium transition-all ${
                        constellationFilter === 'all'
                          ? 'bg-sky-600 text-white shadow'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      전천 별자리 (선택 반영)
                    </button>
                    <button
                      type="button"
                      onClick={() => setConstellationFilter('matched_only')}
                      className={`py-1.5 rounded-lg text-center text-[11px] font-medium transition-all ${
                        constellationFilter === 'matched_only'
                          ? 'bg-sky-600 text-white shadow'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      사진 매칭 별자리만
                    </button>
                  </div>
                </div>

                {/* 4. Layer Visibility Checkboxes */}
                <div className="space-y-2 pt-1 border-t border-slate-800">
                  <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                    <span>별자리 선 (Asterism Lines) 표시</span>
                    <input
                      type="checkbox"
                      checked={showConstellationLines && lineStyle !== 'off'}
                      onChange={(e) => {
                        setShowConstellationLines(e.target.checked);
                        if (e.target.checked && lineStyle === 'off') setLineStyle('glow');
                      }}
                      className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                    />
                  </label>

                  <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                    <span>별자리 이름 라벨 (한글/IAU) 표시</span>
                    <input
                      type="checkbox"
                      checked={showConstellationNames}
                      onChange={(e) => setShowConstellationNames(e.target.checked)}
                      className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                    />
                  </label>

                  <label className="flex items-center justify-between text-emerald-300 font-medium cursor-pointer">
                    <span>딥스카이 천체 (M/NGC/IC) 마커 표시</span>
                    <input
                      type="checkbox"
                      checked={showDeepSkyObjects}
                      onChange={(e) => setShowDeepSkyObjects(e.target.checked)}
                      className="rounded bg-slate-800 border-slate-700 text-emerald-500 focus:ring-0"
                    />
                  </label>

                  {showDeepSkyObjects && (
                    <label className="flex items-center justify-between text-slate-300 pl-3 cursor-pointer">
                      <span>↳ 딥스카이 천체 이름 라벨 표시</span>
                      <input
                        type="checkbox"
                        checked={showDsoLabels}
                        onChange={(e) => setShowDsoLabels(e.target.checked)}
                        className="rounded bg-slate-800 border-slate-700 text-emerald-500 focus:ring-0"
                      />
                    </label>
                  )}

                  <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                    <span>배경 별 및 주요 밝은 별 표시</span>
                    <input
                      type="checkbox"
                      checked={showStars}
                      onChange={(e) => setShowStars(e.target.checked)}
                      className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                    />
                  </label>

                  {showStars && (
                    <label className="flex items-center justify-between text-slate-300 pl-3 cursor-pointer">
                      <span>↳ 주요 별 이름 라벨 표시</span>
                      <input
                        type="checkbox"
                        checked={showStarNames}
                        onChange={(e) => setShowStarNames(e.target.checked)}
                        className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                      />
                    </label>
                  )}

                  <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                    <span>적경/적위 천구 좌표 격자선</span>
                    <input
                      type="checkbox"
                      checked={showGrid}
                      onChange={(e) => setShowGrid(e.target.checked)}
                      className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                    />
                  </label>

                  <label className="flex items-center justify-between text-slate-300 cursor-pointer">
                    <span>은하수(Milky Way) 띠 표시</span>
                    <input
                      type="checkbox"
                      checked={showMilkyWay}
                      onChange={(e) => setShowMilkyWay(e.target.checked)}
                      className="rounded bg-slate-800 border-slate-700 text-sky-500 focus:ring-0"
                    />
                  </label>
                </div>

                {/* 5. Background Theme */}
                <div className="space-y-1.5 pt-1 border-t border-slate-800">
                  <label className="text-slate-300 font-medium block">성도 배경 테마</label>
                  <div className="grid grid-cols-3 gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
                    {[
                      { id: 'deep_navy', label: '🌌 심우주' },
                      { id: 'true_black', label: '🌑 트루블랙' },
                      { id: 'blueprint', label: '🗺️ 청사진' },
                    ].map((th) => (
                      <button
                        key={th.id}
                        onClick={() => setTheme(th.id as ChartTheme)}
                        className={`py-1 text-center rounded-lg text-[11px] font-medium transition-all ${
                          theme === th.id ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        {th.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Zoom Buttons */}
          <div className="flex items-center space-x-1 bg-slate-950 rounded-xl p-1 border border-slate-800">
            <button
              onClick={() => setZoomLevel((z) => Math.min(MAX_ZOOM, parseFloat((z * 1.5).toFixed(2))))}
              aria-label="성도 확대" data-tip="확대 (+)"
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] font-mono text-slate-400 px-1 min-w-[34px] text-center">
              {zoomLevel >= 10 ? Math.round(zoomLevel) : zoomLevel}x
            </span>
            <button
              onClick={() => setZoomLevel((z) => Math.max(0.6, parseFloat((z / 1.5).toFixed(2))))}
              aria-label="성도 축소" data-tip="축소 (−)"
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={chartMode === 'focused' ? handleResetToFOV : handleResetAllSky}
              aria-label="위치 및 배율 초기화" data-tip="처음 위치·배율로"
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors ml-0.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Center to FOV Button */}
          <button
            onClick={handleResetToFOV}
            className="p-2 rounded-xl bg-sky-950/80 hover:bg-sky-900 text-sky-300 border border-sky-800/80 transition-all shadow-sm"
            aria-label="사진 위치로"
            data-tip="사진 위치로 이동"
          >
            <LocateFixed className="w-4 h-4 text-sky-400" />
          </button>
          <button
            onClick={handleZoomToPhoto}
            className="p-2 rounded-xl bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-800/80 transition-all shadow-sm"
            aria-label="사진 화각 확대"
            data-tip="사진 화각에 맞춰 확대"
          >
            <ScanSearch className="w-4 h-4 text-emerald-400" />
          </button>

          {/* Fullscreen Expansion */}
          <button
            onClick={toggleFullscreen}
            className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 transition-colors"
            aria-label={isFullscreen ? '전체화면 종료' : '전체화면'}
            data-tip={isFullscreen ? '전체화면 종료' : '성도 전체화면'}
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>

          {/* External Survey / Aladin Modal Button */}
          <button
            type="button"
            onClick={() => setIsAladinOpen(true)}
            aria-label="Aladin 서베이 열기"
            data-tip="Aladin 서베이 열기 (CDS)"
            className="p-2 rounded-xl bg-indigo-950/80 hover:bg-indigo-900 text-indigo-300 hover:text-white border border-indigo-800 transition-colors cursor-pointer shadow-sm"
          >
            <Compass className="w-4 h-4 text-indigo-400" />
          </button>
        </div>
      </div>

      {/* Collapsible Per-Constellation Visibility Selector Drawer */}
      {showConstellationSelector && (
        <div className="mb-3 p-3.5 rounded-2xl bg-slate-950/90 border border-slate-800 space-y-3 animate-in fade-in duration-200">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
            <div className="flex items-center space-x-2">
              <Filter className="w-4 h-4 text-purple-400" />
              <span className="text-xs font-bold text-white">
                개별 별자리 선 · 라벨 표시/숨김 제어 (딥스카이 천체 시야 확보)
              </span>
              <span className="text-[11px] text-slate-400 hidden sm:inline">
                — 특정 별자리의 선이나 라벨이 성운·은하·성단을 가릴 때 개별적으로 켜고 끌 수 있습니다.
              </span>
            </div>

            {/* Preset Action Buttons */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleShowAllConstellations}
                className="text-[11px] px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors"
              >
                전체 표시
              </button>
              <button
                type="button"
                onClick={handleShowOnlyMatchedConstellations}
                className="text-[11px] px-2.5 py-1 rounded-lg bg-sky-950/80 hover:bg-sky-900 text-sky-300 border border-sky-800/70 transition-colors"
              >
                매칭 별자리만 표시
              </button>
              <button
                type="button"
                onClick={handleHideMatchedConstellationsForFovDso}
                className="text-[11px] px-2.5 py-1 rounded-lg bg-amber-950/80 hover:bg-amber-900 text-amber-300 border border-amber-800/70 transition-colors"
                title="사진 화각 내부의 딥스카이 천체를 가리는 매칭 별자리 선/라벨만 숨김"
              >
                화각 내 별자리만 숨김 (DSO 강조)
              </button>
              <button
                type="button"
                onClick={handleHideAllConstellationsForDso}
                className="text-[11px] px-2.5 py-1 rounded-lg bg-emerald-950/80 hover:bg-emerald-900 text-emerald-300 border border-emerald-800/70 transition-colors"
              >
                전체 별자리 숨김 (DSO 전용)
              </button>
            </div>
          </div>

          {/* Search & Matched Constellation Quick Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex-1 min-w-[220px] max-w-xs">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={constellationSearchQuery}
                onChange={(e) => setConstellationSearchQuery(e.target.value)}
                placeholder="별자리명(오리온, Ori) 또는 DSO(M42, M31) 검색..."
                className="w-full bg-slate-900 border border-slate-800 focus:border-purple-500 rounded-xl pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center space-x-3 text-[11px] text-slate-400">
              <span>
                현재 표시 중: <strong className="text-sky-300">{visibleConstellationCount}</strong> / {CONSTELLATION_FIGURES.length}개 별자리
              </span>
              {(hiddenConstellationLines.size > 0 || hiddenConstellationLabels.size > 0) && (
                <button
                  type="button"
                  onClick={() => {
                    setHiddenConstellationLines(new Set());
                    setHiddenConstellationLabels(new Set());
                  }}
                  className="text-purple-300 hover:text-purple-200 underline"
                >
                  개별 숨김 초기화
                </button>
              )}
            </div>
          </div>

          {/* Constellation Toggle Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2 max-h-48 overflow-y-auto pr-1">
            {selectorConstellationList.map((item) => {
              const lineOn = isConstellationLineVisible(item.code);
              const labelOn = isConstellationLabelVisible(item.code);
              const anyOn = lineOn || labelOn;

              return (
                <div
                  key={`selector-${item.code}`}
                  onClick={() => toggleSingleConstellation(item.code)}
                  className={`p-2 rounded-xl border text-xs cursor-pointer transition-all flex flex-col justify-between ${
                    anyOn
                      ? item.isPrimary
                        ? 'bg-sky-950/60 border-sky-500/70 text-white shadow-sm'
                        : item.isMatched
                        ? 'bg-indigo-950/50 border-indigo-500/60 text-slate-100'
                        : 'bg-slate-900/90 border-slate-800 text-slate-200 hover:border-slate-700'
                      : 'bg-slate-950/50 border-slate-800/50 text-slate-500 opacity-65 hover:opacity-100'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <div className="flex items-center space-x-1.5 truncate">
                      {anyOn ? (
                        <Eye className={`w-3.5 h-3.5 shrink-0 ${item.isPrimary ? 'text-sky-400' : 'text-emerald-400'}`} />
                      ) : (
                        <EyeOff className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                      )}
                      <span className="font-bold truncate">{item.nameKo}</span>
                    </div>
                    <span className="text-[10px] font-mono px-1 rounded bg-slate-950 text-slate-400 border border-slate-800 shrink-0">
                      {item.code}
                    </span>
                  </div>

                  {/* DSOs in this constellation + individual Line / Label mini-toggles */}
                  <div className="mt-2 flex items-center justify-between gap-1 pt-1.5 border-t border-slate-800/60">
                    <span
                      className="text-[10px] text-emerald-400/90 truncate max-w-[90px]"
                      title={item.dsoNames ? `주요 DSO: ${item.dsoNames}` : '주요 DSO 없음'}
                    >
                      {item.dsoCount > 0 ? `✦ ${item.dsoNames}` : '일반 성야'}
                    </span>
                    <div className="flex items-center space-x-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => toggleSingleConstellationLine(item.code, e)}
                        title={`${item.nameKo} 별자리 선 ${lineOn ? '숨기기' : '표시'}`}
                        className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors ${
                          lineOn
                            ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                            : 'bg-slate-950 text-slate-500 border border-slate-800'
                        }`}
                      >
                        선
                      </button>
                      <button
                        type="button"
                        onClick={(e) => toggleSingleConstellationLabel(item.code, e)}
                        title={`${item.nameKo} 별자리 라벨 ${labelOn ? '숨기기' : '표시'}`}
                        className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors ${
                          labelOn
                            ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'
                            : 'bg-slate-950 text-slate-500 border border-slate-800'
                        }`}
                      >
                        라벨
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Interactive Status Banner with Matched Constellation Quick Visibility Pills */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-1 mb-1.5 text-xs text-slate-400">
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center space-x-1.5 text-sky-400 font-semibold">
            <span className="w-2 h-2 rounded-full bg-sky-400 animate-ping" />
            <span>화각 별자리 빠른 토글:</span>
          </span>
          {data.matchedConstellations.map((mc) => {
            const visible = isConstellationLineVisible(mc.code) || isConstellationLabelVisible(mc.code);
            return (
              <button
                key={`quick-pill-${mc.code}`}
                type="button"
                onClick={() => toggleSingleConstellation(mc.code)}
                title={`클릭하여 ${mc.nameKo}(${mc.code}) 별자리 선과 라벨을 ${visible ? '숨기기 (DSO 시야 확보)' : '다시 표시'}`}
                className={`inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded-lg border text-xs font-semibold transition-all ${
                  visible
                    ? mc.isPrimary
                      ? 'bg-sky-950/80 text-white border-sky-500/60 hover:bg-sky-900'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                    : 'bg-slate-950 text-slate-500 border-slate-800 line-through hover:text-slate-300'
                }`}
              >
                {visible ? (
                  <Eye className="w-3 h-3 text-sky-400" />
                ) : (
                  <EyeOff className="w-3 h-3 text-slate-500" />
                )}
                <span>
                  {mc.nameKo} ({mc.code})
                </span>
              </button>
            );
          })}
          <span className="text-slate-400 hidden lg:inline ml-1">
            화각: {cal?.radius ? `${(cal.radius * 2).toFixed(2)}°` : 'N/A'} (RA: {degToRA_HMS(centerRa)}, Dec: {degToDec_DMS(centerDec)})
          </span>
        </div>

        <div className="flex items-center space-x-3 text-[11px] text-slate-400">
          <div className="flex items-center space-x-2.5">
            <span className="inline-flex items-center space-x-1">
              <span className="w-2.5 h-2.5 rounded-full bg-sky-400 inline-block" />
              <span className="text-sky-300">별자리 선</span>
            </span>
            <span className="inline-flex items-center space-x-1">
              <span className="w-2 h-2 rounded-full bg-amber-400 inline-block" />
              <span className="text-amber-300">주요 별</span>
            </span>
            <span className="inline-flex items-center space-x-1">
              <span className="w-2 h-2 rotate-45 bg-emerald-400 inline-block" />
              <span className="text-emerald-300">딥스카이(DSO)</span>
            </span>
            <span className="inline-flex items-center space-x-1">
              <span className="w-2 h-2 rounded-full bg-rose-500 inline-block" />
              <span className="text-rose-300">사진 화각</span>
            </span>
          </div>
        </div>
      </div>

      {/* Star Chart Canvas + SVG Stack */}
      <div
        ref={chartAreaRef}
        className={`relative rounded-2xl border border-slate-800/90 overflow-hidden shadow-2xl flex-1 min-h-0 flex flex-col ${
          theme === 'true_black'
            ? 'bg-[radial-gradient(circle_at_50%_50%,#050505_0%,#000000_100%)]'
            : theme === 'blueprint'
            ? 'bg-[radial-gradient(circle_at_50%_50%,#082f49_0%,#0c1d37_60%,#030712_100%)]'
            : 'bg-[radial-gradient(circle_at_50%_50%,#0b1329_0%,#060a17_60%,#02040a_100%)]'
        }`}
      >
        {/* 1. 하이브리드 실사 배경 (HiPS) 캔버스 */}
        <canvas
          ref={skyCanvasRef}
          className="absolute inset-0 w-full h-full pointer-events-none transition-[filter,opacity] duration-300"
          style={showArchive ? { filter: `brightness(${archiveChartBrightness}) saturate(${0.5 + archiveChartBrightness * 0.5})` } : undefined}
        />
        {/* 2. 전천 카탈로그 배경 별 캔버스 (HYG + Tycho-2 + 심우주 인덱스) */}
        <canvas
          ref={starsCanvasRef}
          className="absolute inset-0 w-full h-full pointer-events-none transition-opacity duration-300"
          style={showArchive ? { opacity: archiveChartBrightness } : undefined}
        />
        {/* 3a. 분석한 사진 모두 (보관된 작업기록) */}
        <canvas
          ref={archiveCanvasRef}
          className="absolute inset-0 w-full h-full pointer-events-none"
        />
        {/* 3. 내 사진 오버레이 캔버스 */}
        <canvas
          ref={photoCanvasRef}
          className="absolute inset-0 w-full h-full pointer-events-none"
        />
        {/* 4. 인터랙티브 성도 SVG (좌표 격자·별자리 선·DSO·밝은 별 라벨·화각 박스) */}
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className={`relative w-full h-full select-none block cursor-grab active:cursor-grabbing ${showArchive ? 'chart-archive-dim' : ''}`}
          onMouseMove={handleMouseMove}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onMouseLeave={() => {
            setHoveredCoords(null);
            setHoveredConstellation(null);
            setHoveredStar(null);
            setHoveredDso(null);
          }}
        >
          {showArchive && (
            <style>{`.chart-archive-dim > :not(defs):not(style):not(.archived-photo-outlines):not(.photo-fov-marker){opacity:${archiveChartBrightness.toFixed(2)}}`}</style>
          )}
          <defs>
            {/* 사진 영역을 비우는 마스크 (흰색 = 보임, 검정 = 가림) */}
            {photoVisible && (
              <mask id="photo-clear-mask" maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={height}>
                <rect x={0} y={0} width={width} height={height} fill="white" />
                <polygon points={fovPolygonPoints} fill="black" stroke="black" strokeWidth={3} />
              </mask>
            )}
            {photoVisible && (
              <mask id="photo-outline-mask" maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={height}>
                <rect x={0} y={0} width={width} height={height} fill="white" />
                <polygon points={fovPolygonPoints} fill="black" />
              </mask>
            )}
            {/* Background Theme Gradients */}
            <radialGradient id="sky-gradient-navy" cx="50%" cy="50%" r="60%">
              <stop offset="0%" stopColor="#0b1329" />
              <stop offset="60%" stopColor="#060a17" />
              <stop offset="100%" stopColor="#02040a" />
            </radialGradient>
            <radialGradient id="sky-gradient-black" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#050505" />
              <stop offset="100%" stopColor="#000000" />
            </radialGradient>
            <radialGradient id="sky-gradient-blueprint" cx="50%" cy="50%" r="60%">
              <stop offset="0%" stopColor="#082f49" />
              <stop offset="60%" stopColor="#0c1d37" />
              <stop offset="100%" stopColor="#030712" />
            </radialGradient>

            {/* Glowing filter for high-visibility constellation lines */}
            <filter id="line-glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur in="SourceGraphic" stdDeviation="2.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>

            {/* Intense glow for primary matched constellation and FOV */}
            <filter id="fov-glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur in="SourceGraphic" stdDeviation="4" result="blur1" />
              <feGaussianBlur in="SourceGraphic" stdDeviation="1.5" result="blur2" />
              <feMerge>
                <feMergeNode in="blur1" />
                <feMergeNode in="blur2" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>

            {/* Star radiant sparkle filter */}
            <filter id="star-sparkle" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur in="SourceGraphic" stdDeviation="2" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>

            {/* Milky Way Nebula Gradient */}
            <linearGradient id="milkyway-grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#6366f1" stopOpacity="0.25" />
              <stop offset="30%" stopColor="#a855f7" stopOpacity="0.35" />
              <stop offset="65%" stopColor="#38bdf8" stopOpacity="0.30" />
              <stop offset="100%" stopColor="#6366f1" stopOpacity="0.25" />
            </linearGradient>
          </defs>

          {/* 이 아래 성도 표시는 사진 영역에서 가려짐 */}
          <g mask={photoMaskOn ? 'url(#photo-clear-mask)' : undefined}>
          {/* Milky Way Band (실사 배경을 켜면 실제 은하수가 보이므로 그리지 않음) */}
          {showMilkyWay && !(showHybridSky && skyStatus.hasSky) && (
            <g className="milky-way-band" pointerEvents="none">
              <path
                d={milkyWayPath}
                fill="none"
                stroke="url(#milkyway-grad)"
                strokeWidth={chartMode === 'all_sky' ? 44 * zoomLevel : 80 * zoomLevel}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity="0.3"
                filter="url(#line-glow)"
              />
              <path
                d={milkyWayPath}
                fill="none"
                stroke="#c084fc"
                strokeWidth={chartMode === 'all_sky' ? 14 * zoomLevel : 30 * zoomLevel}
                strokeDasharray="4 6"
                opacity="0.2"
              />
            </g>
          )}

          {/* Celestial Coordinate Grid (RA & Dec) — 선택한 투영으로 휘어진 좌표선 */}
          {showGrid && (
            <g className="celestial-grid" fill="none">
              {gridSteps.dec.map((gl) => {
                const isEquator = Math.abs(gl.value) < 1e-9;
                // 라벨: 화면 안에서 가장 왼쪽 점
                let lab: { x: number; y: number } | null = null;
                for (const seg of gl.segs)
                  for (const q of seg)
                    if (q.x >= 4 && q.x <= width - 4 && q.y >= 14 && q.y <= height - 4 && (!lab || q.x < lab.x)) lab = q;
                return (
                  <g key={`dec-${gl.value}`}>
                    {gl.segs.map((seg, i) => (
                      <polyline
                        key={i}
                        points={seg.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' ')}
                        stroke={isEquator ? '#06b6d4' : '#64748b'}
                        strokeWidth={isEquator ? 1.5 : 0.8}
                        strokeDasharray={isEquator ? undefined : '3 3'}
                        opacity={isEquator ? 0.9 : 0.65}
                      />
                    ))}
                    {lab && (
                      <text
                        x={lab.x + 6}
                        y={lab.y - 4}
                        fill={isEquator ? '#22d3ee' : '#94a3b8'}
                        fontSize={isEquator ? '13' : '12'}
                        fontWeight={isEquator ? 'bold' : 'normal'}
                        fontFamily="monospace"
                        filter="drop-shadow(0 1px 2px rgba(0,0,0,0.8))"
                      >
                        {isEquator ? '적도 0°' : formatDecLabel(gl.value, gridSteps.decStep)}
                      </text>
                    )}
                  </g>
                );
              })}
              {gridSteps.ra.map((gl) => {
                // 라벨: 화면 안에서 가장 아래쪽 점
                let lab: { x: number; y: number } | null = null;
                for (const seg of gl.segs)
                  for (const q of seg)
                    if (q.x >= 4 && q.x <= width - 40 && q.y >= 14 && q.y <= height - 6 && (!lab || q.y > lab.y)) lab = q;
                return (
                  <g key={`ra-${gl.value}`}>
                    {gl.segs.map((seg, i) => (
                      <polyline
                        key={i}
                        points={seg.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' ')}
                        stroke="#64748b"
                        strokeWidth={0.8}
                        strokeDasharray="3 3"
                        opacity={0.65}
                      />
                    ))}
                    {lab && (
                      <text
                        x={lab.x + 4}
                        y={Math.min(height - 8, lab.y - 4)}
                        fill="#94a3b8"
                        fontSize="12"
                        fontFamily="monospace"
                        filter="drop-shadow(0 1px 2px rgba(0,0,0,0.8))"
                      >
                        {gridSteps.raStep >= 15 ? `${Math.round(gl.value / 15) % 24}h` : formatRaLabel(gl.value, gridSteps.raStep)}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {/* Constellation Stick-Figure Lines (별자리 선들) */}
          {showConstellationLines && lineStyle !== 'off' && (
            <g className="constellation-asterism-lines">
              {activeConstellations.map((figure) => {
                const isPrimary = primaryConstellation?.code === figure.code;
                const isMatched = data.matchedConstellations.some((m) => m.code === figure.code);
                const isHovered = hoveredConstellation?.code === figure.code || selectedConstCode === figure.code;

                return (
                  <g
                    key={`lines-${figure.code}`}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredConstellation(figure)}
                    onMouseLeave={() => setHoveredConstellation(null)}
                    onClick={() => {
                      setSelectedConstCode(figure.code);
                      onSelectConstellation?.(figure.code);
                    }}
                  >
                    {figure.lines.map((lineCoords, idx) =>
                      renderConstellationLine(
                        lineCoords,
                        `${figure.code}-line-${idx}`,
                        isPrimary,
                        isMatched,
                        isHovered
                      )
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {/* Deep Sky Objects (DSO: Nebulae, Galaxies, Star Clusters) Layer */}
          {showDeepSkyObjects && (
            <g className="deep-sky-objects-layer">
              {DEEP_SKY_OBJECTS.map((dso) => {
                const dq = proj(dso.raDeg, dso.decDeg);
                if (!dq) return null;
                const dx = dq.x;
                const dy = dq.y;

                if (dx < -30 || dx > width + 30 || dy < -30 || dy > height + 30) return null;

                const distFromPhotoCenter = angularSeparationDeg(centerRa, centerDec, dso.raDeg, dso.decDeg);
                const isInsidePhotoFov = distFromPhotoCenter <= Math.max(1.8, fieldRadiusDeg * 1.35);
                const isHovered = hoveredDso?.id === dso.id;
                const parentConstHidden =
                  !isConstellationLineVisible(dso.constellation) && !isConstellationLabelVisible(dso.constellation);

                // Distinct color palette per DSO category
                const colorMap: Record<DeepSkyCatalogObject['type'], string> = {
                  nebula: '#34d399', // Emerald green
                  galaxy: '#fb7185', // Rose pink
                  cluster: '#fde047', // Warm yellow
                  planetary_nebula: '#2dd4bf', // Teal cyan
                  supernova_remnant: '#c084fc', // Violet
                };
                const dsoColor = isHovered ? '#ffffff' : colorMap[dso.type] || '#34d399';
                const markerSize = isInsidePhotoFov || isHovered ? 7.5 : parentConstHidden ? 6.5 : 5.2;

                return (
                  <g
                    key={`dso-${dso.id}`}
                    className="cursor-pointer group"
                    onMouseEnter={() => setHoveredDso(dso)}
                    onMouseLeave={() => setHoveredDso(null)}
                    onClick={(e) => {
                      e.stopPropagation();
                      setHoveredDso(dso);
                    }}
                  >
                    {/* Outer glowing halo if inside current photo FOV or if parent constellation is hidden for DSO clarity */}
                    {(isInsidePhotoFov || isHovered || parentConstHidden) && (
                      <circle
                        cx={dx}
                        cy={dy}
                        r={isInsidePhotoFov ? markerSize * 2.4 : markerSize * 1.9}
                        fill={`${dsoColor}22`}
                        stroke={dsoColor}
                        strokeWidth={isInsidePhotoFov ? '1.2' : '0.8'}
                        strokeDasharray="2 2"
                        filter="url(#line-glow)"
                      />
                    )}

                    {/* Astronomical Symbol by DSO Type */}
                    {dso.type === 'galaxy' ? (
                      <ellipse
                        cx={dx}
                        cy={dy}
                        rx={markerSize * 1.35}
                        ry={markerSize * 0.7}
                        transform={`rotate(-28 ${dx} ${dy})`}
                        fill={`${dsoColor}33`}
                        stroke={dsoColor}
                        strokeWidth={isHovered || isInsidePhotoFov ? '1.8' : '1.3'}
                      />
                    ) : dso.type === 'cluster' ? (
                      <circle
                        cx={dx}
                        cy={dy}
                        r={markerSize}
                        fill={`${dsoColor}25`}
                        stroke={dsoColor}
                        strokeWidth="1.6"
                        strokeDasharray="2 1.5"
                      />
                    ) : dso.type === 'planetary_nebula' ? (
                      <g>
                        <circle
                          cx={dx}
                          cy={dy}
                          r={markerSize * 0.9}
                          fill="none"
                          stroke={dsoColor}
                          strokeWidth="1.5"
                        />
                        <circle cx={dx} cy={dy} r="1.8" fill={dsoColor} />
                      </g>
                    ) : (
                      /* Nebula / Supernova Remnant diamond box */
                      <rect
                        x={dx - markerSize * 0.85}
                        y={dy - markerSize * 0.85}
                        width={markerSize * 1.7}
                        height={markerSize * 1.7}
                        rx="2"
                        transform={`rotate(45 ${dx} ${dy})`}
                        fill={`${dsoColor}30`}
                        stroke={dsoColor}
                        strokeWidth={isHovered || isInsidePhotoFov ? '1.8' : '1.3'}
                      />
                    )}

                    {/* DSO Catalog & Name Label */}
                    {(showDsoLabels || isInsidePhotoFov || isHovered || parentConstHidden) && (
                      <text
                        x={dx + markerSize + 5}
                        y={dy + 3}
                        fill={isInsidePhotoFov || isHovered ? '#ecfdf5' : '#6ee7b7'}
                        fontSize={isInsidePhotoFov || isHovered ? '11' : parentConstHidden ? '10.5' : '9.5'}
                        fontWeight={isInsidePhotoFov || isHovered || parentConstHidden ? 'bold' : '600'}
                        paintOrder="stroke"
                        stroke="#020617"
                        strokeWidth="3"
                        strokeLinejoin="round"
                      >
                        {dso.catalogId} {chartMode === 'focused' || isInsidePhotoFov || isHovered ? `· ${dso.nameKo}` : ''}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {/* Bright Naked-Eye Stars (주요 밝은 별들) */}
          {showStars && (
            <g className="bright-stars-layer">
              {BRIGHT_STARS.map((star) => {
                const sq = proj(star.raDeg, star.decDeg);
                if (!sq) return null;
                const sx = sq.x;
                const sy = sq.y;

                // Skip if out of viewport
                if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) return null;

                // Magnitude based radius (Mag 0: 5px, Mag 1: 4.2px, Mag 2: 3.5px, Mag 3+: 2.8px)
                const baseRadius = Math.max(2.4, 5.2 - star.mag * 0.9);
                const isHovered = hoveredStar?.id === star.id;

                return (
                  <g
                    key={star.id}
                    className="cursor-pointer group"
                    onMouseEnter={() => setHoveredStar(star)}
                    onMouseLeave={() => setHoveredStar(null)}
                  >
                    {/* Outer stellar glow halo */}
                    <circle
                      cx={sx}
                      cy={sy}
                      r={baseRadius * 2.4}
                      fill={star.color || '#bae6fd'}
                      opacity={isHovered ? 0.6 : 0.25}
                      filter="url(#star-sparkle)"
                    />

                    {/* Star core dot */}
                    <circle
                      cx={sx}
                      cy={sy}
                      r={baseRadius}
                      fill={star.color || '#ffffff'}
                      stroke="#ffffff"
                      strokeWidth={isHovered ? '2' : '0.5'}
                    />

                    {/* Star Name Label */}
                    {showStarNames && (
                      <text
                        x={sx + baseRadius + 4}
                        y={sy + 3}
                        fill={isHovered ? '#fde047' : '#e2e8f0'}
                        fontSize="10"
                        fontWeight={star.mag < 1.5 ? 'bold' : 'normal'}
                        paintOrder="stroke"
                        stroke="#090d16"
                        strokeWidth="2.5"
                        strokeLinejoin="round"
                        className="transition-colors"
                      >
                        {star.nameKo}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          )}

          {/* Constellation Centers & Prominent Name Labels */}
          {showConstellationNames && (
            <g className="constellation-labels-layer">
              {Object.entries(IAU_CONSTELLATIONS).map(([code, info]) => {
                if (!isConstellationLabelVisible(code)) return null;

                const cq = proj(info.raHours * 15, info.decDeg);
                if (!cq) return null;
                const cx = cq.x;
                const cy = cq.y;

                if (cx < -40 || cx > width + 40 || cy < -40 || cy > height + 40) return null;

                const isMatched = data.matchedConstellations.some((m) => m.code === code);
                const isPrimary = primaryConstellation?.code === code;
                const isHovered = hoveredConstellation?.code === code || selectedConstCode === code;

                return (
                  <g
                    key={`label-${code}`}
                    opacity={isPrimary || isHovered ? 1 : neighborLabelOpacity}
                    className="cursor-pointer group"
                    onClick={() => {
                      setSelectedConstCode(code);
                      onSelectConstellation?.(code);
                    }}
                    onMouseEnter={() => {
                      const fig = CONSTELLATION_FIGURES.find((f) => f.code === code);
                      if (fig) setHoveredConstellation(fig);
                    }}
                    onMouseLeave={() => setHoveredConstellation(null)}
                  >
                    {/* Constellation Center Marker */}
                    <circle
                      cx={cx}
                      cy={cy}
                      r={isPrimary ? 5 : isHovered ? 4.5 : isMatched ? 4 : 2.5}
                      fill={isPrimary ? '#38bdf8' : isHovered ? '#facc15' : isMatched ? '#c084fc' : '#94a3b8'}
                      stroke="#ffffff"
                      strokeWidth={isPrimary || isMatched ? '1.2' : '0.5'}
                    />

                    {/* High-Contrast Bold Text Label */}
                    <text
                      x={cx + 7}
                      y={cy + 4}
                      fill={
                        isPrimary
                          ? '#38bdf8'
                          : isHovered
                          ? '#facc15'
                          : isMatched
                          ? '#e0e7ff'
                          : '#cbd5e1'
                      }
                      fontSize={
                        isPrimary
                          ? '13'
                          : (isMatched ? 11.5 : 10) * (neighborLabelSize === 'small' ? 0.85 : neighborLabelSize === 'large' ? 1.25 : 1)
                      }
                      fontWeight={isPrimary || isMatched || isHovered ? 'bold' : '600'}
                      paintOrder="stroke"
                      stroke="#090d16"
                      strokeWidth="3.2"
                      strokeLinejoin="round"
                      className="transition-colors group-hover:fill-sky-300"
                    >
                      {info.nameKo} ({code})
                    </text>
                  </g>
                );
              })}
            </g>
          )}

          </g>

          {/* Photographed Field of View (FOV) Box Plotted on Star Chart */}
          <g className="photo-fov-marker">
            {/* FOV Polygon outline */}
            <polygon
              points={fovPolygonPoints}
              fill={photoVisible ? 'none' : '#38bdf830'}
              stroke="#38bdf8"
              // 사진이 있으면 선을 두껍게 그리고 사진 안쪽 절반을 가려, 윤곽이 사진 바깥에만 보이게
              strokeWidth={photoVisible ? 3.2 : 2.5}
              mask={photoVisible ? 'url(#photo-outline-mask)' : undefined}
              filter={photoVisible ? undefined : 'url(#fov-glow)'}
            />

            {/* 모서리 점·중심 표시는 사진 위에 겹치므로 사진을 그릴 때는 생략 */}
            {!photoVisible && (
              <>
            {/* Corner Crosshairs for Photographic Precision */}
            {fovCorners.map((corner, i) => {
              const kq = proj(corner.ra, corner.dec);
              if (!kq) return null;
              const x = kq.x;
              const y = kq.y;
              return (
                <circle
                  key={`corner-${i}`}
                  cx={x}
                  cy={y}
                  r="3.5"
                  fill="#ffffff"
                  stroke="#0284c7"
                  strokeWidth="1.5"
                />
              );
            })}

            {/* Photo Center Reticle */}
            <circle
              cx={photoCenterPx.x}
              cy={photoCenterPx.y}
              r="6"
              fill="#f43f5e"
              stroke="#ffffff"
              strokeWidth="2"
              filter="url(#fov-glow)"
            />
            <circle
              cx={photoCenterPx.x}
              cy={photoCenterPx.y}
              r="14"
              fill="none"
              stroke="#f43f5e"
              strokeWidth="1.2"
              strokeDasharray="3 3"
            />

              </>
            )}

            <g mask={photoMaskOn ? 'url(#photo-clear-mask)' : undefined}>
            {/* Connecting Guide Line to Primary Constellation (shown only when primary constellation label is visible) */}
            {primaryConstellation && isConstellationLabelVisible(primaryConstellation.code) && segmentOk(proj(centerRa, centerDec), proj(IAU_CONSTELLATIONS[primaryConstellation.code]?.raHours * 15 || centerRa, IAU_CONSTELLATIONS[primaryConstellation.code]?.decDeg || centerDec)) && (
              <line
                x1={photoCenterPx.x}
                y1={photoCenterPx.y}
                x2={primaryLabelPx.x}
                y2={primaryLabelPx.y}
                stroke="#38bdf8"
                strokeWidth="2"
                strokeDasharray="4 3"
                opacity="0.9"
                filter="url(#line-glow)"
              />
            )}

            </g>

            {/* High-Contrast FOV Callout Label */}
            <g
              transform={`translate(${fovCallout.x}, ${fovCallout.y})`}
              className="pointer-events-none select-none"
            >
              <rect
                x="0"
                y="-18"
                width="165"
                height="26"
                rx="6"
                fill="#0f172ae8"
                stroke="#38bdf8"
                strokeWidth="1.2"
                filter="drop-shadow(0 4px 6px rgba(0,0,0,0.6))"
              />
              <text x="8" y="-1" fill="#38bdf8" fontSize="11" fontWeight="bold">
                🎯 사진 화각 (FOV {((widthArcsec / 3600)).toFixed(2)}° × {((heightArcsec / 3600)).toFixed(2)}°)
              </text>
            </g>
          </g>
          {/* 분석한 사진 모두: 화각 윤곽 + 이름 (누르면 그 작업을 연다) */}
          {showArchive && (
            <g className="archived-photo-outlines">
              {archiveOutlines.map(({ entry, pts, center }) =>
                pts.length >= 3 ? (
                  <g
                    key={entry.jobId}
                    style={{ cursor: onOpenArchivedJob ? 'pointer' : undefined }}
                    onMouseDown={(ev) => ev.stopPropagation()}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onOpenArchivedJob?.(entry.jobId);
                    }}
                  >
                    <title>{`${entry.title} — 눌러서 이 작업 열기`}</title>
                    {/* 어두운 바깥 테두리 + 밝은 노란 테두리 + 빛번짐: 어두운 성도 위에서도 또렷하게 */}
                    <polygon
                      points={pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' ')}
                      fill="none"
                      stroke="#020617"
                      strokeWidth="5"
                      strokeLinejoin="round"
                      opacity="0.85"
                    />
                    <polygon
                      points={pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(' ')}
                      fill="#facc1510"
                      stroke="#facc15"
                      strokeWidth="2.2"
                      strokeLinejoin="round"
                      filter="url(#line-glow)"
                    />
                    {center && (
                      <text
                        x={Math.max(...pts.map((q) => q.x)) + 4}
                        y={center.y + 3}
                        fill="#fef08a"
                        fontSize="11"
                        fontWeight="700"
                        stroke="#020617"
                        strokeWidth="3.5"
                        paintOrder="stroke"
                      >
                        {entry.title.length > 18 ? `${entry.title.slice(0, 17)}…` : entry.title}
                      </text>
                    )}
                  </g>
                ) : null
              )}
            </g>
          )}

        </svg>
        {/* 누르는 동안 사진 숨기기 — 누르고 떼면서 사진과 성도 별을 번갈아 비교 */}
        {photoVisible && (
          <button
            type="button"
            onPointerDown={(e) => {
              e.preventDefault();
              (e.currentTarget as HTMLButtonElement).setPointerCapture?.(e.pointerId);
              setPeekChart(true);
            }}
            onPointerUp={() => setPeekChart(false)}
            onPointerCancel={() => setPeekChart(false)}
            onLostPointerCapture={() => setPeekChart(false)}
            onContextMenu={(e) => e.preventDefault()}
            aria-label="누르는 동안 사진 숨기기"
            data-tip="누르는 동안 사진 숨기기 (H 키)"
            data-tip-up=""
            aria-pressed={peekChart}
            className={`absolute z-20 right-16 bottom-3 select-none touch-none px-2.5 py-2 rounded-xl border text-xs font-bold shadow-lg flex items-center gap-1 transition-colors cursor-pointer ${
              peekChart
                ? 'bg-amber-500 text-slate-950 border-amber-300'
                : 'bg-slate-900/90 text-slate-100 border-slate-600 hover:bg-slate-700'
            }`}
          >
            {peekChart ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            <kbd className={`ml-1 px-1 rounded text-[10px] font-mono ${peekChart ? 'bg-amber-300/60' : 'bg-slate-700 text-slate-300'}`}>H</kbd>
          </button>
        )}

        {/* 사진 방향으로 성도 돌리기 */}
        <button
          type="button"
          onClick={toggleAlignToPhoto}
          aria-pressed={alignToPhoto}
          aria-label="사진이 바르게 보이도록 성도 돌리기"
          data-tip={alignToPhoto ? '북쪽이 위로 되돌리기 (R 키)' : '사진이 바르게 보이도록 성도 돌리기 (R 키)'}
          data-tip-up=""
          className={`absolute z-20 right-16 bottom-14 select-none px-2.5 py-2 rounded-xl border text-xs font-bold shadow-lg flex items-center gap-1 transition-colors cursor-pointer ${
            alignToPhoto
              ? 'bg-sky-500 text-slate-950 border-sky-300'
              : 'bg-slate-900/90 text-slate-100 border-slate-600 hover:bg-slate-700'
          }`}
        >
          <RotateCw className="w-4 h-4" />
          <kbd className={`ml-1 px-1 rounded text-[10px] font-mono ${alignToPhoto ? 'bg-sky-300/60' : 'bg-slate-700 text-slate-300'}`}>R</kbd>
        </button>

        {/* 화각 확대·축소 버튼 (성도 위) */}
        <div className="absolute z-20 right-3 bottom-3 flex flex-col items-center gap-1 select-none">
          <button
            type="button"
            onClick={() => zoomBy(1.5)}
            disabled={zoomLevel >= MAX_ZOOM}
            data-tip="확대 (+) · 휠 위로" data-tip-up="" data-tip-end=""
            aria-label="화각 확대"
            className="w-9 h-9 rounded-xl bg-slate-900/90 hover:bg-slate-700 disabled:opacity-40 border border-slate-600 text-white text-xl font-bold leading-none shadow-lg"
          >
            +
          </button>
          <div
            className="px-1.5 py-0.5 rounded-md bg-slate-950/85 border border-slate-700 text-[10px] font-mono text-sky-200 whitespace-nowrap"
            title="현재 가로 시야"
          >
            {fmtFov(shownFovDeg)}
          </div>
          <button
            type="button"
            onClick={() => zoomBy(1 / 1.5)}
            disabled={zoomLevel <= 0.6}
            data-tip="축소 (−) · 휠 아래로" data-tip-up="" data-tip-end=""
            aria-label="화각 축소"
            className="w-9 h-9 rounded-xl bg-slate-900/90 hover:bg-slate-700 disabled:opacity-40 border border-slate-600 text-white text-xl font-bold leading-none shadow-lg"
          >
            −
          </button>
        </div>
        {/* '사진 모두' 성도 밝기 조절 (사진·사진 테두리는 조절에서 빠짐) */}
        {showArchive && (
          <div
            className="absolute left-1/2 -translate-x-1/2 bottom-12 sm:bottom-4 z-20 flex items-center gap-3 px-4 py-2 rounded-2xl bg-slate-950/85 backdrop-blur-md border border-slate-700 shadow-xl text-xs text-slate-200"
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            data-chart-overlay
          >
            <span className="whitespace-nowrap font-semibold">성도 밝기</span>
            <input
              type="range"
              min={0.05}
              max={1}
              step={0.05}
              value={archiveChartBrightness}
              onChange={(e) => setArchiveChartBrightness(Number(e.target.value))}
              aria-label="성도 밝기 (사진 제외)"
              className="w-40 sm:w-56 accent-amber-400 cursor-pointer"
            />
            <span className="w-9 text-right font-mono text-[11px] text-amber-300">{Math.round(archiveChartBrightness * 100)}%</span>
          </div>
        )}
        {showHybridSky && (
          <div className="absolute left-3 bottom-3 flex items-center gap-2 text-[10px] pointer-events-none">
            <span className="px-2 py-1 rounded-lg bg-slate-950/80 border border-slate-700 text-slate-300">
              실사: {HIPS_SURVEYS[hipsSurvey].label} · ESA/CDS HiPS
              {skyStatus.order > 0 ? ` · 고해상도 Norder${skyStatus.order}` : ' · 전천 저해상도'}
            </span>
            {skyStatus.loading && !skyStatus.error && (
              <span className="px-2 py-1 rounded-lg bg-sky-950/80 border border-sky-800 text-sky-300">실사 타일 받는 중…</span>
            )}
            {skyStatus.error && (
              <span className="px-2 py-1 rounded-lg bg-rose-950/80 border border-rose-800 text-rose-300">{skyStatus.error}</span>
            )}
          </div>
        )}

        {/* Live Coordinate Readout under Mouse */}
        <div className="absolute top-3 left-3 bg-slate-900/90 backdrop-blur-md border border-slate-700/80 rounded-xl px-3 py-1.5 text-[11px] font-mono text-slate-200 hidden sm:flex items-center space-x-2.5 shadow-lg">
          <Compass className="w-4 h-4 text-sky-400" />
          <span>
            {hoveredCoords
              ? `마우스: RA ${hoveredCoords.ra} | Dec ${hoveredCoords.dec}`
              : `사진 중심: RA ${degToRA_HMS(centerRa)} | Dec ${degToDec_DMS(centerDec)}`}
          </span>
        </div>

        {/* 성도를 돌렸을 때 북쪽·동쪽 표시 */}
        {photoUpright && (() => {
          const c0 = projector.unproject(width / 2, height / 2);
          if (!c0) return null;
          const step = Math.max(0.01, projector.degPerPx * 30);
          const o = projector.project(c0.ra, c0.dec);
          const n = projector.project(c0.ra, Math.min(89.99, c0.dec + step));
          const ea = projector.project(c0.ra + step / Math.max(0.05, Math.cos((c0.dec * Math.PI) / 180)), c0.dec);
          if (!o || !n || !ea) return null;
          const unit = (q: { x: number; y: number }) => {
            const dx = q.x - o.x;
            const dy = q.y - o.y;
            const l = Math.hypot(dx, dy) || 1;
            return { x: dx / l, y: dy / l };
          };
          const N = unit(n);
          const E = unit(ea);
          const L = 22;
          return (
            <div
              className="absolute top-12 left-3 rounded-xl bg-slate-900/85 border border-slate-700/80 shadow-lg pointer-events-none"
              aria-label={`성도를 ${photoUpright.rotationDeg.toFixed(0)}° 돌림${photoUpright.mirror ? ', 좌우 뒤집음' : ''}`}
            >
              <svg width="64" height="64" viewBox="-32 -32 64 64" aria-hidden>
                <line x1="0" y1="0" x2={N.x * L} y2={N.y * L} stroke="#8fd0ff" strokeWidth="1.6" />
                <text x={N.x * (L + 7)} y={N.y * (L + 7) + 4} fill="#8fd0ff" fontSize="11" fontWeight="700" textAnchor="middle">N</text>
                <line x1="0" y1="0" x2={E.x * L * 0.8} y2={E.y * L * 0.8} stroke="#f2b54a" strokeWidth="1.3" />
                <text x={E.x * (L * 0.8 + 7)} y={E.y * (L * 0.8 + 7) + 4} fill="#f2b54a" fontSize="11" fontWeight="700" textAnchor="middle">E</text>
                <circle r="1.8" fill="#fff" />
              </svg>
              <div className="px-1.5 pb-1 -mt-1 text-center text-[10px] font-mono text-slate-300">
                {photoUpright.rotationDeg > 0 ? '+' : ''}
                {photoUpright.rotationDeg.toFixed(0)}°{photoUpright.mirror ? ' 반전' : ''}
              </div>
            </div>
          );
        })()}

        {/* Interactive Hover Card for DSO, Star, or Constellation */}
        {(hoveredDso || hoveredStar || hoveredConstellation) && (
          <div className="absolute bottom-3 left-3 bg-slate-900/95 backdrop-blur-md border border-sky-500/60 rounded-xl px-3.5 py-2.5 shadow-2xl z-30 max-w-md pointer-events-none">
            {hoveredDso ? (
              <div>
                <div className="flex items-center space-x-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="font-bold text-white text-xs">
                    {hoveredDso.nameKo} ({hoveredDso.nameEn})
                  </span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800">
                    {hoveredDso.catalogId}
                  </span>
                </div>
                <div className="text-[11px] text-slate-300 mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                  <span>분류: <strong className="text-emerald-300">{hoveredDso.typeKo}</strong></span>
                  <span>등급: <strong>{hoveredDso.mag} mag</strong></span>
                  <span>시직경: <strong>{hoveredDso.sizeArcmin}&apos;</strong></span>
                  <span>별자리: <strong>{hoveredDso.constellation}</strong></span>
                </div>
              </div>
            ) : hoveredStar ? (
              <div>
                <div className="flex items-center space-x-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                  <span className="font-bold text-white text-xs">{hoveredStar.nameKo} ({hoveredStar.nameEn})</span>
                  <span className="text-[10px] font-mono px-1 rounded bg-slate-800 text-amber-300">{hoveredStar.bayer}</span>
                </div>
                <div className="text-[11px] text-slate-300 mt-1 flex space-x-3">
                  <span>밝기: <strong>{hoveredStar.mag}등급</strong></span>
                  <span>소속: <strong>{hoveredStar.constellation}자리</strong></span>
                  <span>RA: {degToRA_HMS(hoveredStar.raDeg)}</span>
                </div>
              </div>
            ) : hoveredConstellation ? (
              <div>
                <div className="flex items-center space-x-1.5">
                  <Globe className="w-3.5 h-3.5 text-sky-400" />
                  <span className="font-bold text-white text-xs">
                    {hoveredConstellation.nameKo} ({hoveredConstellation.nameEn})
                  </span>
                  <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-sky-950 text-sky-300 border border-sky-800">
                    {hoveredConstellation.code}
                  </span>
                </div>
                <div className="text-[11px] text-slate-300 mt-1 flex space-x-3">
                  <span>성족: {hoveredConstellation.family}</span>
                  <span>별자리 선: {hoveredConstellation.lines.length}개 세그먼트</span>
                </div>
              </div>
            ) : null}
          </div>
        )}

        {/* Mode badge & view indicator */}
        <div className="absolute top-3 right-3 flex items-center space-x-2">
          {isDsoCleanModeActive && (
            <div className="bg-emerald-950/90 backdrop-blur-md border border-emerald-600/70 rounded-xl px-2.5 py-1 text-[11px] text-emerald-300 font-semibold shadow-lg flex items-center space-x-1.5">
              <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
              <span>DSO 클린 뷰 (별자리 숨김)</span>
            </div>
          )}
          <div className="bg-slate-900/90 backdrop-blur-md border border-slate-700/80 rounded-xl px-3 py-1.5 text-[11px] text-slate-300 shadow-lg hidden sm:flex items-center space-x-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            <span>
              {chartMode === 'focused'
                ? `화각 확대 (Zoom ${zoomLevel}x, Span ${fovSpan.toFixed(0)}°)`
                : `전천 투영 (All-Sky 360°, J2000)`}
            </span>
          </div>
        </div>
      </div>

      {/* Matched Constellations Compact Single-Row Strip */}
      {data.matchedConstellations.length > 0 && (
        <div className="shrink-0 mt-2 flex items-stretch gap-2 overflow-x-auto scrollbar-none">
          {data.matchedConstellations.map((constellation, idx) => {
            const lineVisible = isConstellationLineVisible(constellation.code);
            const labelVisible = isConstellationLabelVisible(constellation.code);
            const anyVisible = lineVisible || labelVisible;
            const constellationDsos = DEEP_SKY_OBJECTS.filter((d) => d.constellation === constellation.code);

            return (
              <div
                key={`card-${constellation.code}-${idx}`}
                onClick={() => {
                  setSelectedConstCode(constellation.code);
                  onSelectConstellation?.(constellation.code);
                }}
                className={`shrink-0 flex items-center justify-between gap-3 px-3 py-1.5 rounded-xl border transition-all cursor-pointer min-w-[270px] flex-1 ${
                  constellation.isPrimary
                    ? 'bg-slate-950/90 border-sky-400/60 hover:border-sky-300'
                    : 'bg-slate-800/40 border-slate-800 hover:border-slate-700 hover:bg-slate-800/70'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`text-[10px] font-bold uppercase tracking-wider shrink-0 ${
                        constellation.isPrimary ? 'text-sky-300' : 'text-slate-400'
                      }`}
                    >
                      {constellation.isPrimary ? '🎯 주요' : '인접'}
                    </span>
                    <h4 className="text-xs font-bold text-white truncate">
                      {constellation.nameKo}
                    </h4>
                    <span className="text-[10px] font-mono font-bold px-1.5 py-0.2 rounded bg-slate-800 text-sky-300 border border-slate-700 shrink-0">
                      {constellation.code}
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400 flex items-center gap-2 mt-0.5 truncate">
                    <span className="truncate">
                      주성: <strong className="text-amber-300 font-semibold">{constellation.brightestStar}</strong>
                    </span>
                    {constellationDsos.length > 0 && (
                      <span className="truncate text-emerald-300 hidden md:inline">
                        DSO: {constellationDsos.slice(0, 2).map((d) => d.catalogId).join(', ')}
                      </span>
                    )}
                    <span className="text-sky-300 font-mono font-bold shrink-0">{constellation.starsCountInField} pts</span>
                  </div>
                </div>

                <div className="flex items-center space-x-1 shrink-0">
                  <button
                    type="button"
                    onClick={(e) => toggleSingleConstellationLine(constellation.code, e)}
                    title={`${constellation.nameKo} 별자리 선 ${lineVisible ? '숨기기' : '표시'}`}
                    className={`text-[10px] px-1.5 py-0.5 rounded font-semibold border transition-colors cursor-pointer ${
                      lineVisible
                        ? 'bg-sky-950 text-sky-300 border-sky-700/80 hover:bg-sky-900'
                        : 'bg-slate-900 text-slate-500 border-slate-800 hover:text-slate-300'
                    }`}
                  >
                    선 {lineVisible ? 'ON' : 'OFF'}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => toggleSingleConstellationLabel(constellation.code, e)}
                    title={`${constellation.nameKo} 별자리 라벨 ${labelVisible ? '숨기기' : '표시'}`}
                    className={`text-[10px] px-1.5 py-0.5 rounded font-semibold border transition-colors cursor-pointer ${
                      labelVisible
                        ? 'bg-indigo-950 text-indigo-300 border-indigo-700/80 hover:bg-indigo-900'
                        : 'bg-slate-900 text-slate-500 border-slate-800 hover:text-slate-300'
                    }`}
                  >
                    라벨 {labelVisible ? 'ON' : 'OFF'}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleSingleConstellation(constellation.code);
                    }}
                    title={`${constellation.nameKo} 전체 ${anyVisible ? '숨기기 (DSO 시야 확보)' : '표시'}`}
                    className={`p-1 rounded border transition-colors cursor-pointer ${
                      anyVisible
                        ? 'bg-slate-800 text-sky-300 border-slate-700 hover:bg-slate-700'
                        : 'bg-slate-950 text-slate-500 border-slate-800 hover:text-slate-300'
                    }`}
                  >
                    {anyVisible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* CDS Aladin Lite Real-time Survey Inspector Modal */}
      <AladinSurveyModal
        isOpen={isAladinOpen}
        onClose={() => setIsAladinOpen(false)}
        data={data}
      />
    </div>
  );
};

