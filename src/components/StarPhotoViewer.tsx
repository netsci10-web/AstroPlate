import { useConstellationFigures } from '../utils/constellationFigures';
import React, { useState, useRef, useEffect } from 'react';
import {
  ZoomIn,
  ZoomOut,
  Maximize2,
  Minimize2,
  RotateCcw,
  Layers,
  Eye,
  EyeOff,
  Crosshair,
  Compass,
  Sparkles,
  Info,
  Sliders,
  ExternalLink,
  Upload,
  X,
  Ruler,
  Navigation,
  Star,
  Cpu,
  Globe,
  Grid3x3,
} from 'lucide-react';
import { SolvedAstroData, AstrometryAnnotationItem } from '../types/astronomy';
import { hasFitsDisplayPlane, renderFitsStretch } from '../utils/fitsDisplayCache';
import { FITS_STRETCH_LABELS, type FitsStretchMode } from '../utils/fitsImage';
import { degToRA_HMS, degToDec_DMS, angularSeparation, getNorthEastPixelVectors } from '../utils/coordinateMath';
import { buildCelestialGrid, labelWidth } from '../utils/celestialGrid';
import { BRIGHT_STARS } from '../data/celestialCatalog';
import {
  getConstellationLinesForImage,
  extractPrimaryObjectIdentifier,
  formatTitleWithCatalogPriority,
  resolveSpecialNamedStarLabel,
} from '../utils/constellations';
import {
  extractStarsImage2XY,
  verifyAndSnapAnnotationsToDetectedStars,
  skyCoordsToPixel,
  TELESCOPIC_REFERENCE_FIELDS,
  ensureSolverCatalogsLoaded,
} from '../utils/localPlateSolver';
import { resolveCelestialPhysicalSummary } from '../utils/celestialObjectInfo';

export type OverlayColor = 'red' | 'yellow' | 'green' | 'white';

export const STORAGE_OVERLAY_COLOR_KEY = 'astro_overlay_color';

export interface OverlayColorConfig {
  id: OverlayColor;
  label: string;
  dotColor: string;
  glowColor: string;
  primary: string;
  halo: string;
  badgeBg: string;
  badgeBorder: string;
  badgeText: string;
  starReticle: string;
  starText: string;
  dsoStroke: string;
  dsoCross: string;
  dsoText: string;
  dsoPillBg: string;
  dsoPillBorder: string;
  activeClass: string;
}

export const OVERLAY_COLORS: Record<OverlayColor, OverlayColorConfig> = {
  red: {
    id: 'red',
    label: '빨강',
    dotColor: '#ef4444',
    glowColor: '#ef4444',
    primary: '#ff4d4d',
    halo: '#f87171',
    badgeBg: 'rgba(50, 10, 15, 0.88)',
    badgeBorder: '#ef4444',
    badgeText: '#fecaca',
    starReticle: '#ef4444',
    starText: '#fca5a5',
    dsoStroke: '#f43f5e',
    dsoCross: '#fb7185',
    dsoText: '#fda4af',
    dsoPillBg: 'rgba(40, 10, 15, 0.85)',
    dsoPillBorder: '#f43f5e',
    activeClass: 'ring-2 ring-red-400 bg-red-500/25 text-red-200 border-red-500 font-bold',
  },
  yellow: {
    id: 'yellow',
    label: '노랑',
    dotColor: '#eab308',
    glowColor: '#facc15',
    primary: '#facc15',
    halo: '#fef08a',
    badgeBg: 'rgba(45, 25, 0, 0.88)',
    badgeBorder: '#facc15',
    badgeText: '#fef08a',
    starReticle: '#facc15',
    starText: '#fef08a',
    dsoStroke: '#facc15',
    dsoCross: '#fef08a',
    dsoText: '#fef08a',
    dsoPillBg: 'rgba(35, 20, 0, 0.88)',
    dsoPillBorder: '#facc15',
    activeClass: 'ring-2 ring-amber-400 bg-amber-500/25 text-amber-200 border-amber-500 font-bold',
  },
  green: {
    id: 'green',
    label: '녹색',
    dotColor: '#22c55e',
    glowColor: '#22c55e',
    primary: '#4ade80',
    halo: '#86efac',
    badgeBg: 'rgba(5, 35, 18, 0.88)',
    badgeBorder: '#22c55e',
    badgeText: '#bbf7d0',
    starReticle: '#22c55e',
    starText: '#86efac',
    dsoStroke: '#22c55e',
    dsoCross: '#86efac',
    dsoText: '#bbf7d0',
    dsoPillBg: 'rgba(5, 30, 15, 0.85)',
    dsoPillBorder: '#22c55e',
    activeClass: 'ring-2 ring-green-400 bg-green-500/25 text-green-200 border-green-500 font-bold',
  },
  white: {
    id: 'white',
    label: '흰색',
    dotColor: '#ffffff',
    glowColor: '#ffffff',
    primary: '#ffffff',
    halo: '#e2e8f0',
    badgeBg: 'rgba(15, 23, 42, 0.88)',
    badgeBorder: '#ffffff',
    badgeText: '#ffffff',
    starReticle: '#ffffff',
    starText: '#f8fafc',
    dsoStroke: '#ffffff',
    dsoCross: '#e2e8f0',
    dsoText: '#ffffff',
    dsoPillBg: 'rgba(15, 23, 42, 0.85)',
    dsoPillBorder: '#94a3b8',
    activeClass: 'ring-2 ring-white bg-white/20 text-white border-white font-bold',
  },
};

interface StarPhotoViewerProps {
  data: SolvedAstroData;
  onSelectObject: (objectName: string) => void;
  onReAnalyzeLocal?: () => void;
  onReAnalyzeAstrometry?: () => void;
  isReAnalyzing?: boolean;
  reAnalyzingMode?: 'local' | 'astrometry' | null;
}

type ViewMode = 'vector' | 'annotated' | 'red_green' | 'raw';

export const StarPhotoViewer: React.FC<StarPhotoViewerProps> = ({
  data,
  onSelectObject,
  onReAnalyzeLocal,
  onReAnalyzeAstrometry,
  isReAnalyzing = false,
  reAnalyzingMode = null,
}) => {
  const [scale, setScale] = useState(1);
  const [translate, setTranslate] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [viewMode, setViewMode] = useState<ViewMode>('vector');
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Overlay layer toggles
  const [showConstellationLines, setShowConstellationLines] = useState(true);
  const [showStarLabels, setShowStarLabels] = useState(true);
  const [showDSO, setShowDSO] = useState(true);
  // 천구 좌표(적경·적위) 격자 — 선택을 기억
  const [showGrid, setShowGrid] = useState<boolean>(() => {
    try {
      return localStorage.getItem('astroplate_show_radec_grid') === '1';
    } catch {
      return false;
    }
  });
  const toggleGrid = () =>
    setShowGrid((v) => {
      try {
        localStorage.setItem('astroplate_show_radec_grid', v ? '0' : '1');
      } catch {}
      return !v;
    });
  const [showCenterFov, setShowCenterFov] = useState(false);
  const [showDetectedCircles, setShowDetectedCircles] = useState(false);
  const [overlayOpacity, setOverlayOpacity] = useState(0.85);

  // Astrometry.net Simplexy + 7-Stage Nebula Pipeline detected stars state
  const [extractedStars, setExtractedStars] = useState<
    {
      x: number;
      y: number;
      flux: number;
      radius: number;
      instMag?: number;
      fwhm?: number;
      ellipticity?: number;
      axisRatio?: number;
      snr?: number;
    }[]
  >([]);
  const [hoveredDetectedStar, setHoveredDetectedStar] = useState<{
    x: number;
    y: number;
    idx: number;
    instMag?: number;
    flux: number;
    fwhm?: number;
    ellipticity?: number;
    axisRatio?: number;
    snr?: number;
    hfd?: number;
    apertureSnr?: number;
    saturated?: boolean;
    calMag?: number;
  } | null>(null);

  // Memoized detected stars (prefer data.detectedStars, fallback to client-extracted stars)
  const effectiveDetectedStars = React.useMemo(() => {
    if (data.detectedStars && data.detectedStars.length > 0) return data.detectedStars;
    return extractedStars;
  }, [data.detectedStars, extractedStars]);

  // Extract stars if not already present on data (e.g. Astrometry server jobs or legacy items)
  useEffect(() => {
    if (data.detectedStars && data.detectedStars.length > 0) {
      setExtractedStars(data.detectedStars);
      return;
    }
    const rawSrc =
      data.rawImageUrl ||
      (typeof data.imageUrl === 'string' && data.imageUrl.startsWith('data:')
        ? data.imageUrl
        : `/api/astrometry/image-proxy/${data.jobId}/original`);

    if (rawSrc) {
      extractStarsImage2XY(rawSrc, { keepOriginalCoords: true })
        .then((res) => {
          if (res.stars && res.stars.length > 0) {
            setExtractedStars(res.stars);
          }
        })
        .catch(() => {});
    }
  }, [data.jobId, data.detectedStars, data.rawImageUrl, data.imageUrl]);

  // Overlay color: red, yellow, green, white (stored in localStorage, default: red)
  const [overlayColor, setOverlayColor] = useState<OverlayColor>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_OVERLAY_COLOR_KEY);
      if (saved && (saved === 'red' || saved === 'yellow' || saved === 'green' || saved === 'white')) {
        return saved as OverlayColor;
      }
    } catch (e) {}
    return 'red';
  });

  const handleSelectOverlayColor = (color: OverlayColor) => {
    setOverlayColor(color);
    try {
      localStorage.setItem(STORAGE_OVERLAY_COLOR_KEY, color);
    } catch (e) {}
  };

  const currentColorConfig = OVERLAY_COLORS[overlayColor] || OVERLAY_COLORS.red;

  // Hovered item for tooltip
  const [hoveredAnnotation, setHoveredAnnotation] = useState<AstrometryAnnotationItem | null>(null);
  const [mousePos, setMousePos] = useState<{ x: number; y: number } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [naturalSize, setNaturalSize] = useState({ width: 1920, height: 1080 });
  const [imgLoadError, setImgLoadError] = useState(false);
  const isLocalJob = String(data.jobId).startsWith('local_');
  // FITS 원본 선형 데이터가 메모리에 있으면 화면 스트레치를 바꿔 다시 그릴 수 있다
  const canRestretch = isLocalJob && hasFitsDisplayPlane(data.jobId);
  const [stretchMode, setStretchMode] = useState<FitsStretchMode>('medium');
  const [stretchedUrl, setStretchedUrl] = useState<string | null>(null);
  useEffect(() => {
    setStretchMode('medium');
    setStretchedUrl(null);
  }, [data.jobId]);
  const applyStretch = (mode: FitsStretchMode) => {
    setStretchMode(mode);
    setStretchedUrl(mode === 'medium' ? null : renderFitsStretch(data.jobId, mode));
  };
  const isLocalSolverActive = data.solverType
    ? data.solverType === 'local'
    : isLocalJob;

  const cal = data.calibration;
  const calWidth =
    cal?.width_arcsec && cal?.pixscale && cal.pixscale > 0
      ? Math.round(cal.width_arcsec / cal.pixscale)
      : naturalSize.width || data.imageWidth || 1920;
  const calHeight =
    cal?.height_arcsec && cal?.pixscale && cal.pixscale > 0
      ? Math.round(cal.height_arcsec / cal.pixscale)
      : naturalSize.height || data.imageHeight || 1080;
  const orientation = cal?.orientation || 0;
  // Dynamic scale factor for label sizes based on coordinate dimensions
  // 겹침 표시의 단위: 1 = 화면 1px.
  // 사진 화소 기준으로 그리면 1280px 사진을 900px 로 보일 때 글자가 8px 로 작아지고, 큰 사진에선 선이 굵어졌다.
  // 사진이 화면에 실제로 그려진 폭(확대 배율 포함)을 재서, 선 굵기·글자 크기를 늘 같은 화면 크기로 맞춘다.
  const [imgDisplayW, setImgDisplayW] = useState(0);
  useEffect(() => {
    const el = imgRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setImgDisplayW(el.clientWidth));
    ro.observe(el);
    setImgDisplayW(el.clientWidth);
    return () => ro.disconnect();
  }, [data.jobId, viewMode]);
  const fontScale = imgDisplayW > 0 ? calWidth / (imgDisplayW * Math.max(0.1, scale)) : Math.max(1, calWidth / 1400);


  // 사진 위 글자: 상자 대신 얇은 어두운 외곽선으로 읽히게
  const haloText = {
    paintOrder: 'stroke' as const,
    stroke: 'rgba(3,6,14,0.88)',
    strokeLinejoin: 'round' as const,
  };

  // Reset imgLoadError, zoom/pan and synchronize coordinates when job changes
  useEffect(() => {
    setImgLoadError(false);
    setScale(1);
    setTranslate({ x: 0, y: 0 });
    setIsDragging(false);
    if (String(data.jobId).startsWith('local_') && viewMode === 'annotated') {
      setViewMode('vector');
    }
    if (cal?.width_arcsec && cal?.height_arcsec && cal?.pixscale && cal.pixscale > 0) {
      setNaturalSize({
        width: Math.round(cal.width_arcsec / cal.pixscale),
        height: Math.round(cal.height_arcsec / cal.pixscale),
      });
    } else if (data.imageWidth && data.imageHeight) {
      setNaturalSize({ width: data.imageWidth, height: data.imageHeight });
    }
  }, [data.jobId]);

  // On image load, get natural dimensions
  const handleImageLoaded = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    setNaturalSize({
      width: img.naturalWidth || 1920,
      height: img.naturalHeight || 1080,
    });
  };

  // Reset zoom & pan
  const resetView = () => {
    setScale(1);
    setTranslate({ x: 0, y: 0 });
  };

  // Zoom handlers (+ / - buttons only, no wheel)
  const handleZoom = (delta: number) => {
    setScale((prev) => Math.max(0.4, Math.min(6, prev + delta)));
  };

  // Drag pan handlers
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return; // Only primary mouse button
    setIsDragging(true);
    setDragStart({ x: e.clientX - translate.x, y: e.clientY - translate.y });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isDragging) {
      setTranslate({
        x: e.clientX - dragStart.x,
        y: e.clientY - dragStart.y,
      });
    }

    if (containerRef.current && imgRef.current) {
      const rect = imgRef.current.getBoundingClientRect();
      const relX = ((e.clientX - rect.left) / rect.width) * calWidth;
      const relY = ((e.clientY - rect.top) / rect.height) * calHeight;
      setMousePos({ x: Math.round(relX), y: Math.round(relY) });
    }
  };

  const handleMouseUp = () => setIsDragging(false);

  // Toggle fullscreen
  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().catch(() => {});
      setIsFullscreen(true);
    } else {
      document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  };

  useEffect(() => {
    const handleFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  // 기준 필드 목록은 public/catalogs 에서 지연 로드 → 받은 뒤 주석 다시 계산
  const [catalogTick, setCatalogTick] = React.useState(0);
  React.useEffect(() => {
    let alive = true;
    void ensureSolverCatalogsLoaded().then((ok) => alive && ok && setCatalogTick((t) => t + 1));
    return () => {
      alive = false;
    };
  }, []);

  // Separate stars and DSOs
  const { stars, dsos } = React.useMemo(() => {
    const starsList: AstrometryAnnotationItem[] = [];
    const dsosList: AstrometryAnnotationItem[] = [];

    (data.annotations || []).forEach((ann) => {
      const type = (ann.type || '').toLowerCase();
      const name = (ann.names?.[0] || '').toLowerCase();

      if (type === 'bright' || type === 'hd' || type === 'star' || type === 'tycho2' || type === 'gaia') {
        starsList.push(ann);
      } else if (
        type === 'ngc' ||
        type === 'ic' ||
        type === 'messier' ||
        type === 'dso' ||
        name.startsWith('m ') ||
        name.startsWith('ngc') ||
        name.startsWith('ic')
      ) {
        dsosList.push(ann);
      } else {
        starsList.push(ann);
      }
    });

    const verifiedStars =
      effectiveDetectedStars.length > 0
        ? verifyAndSnapAnnotationsToDetectedStars(
            starsList,
            effectiveDetectedStars,
            calWidth,
            calHeight,
            data.imageWidth || calWidth,
            data.imageHeight || calHeight
          )
        : starsList;

    return { stars: verifiedStars, dsos: dsosList };
  }, [data.annotations, data.imageWidth, data.imageHeight, effectiveDetectedStars, calWidth, calHeight]);

  // Compute constellation lines connecting verified catalog stars in the image
  const constellationFigures = useConstellationFigures();
  const constellationLines = React.useMemo(() => {
    void constellationFigures; // 88개 별자리 선을 받으면 다시 계산
    const sourceAnnotations = stars.length > 0 ? stars : data.annotations || [];
    if (sourceAnnotations.length === 0 && !cal) return [];
    return getConstellationLinesForImage(
      sourceAnnotations,
      data.matchedConstellations || [],
      cal,
      calWidth,
      calHeight
    );
  }, [stars, data.annotations, data.matchedConstellations, cal, calWidth, calHeight, constellationFigures]);

  // 천구 좌표 격자 (WCS 로 투영)
  const celestialGrid = React.useMemo(() => {
    if (!cal || !(cal.pixscale > 0)) return [];
    try {
      // 왼쪽 위 별자리 이름 · 오른쪽 위 나침반 자리는 비워 둔다
      const nCon = showConstellationLines ? data.matchedConstellations.length : 0;
      const reserved = [
        ...(nCon > 0 ? [{ x0: 0, y0: 0, x1: 240 * fontScale, y1: (12 + nCon * 19) * fontScale }] : []),
        { x0: calWidth - 100 * fontScale, y0: 0, x1: calWidth, y1: 100 * fontScale },
      ];
      return buildCelestialGrid(cal, calWidth, calHeight, fontScale, reserved);
    } catch {
      return [];
    }
  }, [cal, calWidth, calHeight, fontScale, showConstellationLines, data.matchedConstellations.length]);

  // Filter only stars that have a proper/special name (e.g., 베가, 데네브, 알비레오, 안타레스, 알니탁, 가넷 스타...)
  // Excludes generic HD/BD/TYC/Gaia catalog stars, unnamed Flamsteed/Bayer stars, and synthetic constellation stars
  const namedStars = React.useMemo<AstrometryAnnotationItem[]>(() => {
    const result: AstrometryAnnotationItem[] = [];
    const seenLabels = new Set<string>();

    for (const star of stars) {
      const specialLabel = resolveSpecialNamedStarLabel(star.names);
      if (specialLabel && !seenLabels.has(specialLabel)) {
        seenLabels.add(specialLabel);
        result.push({
          ...star,
          names: [
            specialLabel,
            ...(star.names || []).filter((n) => n !== specialLabel),
          ],
        });
      }
    }

    // Also project any proper-named stars from BRIGHT_STARS and TELESCOPIC_REFERENCE_FIELDS within the calibrated FOV
    // so cached or downsampled jobs (e.g. Garnet Star μ Cep) always display their proper star label
    if (cal && typeof cal.ra === 'number' && typeof cal.dec === 'number' && cal.pixscale > 0) {
      const fovRadius = Math.max(0.8, (cal.radius || 1.25) * 1.15);
      const fieldNamedPool = [
        ...BRIGHT_STARS,
        ...TELESCOPIC_REFERENCE_FIELDS.flatMap((tf) => tf.stars),
      ];
      const diagPx = Math.hypot(calWidth, calHeight);
      const snapTolPx = Math.max(16, Math.min(42, diagPx * 0.025));

      for (const cs of fieldNamedPool) {
        const cleanBayer = cs.bayer.split('·')[0].trim();
        const specialLabel = resolveSpecialNamedStarLabel([cs.nameKo, cs.nameEn, cleanBayer]);
        if (!specialLabel || seenLabels.has(specialLabel)) continue;

        const sep = angularSeparation(cal.ra, cal.dec, cs.raDeg, cs.decDeg);
        if (sep > fovRadius) continue;

        const pt = skyCoordsToPixel(cs.raDeg, cs.decDeg, calWidth, calHeight, cal);
        if (!pt || pt.x < 4 || pt.x > calWidth - 4 || pt.y < 4 || pt.y > calHeight - 4) {
          continue;
        }

        let finalX = pt.x;
        let finalY = pt.y;
        if (effectiveDetectedStars.length > 0) {
          let bestDist = snapTolPx;
          let bestDet: { x: number; y: number } | null = null;
          const searchCount = Math.min(effectiveDetectedStars.length, 60);
          for (let i = 0; i < searchCount; i++) {
            const ds = effectiveDetectedStars[i];
            const d = Math.hypot(ds.x - pt.x, ds.y - pt.y);
            if (d < bestDist) {
              bestDist = d;
              bestDet = ds;
            }
          }
          if (bestDet) {
            finalX = bestDet.x;
            finalY = bestDet.y;
          }
        }

        seenLabels.add(specialLabel);
        result.push({
          type: 'bright',
          names: [specialLabel, cs.nameEn, cleanBayer],
          pixelx: Number(finalX.toFixed(1)),
          pixely: Number(finalY.toFixed(1)),
          radius: cs.mag < 3.0 ? 14 : 11,
          vmag: cs.mag,
        });
      }
    }

    // 고유 이름이 없는 망원 사진에서도 라벨이 보이도록: 일치한 카탈로그 별 중 밝은 것을
    // 바이어(α Aur)·플램스티드(56 And)·HD·HIP 번호로 표시 (최대 12개, 밝은 순)
    const designated = stars
      .filter((st) => {
        const n = st.names?.[0] || '';
        if (!n || n.startsWith('검출 항성') || seenLabels.has(n)) return false;
        return /^(HD|HIP|HR)\s?\d|^[α-ω]\s|^\d{1,3}\s[A-Z][a-z]{2}\b|^[A-Z][a-z]{2}\s?[α-ω]/.test(n) || /^[α-ω]/.test(n);
      })
      .sort((a, b) => (a.vmag ?? 99) - (b.vmag ?? 99))
      .slice(0, 12);
    for (const st of designated) {
      seenLabels.add(st.names[0]);
      result.push(st);
    }

    return result;
  }, [stars, cal, calWidth, calHeight, effectiveDetectedStars, catalogTick]);

  // 라벨 배치: 천체 라벨 → 별 라벨 순으로, 오른쪽 → 왼쪽 → 위 → 아래 자리 중 비어 있는 곳에 둔다.
  // 별자리 이름 묶음·좌표 숫자·나침반 자리는 처음부터 막아 두어 어떤 글자도 겹치지 않게 한다.
  const labelLayout = React.useMemo(() => {
    type Box = { x0: number; y0: number; x1: number; y1: number };
    const placed: Box[] = [];
    const pad = 2 * fontScale;
    const hit = (b: Box) =>
      placed.some((p) => b.x0 - pad < p.x1 && b.x1 + pad > p.x0 && b.y0 - pad < p.y1 && b.y1 + pad > p.y0);
    // 글자 폭: 한글·한자는 글자 크기만큼, 그 밖은 0.58배
    const textW = (str: string, size: number) => {
      let w = 0;
      for (const ch of str) w += /[\u3131-\uD7A3\u4E00-\u9FFF]/.test(ch) ? size : size * 0.58;
      return w * fontScale;
    };
    const nCon = showConstellationLines ? data.matchedConstellations.length : 0;
    if (nCon > 0) {
      const wMax = Math.max(
        ...data.matchedConstellations.map((c, i) => textW(`${c.nameKo} ${c.nameEn}`, i === 0 ? 14 : 12))
      );
      placed.push({ x0: 0, y0: 0, x1: 14 * fontScale + wMax + 6 * fontScale, y1: (12 + nCon * 19) * fontScale });
    }
    placed.push({ x0: calWidth - 100 * fontScale, y0: 0, x1: calWidth, y1: 100 * fontScale });
    if (showGrid) {
      for (const gl of celestialGrid) {
        if (!gl.labelAt) continue;
        const w = labelWidth(gl.label, fontScale);
        const h = 19 * fontScale;
        placed.push({ x0: gl.labelAt.x, y0: gl.labelAt.y, x1: gl.labelAt.x + w, y1: gl.labelAt.y + h });
      }
    }
    const place = (cands: { x: number; y: number }[], w: number, h: number) => {
      for (const c of cands) {
        const x = Math.max(2, Math.min(calWidth - w - 2, c.x));
        const y = Math.max(h / 2 + 2, Math.min(calHeight - h / 2 - 2, c.y));
        const box = { x0: x, y0: y - h / 2, x1: x + w, y1: y + h / 2 };
        if (hit(box)) continue;
        placed.push(box);
        return { textX: x, textY: y, show: true };
      }
      return null;
    };

    const dsoLayout = dsos.map((dso) => {
      const ell = dso.ellipse ?? { rx: Math.max(10, dso.radius || 18), ry: Math.max(10, dso.radius || 18), angleDeg: 0 };
      const oversize = ell.rx > Math.hypot(calWidth, calHeight) * 0.75;
      const safeNames = Array.isArray(dso.names) ? dso.names : [];
      const primaryName =
        dso.label || extractPrimaryObjectIdentifier(safeNames) || formatTitleWithCatalogPriority(safeNames[0] || 'DSO');
      const shownName = oversize ? `${primaryName} (화각보다 큼)` : primaryName;
      const w = textW(shownName, 13);
      const h = 16 * fontScale;
      const off = Math.min(Math.max(ell.rx, ell.ry), 40 * fontScale) + 6 * fontScale;
      const { pixelx: cx, pixely: cy } = dso;
      const pos =
        place(
          [
            { x: cx + off, y: cy },
            { x: cx - off - w, y: cy },
            { x: cx - w / 2, y: cy - off - h / 2 },
            { x: cx - w / 2, y: cy + off + h / 2 },
            { x: cx + 8 * fontScale, y: cy - 14 * fontScale },
            { x: cx + 8 * fontScale, y: cy + 14 * fontScale },
          ],
          w,
          h
        ) ?? { textX: Math.max(2, Math.min(calWidth - w - 2, cx + off)), textY: cy, show: false };
      return { ...pos, shownName, primaryName };
    });

    const starLayout = namedStars.map((star) => {
      const name = star.names[0] || '';
      const isBright = star.vmag !== undefined && star.vmag < 4.0;
      const starRadius = (isBright ? 8 : 6) * fontScale;
      const w = name ? textW(name, isBright ? 13 : 12) + (star.vmag !== undefined ? 26 * fontScale : 0) : 0;
      const h = 16 * fontScale;
      const g = 6 * fontScale;
      return (
        place(
          [
            { x: star.pixelx + starRadius + g, y: star.pixely },
            { x: star.pixelx - starRadius - g - w, y: star.pixely },
            { x: star.pixelx - w / 2, y: star.pixely - starRadius - g - h / 2 },
            { x: star.pixelx - w / 2, y: star.pixely + starRadius + g + h / 2 },
          ],
          w,
          h
        ) ?? { textX: star.pixelx + starRadius + g, textY: star.pixely, show: false }
      );
    });
    return { dsoLayout, starLayout };
  }, [namedStars, dsos, fontScale, calWidth, calHeight, showConstellationLines, showGrid, celestialGrid, viewMode, data.matchedConstellations]);
  const starLabelLayout = labelLayout.starLayout;

  // Selectable targets in field (DSOs first, then named bright stars, or fallback from objects_in_field)
  const selectableTargets = React.useMemo<AstrometryAnnotationItem[]>(() => {
    const combined = [...dsos, ...namedStars.slice(0, 8)];
    if (combined.length > 0) return combined;

    const fallbackObj = extractPrimaryObjectIdentifier(
      [...(data.info?.objects_in_field || []), ...(data.info?.tags || [])],
      data.info?.original_filename,
      data.title
    );
    if (fallbackObj) {
      return [
        {
          type: /^(M\d+|C\d+|NGC|IC)/i.test(fallbackObj) ? 'dso' : 'bright',
          names: [fallbackObj],
          pixelx: calWidth / 2,
          pixely: calHeight / 2,
          radius: 24,
        },
      ];
    }
    if (stars.length > 0) return [stars[0]];
    return [];
  }, [dsos, stars, data.info, data.title, calWidth, calHeight]);

  const [selectedTarget, setSelectedTarget] = useState<AstrometryAnnotationItem | null>(null);
  const [isPhysicalCardOpen, setIsPhysicalCardOpen] = useState<boolean>(false);

  // Auto-select primary target when photo or selectableTargets change,
  // but keep the detail popover closed by default until the user clicks to open it
  useEffect(() => {
    if (selectableTargets.length > 0) {
      setSelectedTarget(selectableTargets[0]);
    } else {
      setSelectedTarget(null);
    }
    setIsPhysicalCardOpen(false);
  }, [data.jobId, selectableTargets]);

  const selectedPhysicalSummary = React.useMemo(() => {
    if (!selectedTarget) return null;
    return resolveCelestialPhysicalSummary(selectedTarget, cal);
  }, [selectedTarget, cal]);

  // Reset imgLoadError when switching viewMode or jobId
  useEffect(() => {
    setImgLoadError(false);
  }, [viewMode, data.jobId]);

  // Current image source based on viewMode
  const getImageSource = () => {
    const isLocalJob = String(data.jobId).startsWith('local_');
    if (isLocalJob) {
      // For vector, red_green, raw: show clean unannotated photo in background so our SVG overlay renders crisp circles
      if (stretchedUrl) return stretchedUrl;
      return data.rawImageUrl || data.imageUrl || '';
    }

    if (imgLoadError) {
      if (viewMode === 'raw' || viewMode === 'vector') {
        return `/api/astrometry/sky-image/${data.jobId}`;
      }
      return `https://nova.astrometry.net/annotated_display/${data.jobId}`;
    }
    if (viewMode === 'raw') {
      // Pure original unannotated photo without Astrometry labels
      return data.rawImageUrl || `/api/astrometry/image-proxy/${data.jobId}/original`;
    }
    if (viewMode === 'annotated') {
      // Official Astrometry labels overlay rendering
      return `/api/astrometry/image-proxy/${data.jobId}/annotated`;
    }
    if (viewMode === 'red_green') {
      // Catalog star detection match rendering (red/green)
      return `/api/astrometry/image-proxy/${data.jobId}/red_green`;
    }
    // 'vector' mode (별자리 정밀 오버레이):
    // Clean unannotated photo in background, so our custom overlay shines cleanly
    return data.rawImageUrl || `/api/astrometry/image-proxy/${data.jobId}/original`;
  };

  return (
    <div
      ref={containerRef}
      className={`relative isolate bg-slate-950 rounded-2xl border border-slate-800 overflow-hidden flex flex-col ${
        isFullscreen ? 'h-screen w-screen rounded-none z-50' : 'flex-1 min-h-0 h-full w-full z-10'
      }`}
    >
      {/* Top Controls Header Bar (Placed cleanly above the astrophoto) */}
      <div className="bg-slate-900/95 border-b border-slate-800 px-3 py-1.5 z-20 flex flex-wrap items-center justify-between gap-2 shrink-0">
        {/* Left: View Mode Tabs */}
        <div className="bg-slate-950/90 border border-slate-700/80 rounded-xl p-1 flex flex-wrap items-center gap-1 shadow-sm max-w-full">
          <button
            onClick={() => setViewMode('vector')}
            className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all flex items-center space-x-1.5 cursor-pointer ${
              viewMode === 'vector'
                ? 'bg-sky-500 text-white shadow-sm'
                : 'text-slate-300 hover:text-white hover:bg-slate-800'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>별자리 정밀 오버레이</span>
          </button>
          {!isLocalJob && (
            <button
              onClick={() => setViewMode('annotated')}
              className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all cursor-pointer ${
                viewMode === 'annotated'
                  ? 'bg-sky-500 text-white shadow-sm'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800'
              }`}
              title="Astrometry.net 공식 라벨 렌더링"
            >
              Astrometry 공식 라벨
            </button>
          )}
          <button
            onClick={() => setViewMode('red_green')}
            className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all cursor-pointer ${
              viewMode === 'red_green'
                ? 'bg-sky-500 text-white shadow-sm'
                : 'text-slate-300 hover:text-white hover:bg-slate-800'
            }`}
            title="항성 카탈로그 매칭 (적색/녹색)"
          >
            항성 검출 매칭
          </button>
          <button
            onClick={() => setViewMode('raw')}
            className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-all cursor-pointer ${
              viewMode === 'raw'
                ? 'bg-sky-500 text-white shadow-sm'
                : 'text-slate-300 hover:text-white hover:bg-slate-800'
            }`}
            title="라벨 없는 순수 원본 사진"
          >
            원본 사진
          </button>
        </div>

        {/* FITS 화면 스트레치 (선형 원본이 메모리에 있을 때만) */}
        {canRestretch && (
          <div className="bg-slate-950/90 border border-slate-700/80 rounded-xl p-1 flex flex-wrap items-center gap-1 shadow-sm max-w-full" title="FITS 원본의 밝기 늘이기(스트레치) 방식을 바꿉니다. 측정값에는 영향이 없습니다.">
            <span className="text-[11px] font-semibold text-slate-400 px-2 whitespace-nowrap">FITS 스트레치</span>
            {(Object.keys(FITS_STRETCH_LABELS) as FitsStretchMode[]).map((m) => (
              <button
                key={m}
                onClick={() => applyStretch(m)}
                className={`text-[11px] px-2 py-1 rounded-lg font-medium transition-all cursor-pointer ${
                  stretchMode === m ? 'bg-indigo-500 text-white' : 'text-slate-300 hover:text-white hover:bg-slate-800'
                }`}
              >
                {FITS_STRETCH_LABELS[m]}
              </button>
            ))}
          </div>
        )}

        {/* Center / Action: 천체사진 다시 분석 (로컬 분석 & Astrometry.net 분석) */}
        {(onReAnalyzeLocal || onReAnalyzeAstrometry) && (
          <div className="bg-slate-950/90 border border-slate-700/80 rounded-xl p-1 flex flex-wrap items-center gap-1 shadow-sm max-w-full">
            <span className="text-[11px] font-semibold text-slate-400 px-2 flex items-center gap-1 whitespace-nowrap">
              <RotateCcw className={`w-3.5 h-3.5 text-sky-400 ${isReAnalyzing ? 'animate-spin' : ''}`} />
              <span>천체사진 다시 분석</span>
            </span>
            {onReAnalyzeLocal && (
              <button
                type="button"
                onClick={onReAnalyzeLocal}
                disabled={isReAnalyzing}
                className={`text-xs px-3 py-1.5 rounded-lg font-bold transition-all flex items-center space-x-1.5 cursor-pointer whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
                  isLocalSolverActive
                    ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950 border border-emerald-400/60'
                    : 'bg-slate-800/90 hover:bg-emerald-950/80 text-emerald-300 hover:text-white border border-emerald-500/40 hover:border-emerald-400'
                }`}
                title="현재 천체사진을 브라우저 자체 계산(로컬 분석)으로 다시 플레이트 솔빙합니다"
              >
                <Cpu className={`w-3.5 h-3.5 ${reAnalyzingMode === 'local' ? 'animate-pulse text-white' : ''}`} />
                <span>{reAnalyzingMode === 'local' ? '로컬 분석 중...' : '로컬 분석'}</span>
              </button>
            )}
            {onReAnalyzeAstrometry && (
              <button
                type="button"
                onClick={onReAnalyzeAstrometry}
                disabled={isReAnalyzing}
                className={`text-xs px-3 py-1.5 rounded-lg font-bold transition-all flex items-center space-x-1.5 cursor-pointer whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
                  !isLocalSolverActive
                    ? 'bg-sky-500 hover:bg-sky-400 text-slate-950 border border-sky-400/60'
                    : 'bg-slate-800/90 hover:bg-indigo-950/80 text-indigo-300 hover:text-white border border-indigo-500/40 hover:border-indigo-400'
                }`}
                title="현재 천체사진을 nova.astrometry.net 서버로 다시 플레이트 솔빙 분석합니다"
              >
                <Globe className={`w-3.5 h-3.5 ${reAnalyzingMode === 'astrometry' ? 'animate-spin text-white' : ''}`} />
                <span>{reAnalyzingMode === 'astrometry' ? 'Astrometry 분석 중...' : 'Astrometry.net 분석'}</span>
              </button>
            )}
          </div>
        )}

        {/* Right: Physical Summary Popover Toggle + Quick Action Controls (+/- Zoom, Reset, Fullscreen) */}
        <div className="flex items-center gap-2">
          {selectedPhysicalSummary && (
            <button
              type="button"
              onClick={() => setIsPhysicalCardOpen((prev) => !prev)}
              className={`text-xs px-3 py-1.5 rounded-xl font-bold transition-all flex items-center space-x-1.5 border shadow-sm cursor-pointer ${
                isPhysicalCardOpen
                  ? 'bg-sky-500/25 text-sky-200 border-sky-400/70 ring-1 ring-sky-400/40'
                  : 'bg-slate-950/90 text-slate-300 hover:text-white border-slate-700/80 hover:bg-slate-800'
              }`}
              title="선택된 주요천체의 상세 정보(겉보기 등급, 크기, 거리) 팝오버 열기/닫기"
            >
              <Info className="w-3.5 h-3.5 text-sky-400" />
              <span>주요천체 상세</span>
              <span className="text-[11px] font-mono px-1.5 py-0.2 rounded bg-slate-900 text-sky-300 border border-sky-800/60 max-w-[130px] truncate">
                {selectedPhysicalSummary.displayName}
              </span>
            </button>
          )}

          <div className="bg-slate-950/90 border border-slate-700/80 rounded-xl p-1 flex flex-wrap items-center gap-1 shadow-sm max-w-full">
            <button
              onClick={() => handleZoom(0.25)}
              title="확대 (Zoom In) - 버튼 클릭으로만 조절"
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleZoom(-0.25)}
              title="축소 (Zoom Out) - 버튼 클릭으로만 조절"
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <button
              onClick={resetView}
              title="화면 맞춤 (Reset)"
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <div className="w-px h-4 bg-slate-700 mx-0.5" />
            <button
              onClick={toggleFullscreen}
              title={isFullscreen ? '전체화면 종료' : '전체화면 (Fullscreen)'}
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
            >
              {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>
      {viewMode === 'red_green' && (
        <div className="shrink-0 border-b border-slate-800 bg-slate-900/80 px-3.5 py-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-300">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-red-500" aria-hidden />
            {String(data.jobId).startsWith('local_') ? '브라우저가 찾은 별' : 'Astrometry 가 찾은 별'} {effectiveDetectedStars.length}개
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-green-500" aria-hidden />
            카탈로그와 맞춘 별 {stars.length}개
          </span>
        </div>
      )}

      {/* Top Popover Card: Selected Celestial Object (DSO / Star) Key Physical Quantities (겉보기 등급, 크기, 거리) */}
      {selectedPhysicalSummary && isPhysicalCardOpen && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="absolute top-16 right-3 z-30 w-[calc(100%-1.5rem)] sm:w-[430px] bg-slate-900/95 backdrop-blur-xl border border-sky-500/40 rounded-2xl p-3.5 shadow-2xl shadow-black/80 pointer-events-auto animate-in fade-in slide-in-from-top-2 duration-150"
        >
          {/* Popover Header: Target Title & Category Badge */}
          <div className="flex items-start justify-between gap-2 pb-2.5 border-b border-slate-800/90">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                    selectedPhysicalSummary.isDSO
                      ? 'bg-purple-950/80 text-purple-300 border-purple-700/60'
                      : 'bg-amber-950/80 text-amber-300 border-amber-700/60'
                  }`}
                >
                  {selectedPhysicalSummary.categoryBadge}
                </span>
                <span className="text-[10px] font-mono text-slate-400">
                  픽셀 {selectedPhysicalSummary.pixelCoords}
                </span>
              </div>
              <h4 className="text-sm sm:text-base font-extrabold text-white tracking-tight mt-1 truncate">
                {selectedPhysicalSummary.displayName}
              </h4>
              <p className="text-[11px] text-slate-300 truncate">
                {selectedPhysicalSummary.subtitleKo}
              </p>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => onSelectObject(selectedPhysicalSummary.rawTargetQuery)}
                className="text-[11px] px-2.5 py-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/40 font-semibold flex items-center gap-1 transition-colors cursor-pointer"
                title="CDS SIMBAD 실시간 데이터베이스 상세 조회"
              >
                <span>SIMBAD</span>
                <ExternalLink className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => setIsPhysicalCardOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                title="주요천체 상세 카드 닫기"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* 3-Column Physical Quantities Summary: 겉보기 등급, 크기, 거리 */}
          <div className="grid grid-cols-3 gap-2 mt-2.5">
            {/* 1. 겉보기 등급 (Apparent Magnitude) */}
            <div className="bg-slate-950/90 border border-slate-800/90 rounded-xl p-2.5 flex flex-col justify-between">
              <div className="flex items-center justify-between text-[11px] text-slate-400 font-medium">
                <span>겉보기 등급</span>
                <Star className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              </div>
              <div className="mt-1">
                <p className="text-sm font-extrabold font-mono text-amber-300 tracking-tight">
                  {selectedPhysicalSummary.apparentMagnitude}
                </p>
                <p className="text-[10px] text-slate-400 mt-0.5 line-clamp-1" title={selectedPhysicalSummary.apparentMagnitudeSub}>
                  {selectedPhysicalSummary.apparentMagnitudeSub}
                </p>
              </div>
            </div>

            {/* 2. 크기 / 시직경 (Size / Angular Size) */}
            <div className="bg-slate-950/90 border border-slate-800/90 rounded-xl p-2.5 flex flex-col justify-between">
              <div className="flex items-center justify-between text-[11px] text-slate-400 font-medium">
                <span>크기 (시직경)</span>
                <Ruler className="w-3.5 h-3.5 text-sky-400 shrink-0" />
              </div>
              <div className="mt-1">
                <p className="text-sm font-extrabold font-mono text-sky-300 tracking-tight truncate" title={selectedPhysicalSummary.sizeText}>
                  {selectedPhysicalSummary.sizeText}
                </p>
                <p className="text-[10px] text-slate-400 mt-0.5 line-clamp-1" title={selectedPhysicalSummary.sizeSub}>
                  {selectedPhysicalSummary.sizeSub}
                </p>
              </div>
            </div>

            {/* 3. 거리 (Distance) */}
            <div className="bg-slate-950/90 border border-slate-800/90 rounded-xl p-2.5 flex flex-col justify-between">
              <div className="flex items-center justify-between text-[11px] text-slate-400 font-medium">
                <span>거리</span>
                <Navigation className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
              </div>
              <div className="mt-1">
                <p className="text-sm font-extrabold font-mono text-indigo-300 tracking-tight truncate" title={selectedPhysicalSummary.distanceText}>
                  {selectedPhysicalSummary.distanceText}
                </p>
                <p className="text-[10px] text-slate-400 mt-0.5 line-clamp-1" title={selectedPhysicalSummary.distanceSub}>
                  {selectedPhysicalSummary.distanceSub}
                </p>
              </div>
            </div>
          </div>

          {/* Target Quick Selector Pills if multiple DSOs / Bright Stars are in field */}
          {selectableTargets.length > 1 && (
            <div className="mt-2.5 pt-2 border-t border-slate-800/80 flex items-center gap-1.5 overflow-x-auto scrollbar-none">
              <span className="text-[10px] text-slate-400 font-semibold shrink-0">천체 선택:</span>
              {selectableTargets.map((item, idx) => {
                const rawArr = Array.isArray(item.names) ? item.names : [];
                const label =
                  extractPrimaryObjectIdentifier(rawArr) ||
                  formatTitleWithCatalogPriority(rawArr[0] || `천체 #${idx + 1}`);
                const isCurrent = selectedTarget === item;
                return (
                  <button
                    key={`sel-target-${idx}`}
                    type="button"
                    onClick={() => setSelectedTarget(item)}
                    className={`text-[11px] px-2 py-0.5 rounded-lg font-medium whitespace-nowrap transition-all cursor-pointer border ${
                      isCurrent
                        ? 'bg-sky-500 text-white border-sky-400 font-bold shadow-sm'
                        : 'bg-slate-950/80 text-slate-300 hover:text-white border-slate-800 hover:border-slate-600'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Main Interactive Canvas Area (Zoom via +/- buttons only, no wheel) */}
      <div
        className="relative flex-1 min-h-0 w-full h-full overflow-hidden cursor-grab active:cursor-grabbing select-none [container-type:size]"
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
      >
        <div
          style={{
            transform: `translate(${translate.x}px, ${translate.y}px) scale(${scale})`,
            transformOrigin: 'center center',
            transition: isDragging ? 'none' : 'transform 0.08s ease-out',
          }}
          className="absolute inset-0 flex items-center justify-center p-2"
        >
          {/* Base Photograph */}
          <div className="relative inline-block">
            <img
              key={`${data.jobId}_${viewMode}_${stretchMode}`}
              ref={imgRef}
              src={getImageSource()}
              alt="Astrometry Astronomical Target"
              onLoad={handleImageLoaded}
              onError={() => {
                if (!imgLoadError) {
                  setImgLoadError(true);
                }
              }}
              className="max-h-[calc(100cqh-16px)] max-w-[calc(100cqw-16px)] w-auto h-auto object-contain block pointer-events-none rounded shadow-2xl"
            />

            {/* SVG Interactive Overlay Layer (When viewMode === 'vector' or 'red_green' on local) */}
            {(viewMode === 'vector' || (viewMode === 'red_green' && isLocalJob)) && (
              <svg
                className="absolute inset-0 w-full h-full pointer-events-auto"
                viewBox={`0 0 ${calWidth} ${calHeight}`}
                preserveAspectRatio="none"
                style={{ opacity: overlayOpacity }}
              >
                <defs>
                  {/* Dynamic glow filter based on selected overlay color */}
                  <filter id="celestial-glow" x="-20%" y="-20%" width="140%" height="140%">
                    <feDropShadow dx="0" dy="0" stdDeviation="3.5" floodColor={currentColorConfig.glowColor} floodOpacity="0.85" />
                  </filter>
                  <filter id="dso-glow" x="-30%" y="-30%" width="160%" height="160%">
                    <feGaussianBlur stdDeviation="4" result="blur" />
                    <feComposite in="SourceGraphic" in2="blur" operator="over" />
                  </filter>
                </defs>

                {/* Astrometry.net Simplexy Detected Stars Layer (Red Circles) */}
                {((viewMode === 'vector' && showDetectedCircles) || viewMode === 'red_green') && (
                  <g className="astrometry-detected-stars-red" opacity={viewMode === 'red_green' ? 0.95 : 0.88}>
                    {effectiveDetectedStars.map((ds, idx) => {
                      const detScaleX = data.imageWidth && data.imageWidth > 0 ? calWidth / data.imageWidth : 1;
                      const detScaleY = data.imageHeight && data.imageHeight > 0 ? calHeight / data.imageHeight : 1;
                      const sx = ds.x * detScaleX;
                      const sy = ds.y * detScaleY;
                      const r = Math.max(3.5 * fontScale, Math.min(13, (ds.radius || 2) * 2.2 * Math.min(detScaleX, detScaleY)));
                      const isHovered = hoveredDetectedStar?.idx === idx;
                      return (
                        <circle
                          key={`ds-circle-${idx}`}
                          cx={sx}
                          cy={sy}
                          r={r}
                          fill={isHovered ? 'rgba(239, 68, 68, 0.45)' : 'none'}
                          stroke="#ef4444"
                          strokeWidth={(isHovered ? 1.6 : 0.9) * fontScale}
                          className="cursor-pointer transition-all"
                          onMouseEnter={() => setHoveredDetectedStar({ ...ds, idx })}
                          onMouseLeave={() => setHoveredDetectedStar(null)}
                        />
                      );
                    })}
                  </g>
                )}

                {/* In red_green mode: Catalog Matched Stars Green Rings & Top Badge */}
                {viewMode === 'red_green' && (
                  <>
                    <g className="astrometry-matched-stars-green">
                      {stars.map((star, idx) => {
                        const r = Math.max(7, (star.radius || 9) * 1.35);
                        return (
                          <circle
                            key={`rg-cat-${idx}`}
                            cx={star.pixelx}
                            cy={star.pixely}
                            r={r}
                            fill="none"
                            stroke="#22c55e"
                            strokeWidth={1.1 * fontScale}
                          />
                        );
                      })}
                    </g>
                  </>
                )}

                {/* 0. 천구 좌표 격자 (적경·적위) */}
                {showGrid && celestialGrid.length > 0 && (
                  <g className="radec-grid" pointerEvents="none">
                    {celestialGrid.map((gl, gi) =>
                      gl.points.map((seg, si) => (
                        <polyline
                          key={`grid-${gi}-${si}`}
                          points={seg.map((p) => `${p.x},${p.y}`).join(' ')}
                          fill="none"
                          stroke={gl.kind === 'ra' ? '#8fd0ff' : '#c9c2ff'}
                          strokeOpacity={0.55}
                          strokeWidth={0.9 * fontScale}
                          strokeDasharray={`${2 * fontScale} ${4 * fontScale}`}
                          strokeLinecap="round"
                        />
                      ))
                    )}
                    {celestialGrid.map((gl, gi) => {
                      if (!gl.labelAt) return null;
                      // 좌표 숫자: 화면 기준 12px, 반투명 바탕으로 또렷하게
                      const fs = 12 * fontScale;
                      const w = labelWidth(gl.label, fontScale);
                      const h = fs + 7 * fontScale;
                      const { x, y } = gl.labelAt;
                      return (
                        <g key={`grid-label-${gi}`}>
                          <rect x={x} y={y} width={w} height={h} rx={3 * fontScale} fill="rgba(3,6,14,0.72)" />
                          <text
                            x={x + 4 * fontScale}
                            y={y + h - 5 * fontScale}
                            fill={gl.kind === 'ra' ? '#a9dcff' : '#d6d0ff'}
                            fontSize={fs}
                            fontFamily="var(--font-mono)"
                            fontWeight={500}
                          >
                            {gl.label}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                )}

                {/* 1. 별자리 선 — 가는 실선, 별 자리는 작은 틈 */}
                {showConstellationLines && (
                  <g className="constellation-lines" fill="none">
                    {constellationLines.map((line, idx) => {
                      // 선 끝을 별에서 조금 떼어 별빛을 가리지 않게
                      const dx = line.x2 - line.x1;
                      const dy = line.y2 - line.y1;
                      const len = Math.hypot(dx, dy) || 1;
                      const gap = Math.min(len / 3, 7 * fontScale);
                      const ux = (dx / len) * gap;
                      const uy = (dy / len) * gap;
                      return (
                        <line
                          key={`cline-${idx}`}
                          x1={line.x1 + ux}
                          y1={line.y1 + uy}
                          x2={line.x2 - ux}
                          y2={line.y2 - uy}
                          stroke={currentColorConfig.primary}
                          strokeOpacity={0.75}
                          strokeWidth={1.1 * fontScale}
                          strokeLinecap="round"
                        />
                      );
                    })}

                    {/* 사진에 걸친 별자리 이름: 왼쪽 위에 조용히 */}
                    {data.matchedConstellations.map((c, i) => (
                      <text
                        key={`cname-${c.code}-${i}`}
                        x={14 * fontScale}
                        y={(24 + i * 19) * fontScale}
                        fill={currentColorConfig.badgeText}
                        fontSize={i === 0 ? 14 * fontScale : 12 * fontScale}
                        fontWeight={i === 0 ? 700 : 500}
                        fillOpacity={i === 0 ? 1 : 0.8}
                        strokeWidth={3 * fontScale}
                        {...haloText}
                      >
                        {c.nameKo} <tspan fillOpacity={0.7} fontWeight={400}>{c.nameEn}</tspan>
                      </text>
                    ))}
                  </g>
                )}

                {/* 2. Deep Sky Objects (Messier, NGC, IC) */}
                {showDSO && (
                  <g className="dsos">
                    {dsos.map((dso, idx) => {
                      // 크기는 사진 픽셀 단위 그대로 (글자 크기 배율 fontScale 을 곱하면 큰 사진에서 2.5배까지 커졌다)
                      const ell = dso.ellipse ?? {
                        rx: Math.max(10, dso.radius || 18),
                        ry: Math.max(10, dso.radius || 18),
                        angleDeg: 0,
                      };
                      const diag = Math.hypot(calWidth, calHeight);
                      const oversize = ell.rx > diag * 0.75;
                      const safeNames = Array.isArray(dso.names) ? dso.names : [];
                      const lay = labelLayout.dsoLayout[idx];
                      const shownName = lay.shownName;
                      const primaryName = lay.primaryName;
                      const tick = 4 * fontScale;
                      const textX = lay.textX;
                      const textY = lay.textY;

                      return (
                        <g
                          key={`dso-${idx}`}
                          className="cursor-pointer group"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedTarget(dso);
                            setIsPhysicalCardOpen(true);
                          }}
                          onDoubleClick={() => onSelectObject(primaryName)}
                          onMouseEnter={() => setHoveredAnnotation(dso)}
                          onMouseLeave={() => setHoveredAnnotation(null)}
                        >
                          {/* 카탈로그 크기·모양(장축·단축·방향) 그대로의 가는 점선 타원 */}
                          <ellipse
                            cx={dso.pixelx}
                            cy={dso.pixely}
                            rx={ell.rx}
                            ry={ell.ry}
                            transform={`rotate(${ell.angleDeg} ${dso.pixelx} ${dso.pixely})`}
                            fill="none"
                            stroke={currentColorConfig.dsoStroke}
                            strokeOpacity={0.85}
                            strokeWidth={1.1 * fontScale}
                            strokeDasharray={`${5 * fontScale} ${4 * fontScale}`}
                          />
                          {/* 마우스로 고르기 쉽게 보이지 않는 넓은 테두리 */}
                          <ellipse
                            cx={dso.pixelx}
                            cy={dso.pixely}
                            rx={ell.rx}
                            ry={ell.ry}
                            transform={`rotate(${ell.angleDeg} ${dso.pixelx} ${dso.pixely})`}
                            fill="none"
                            stroke="transparent"
                            strokeWidth={10 * fontScale}
                            pointerEvents="stroke"
                          />
                          {/* 중심: 작은 + */}
                          <line x1={dso.pixelx - tick} y1={dso.pixely} x2={dso.pixelx + tick} y2={dso.pixely} stroke={currentColorConfig.dsoCross} strokeOpacity={0.9} strokeWidth={1 * fontScale} />
                          <line x1={dso.pixelx} y1={dso.pixely - tick} x2={dso.pixelx} y2={dso.pixely + tick} stroke={currentColorConfig.dsoCross} strokeOpacity={0.9} strokeWidth={1 * fontScale} />

                          {(lay.show || hoveredAnnotation === dso) && (
                          <text
                            x={textX}
                            y={textY + 4.5 * fontScale}
                            fill={currentColorConfig.dsoText}
                            fontSize={13 * fontScale}
                            fontWeight={600}
                            strokeWidth={3 * fontScale}
                            {...haloText}
                          >
                            {shownName}
                          </text>
                          )}
                        </g>
                      );
                    })}
                  </g>
                )}

                {/* 3. Star Labels & Target Markers (고유 이름 별 + 밝은 카탈로그 별 번호) */}
                {showStarLabels && (
                  <g className="stars">
                    {namedStars.map((star, idx) => {
                      const name = star.names[0] || '';
                      const isBright = star.vmag !== undefined && star.vmag < 4.0;
                      const starRadius = (isBright ? 8 : 6) * fontScale;
                      const textWidth = name ? name.length * 7 * fontScale + (star.vmag !== undefined ? 26 * fontScale : 0) : 0;
                      const textHeight = 16 * fontScale;
                      const layout = starLabelLayout[idx];
                      const textX = layout?.textX ?? star.pixelx + starRadius + 6 * fontScale;
                      const textY = layout?.textY ?? star.pixely;
                      // 다른 라벨과 겹치는 자리뿐이면 이름은 마우스를 올렸을 때만
                      const labelVisible = (layout?.show ?? true) || hoveredAnnotation === star;

                      return (
                        <g
                          key={`star-${idx}`}
                          className="cursor-pointer group"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedTarget(star);
                            setIsPhysicalCardOpen(true);
                          }}
                          onDoubleClick={() => onSelectObject(name)}
                          onMouseEnter={() => setHoveredAnnotation(star)}
                          onMouseLeave={() => setHoveredAnnotation(null)}
                        >
                          {/* 별 표시: 가는 원 (가운데는 비워 별빛을 가리지 않음) */}
                          <circle
                            cx={star.pixelx}
                            cy={star.pixely}
                            r={starRadius}
                            fill="none"
                            stroke={currentColorConfig.starReticle}
                            strokeOpacity={0.9}
                            strokeWidth={(isBright ? 1.3 : 1) * fontScale}
                          />
                          <circle cx={star.pixelx} cy={star.pixely} r={starRadius + 5 * fontScale} fill="transparent" />

                          {name && labelVisible && (!name.startsWith('검출 항성') || hoveredAnnotation === star) && (
                            <text
                              x={textX}
                              y={textY + 4 * fontScale}
                              fill={currentColorConfig.starText}
                              fontSize={(isBright ? 13 : 12) * fontScale}
                              fontWeight={isBright ? 700 : 500}
                              strokeWidth={3 * fontScale}
                              {...haloText}
                            >
                              {name}
                              {star.vmag !== undefined && (
                                <tspan fillOpacity={0.65} fontWeight={400} fontSize={10.5 * fontScale} dx={4 * fontScale}>
                                  {star.vmag.toFixed(1)}
                                </tspan>
                              )}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </g>
                )}

                {/* 4. Center Crosshair & Celestial Orientation Compass */}
                {showCenterFov && cal && (
                  <g className="center-fov">
                    {/* 사진 중심: 가는 십자 (가운데 비움) */}
                    <g transform={`translate(${calWidth / 2}, ${calHeight / 2})`} stroke={currentColorConfig.primary} strokeWidth={1 * fontScale} strokeOpacity={0.9}>
                      <line x1={-18 * fontScale} y1="0" x2={-6 * fontScale} y2="0" />
                      <line x1={6 * fontScale} y1="0" x2={18 * fontScale} y2="0" />
                      <line x1="0" y1={-18 * fontScale} x2="0" y2={-6 * fontScale} />
                      <line x1="0" y1={6 * fontScale} x2="0" y2={18 * fontScale} />
                      <text x={10 * fontScale} y={-10 * fontScale} stroke="none" fill={currentColorConfig.starText} fontSize={11 * fontScale}>
                        <tspan {...haloText} strokeWidth={3 * fontScale}>중심</tspan>
                      </text>
                    </g>

                    {/* Celestial North / East Compass Reticle
                        (WCS 에서 직접 계산: rotate(orientation) 은 JPEG orientation 부호/패리티를 반영하지 못해 방향이 뒤집혔음) */}
                    {(() => {
                      const { north, east } = getNorthEastPixelVectors(orientation, cal?.parity ?? 1);
                      const L = 28 * fontScale;
                      const LE = 26 * fontScale;
                      const head = (v: { x: number; y: number }, len: number) => {
                        const tipX = v.x * (len + 5 * fontScale);
                        const tipY = v.y * (len + 5 * fontScale);
                        const baseX = v.x * (len - 4 * fontScale);
                        const baseY = v.y * (len - 4 * fontScale);
                        const px = -v.y * 4 * fontScale;
                        const py = v.x * 4 * fontScale;
                        return `${tipX},${tipY} ${baseX + px},${baseY + py} ${baseX - px},${baseY - py}`;
                      };
                      return (
                        <g
                          transform={`translate(${calWidth - 52 * fontScale}, ${52 * fontScale})`}
                          className="cursor-default"
                        >
                          <circle r={36 * fontScale} fill="rgba(3,6,14,0.55)" stroke="rgba(255,255,255,0.25)" strokeWidth={1 * fontScale} />
                          {/* North Arrow */}
                          <line x1="0" y1="0" x2={north.x * L} y2={north.y * L} stroke="#8fd0ff" strokeWidth={1.4 * fontScale} />
                          <polygon points={head(north, L)} fill="#8fd0ff" />
                          <text x={north.x * (L + 12 * fontScale)} y={north.y * (L + 12 * fontScale) + 4 * fontScale} fill="#8fd0ff" fontSize={12 * fontScale} fontWeight={600} textAnchor="middle">
                            N
                          </text>
                          {/* East Arrow */}
                          <line x1="0" y1="0" x2={east.x * LE} y2={east.y * LE} stroke="#f2b54a" strokeWidth={1.2 * fontScale} />
                          <polygon points={head(east, LE)} fill="#f2b54a" />
                          <text x={east.x * (LE + 12 * fontScale)} y={east.y * (LE + 12 * fontScale) + 4 * fontScale} fill="#f2b54a" fontSize={12 * fontScale} fontWeight={600} textAnchor="middle">
                            E
                          </text>
                          <circle r={1.8 * fontScale} fill="#ffffff" />
                        </g>
                      );
                    })()}
                  </g>
                )}
              </svg>
            )}
          </div>
        </div>

        {/* Floating Tooltip when hovering an object */}
        {hoveredAnnotation && (
          <div className="absolute bottom-4 left-4 z-20 bg-slate-900/95 border border-sky-500/40 rounded-xl p-3 shadow-xl backdrop-blur-md max-w-xs animate-in fade-in">
            <div className="flex items-center justify-between space-x-2">
              <span className="text-xs uppercase font-bold text-sky-400">
                {hoveredAnnotation.type === 'bright' ? '항성 (Star)' : '심우주 천체 (DSO)'}
              </span>
              <span className="text-[10px] text-slate-400">클릭하여 실시간 SIMBAD 조회</span>
            </div>
            <p className="text-sm font-semibold text-white mt-0.5">
              {hoveredAnnotation.names?.join(', ') || 'Unnamed'}
            </p>
            <div className="text-xs text-slate-300 mt-1 flex items-center space-x-3">
              {hoveredAnnotation.vmag !== undefined && (
                <span>등급: <strong className="text-sky-300">{hoveredAnnotation.vmag.toFixed(2)}m</strong></span>
              )}
              {hoveredAnnotation.measuredMag !== undefined && (
                <span>측정: <strong className="text-emerald-300">{hoveredAnnotation.measuredMag.toFixed(2)}m</strong></span>
              )}
              <span>픽셀: ({Math.round(hoveredAnnotation.pixelx)}, {Math.round(hoveredAnnotation.pixely)})</span>
            </div>
          </div>
        )}

        {/* Floating Tooltip when hovering a detected star (Simplexy / Nebula Pipeline red circle) */}
        {hoveredDetectedStar && !hoveredAnnotation && (
          <div className="absolute bottom-4 left-4 z-20 bg-slate-900/95 border border-red-500/60 rounded-xl p-3 shadow-2xl backdrop-blur-md max-w-xs animate-in fade-in">
            <div className="flex items-center justify-between space-x-2">
              <span className="text-xs uppercase font-bold text-red-400 flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />
                {isLocalJob ? '정제된 점상 항성' : 'Astrometry 검출 항성'} #{hoveredDetectedStar.idx + 1}
              </span>
              <span className="text-[10px] text-emerald-300 font-mono bg-emerald-950/70 px-1.5 py-0.5 rounded border border-emerald-800/60">
                Top-Hat + 2차 모멘트 검증
              </span>
            </div>
            <div className="text-xs text-slate-200 mt-1.5 space-y-1 font-mono">
              <div className="flex justify-between gap-4">
                <span className="text-slate-400">서브픽셀 좌표:</span>
                <span className="text-white font-bold">
                  X={hoveredDetectedStar.x.toFixed(1)}, Y={hoveredDetectedStar.y.toFixed(1)}
                </span>
              </div>
              {hoveredDetectedStar.calMag !== undefined && (
                <div className="flex justify-between gap-4">
                  <span className="text-slate-400">보정 등급 (측광 영점):</span>
                  <span className="text-emerald-300 font-bold">{hoveredDetectedStar.calMag.toFixed(2)}m</span>
                </div>
              )}
              {hoveredDetectedStar.hfd !== undefined && (
                <div className="flex justify-between gap-4">
                  <span className="text-slate-400">HFD / 조리개 SNR:</span>
                  <span className="text-sky-300 font-bold">
                    {hoveredDetectedStar.hfd.toFixed(2)} px / {hoveredDetectedStar.apertureSnr?.toFixed(0) ?? '—'}
                  </span>
                </div>
              )}
              {hoveredDetectedStar.saturated && (
                <div className="text-rose-300 font-bold">포화된 별 — 측광·HFD 분석에서 제외</div>
              )}
              {hoveredDetectedStar.instMag !== undefined && hoveredDetectedStar.calMag === undefined && (
                <div className="flex justify-between gap-4">
                  <span className="text-slate-400">상대 밝기 순위 등급 / 광량:</span>
                  <span className="text-amber-300 font-bold">
                    {hoveredDetectedStar.instMag.toFixed(1)}m ({Math.round(hoveredDetectedStar.flux)} ADU)
                  </span>
                </div>
              )}
              <div className="flex justify-between gap-4">
                <span className="text-slate-400">반치폭 (FWHM):</span>
                <span className="text-sky-300 font-bold">
                  {(hoveredDetectedStar.fwhm ?? 2.8).toFixed(2)} px
                </span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-slate-400">진원도(a/b) / 비원형도(e):</span>
                <span className="text-emerald-300 font-bold">
                  {(hoveredDetectedStar.axisRatio ?? 1.08).toFixed(2)} / {(hoveredDetectedStar.ellipticity ?? 0.07).toFixed(2)}
                </span>
              </div>
              {hoveredDetectedStar.snr !== undefined && (
                <div className="flex justify-between gap-4">
                  <span className="text-slate-400">국소 SNR (Peak/σ_local):</span>
                  <span className="text-indigo-300 font-bold">{hoveredDetectedStar.snr.toFixed(1)}σ</span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Live Coordinate Inspector Overlay (Bottom Right) */}
        {mousePos && (
          <div className="absolute bottom-4 right-4 z-20 bg-slate-900/80 backdrop-blur-md border border-slate-700/80 rounded-lg px-2.5 py-1 text-[11px] font-mono text-slate-300 pointer-events-none">
            Pixel: ({mousePos.x}, {mousePos.y}) | Zoom: {(scale * 100).toFixed(0)}%
          </div>
        )}
      </div>

      {/* Bottom Layer Controls Toolbar (Only active in 'vector' viewMode) */}
      {viewMode === 'vector' && (
        <div className="shrink-0 bg-slate-900/95 border-t border-slate-800 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300 z-10">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-semibold text-slate-400 flex items-center gap-1">
              <Layers className="w-3.5 h-3.5 text-sky-400" />
              레이어:
            </span>

            <button
              onClick={() => setShowDSO(!showDSO)}
              className={`px-2.5 py-1 rounded transition-colors flex items-center space-x-1.5 ${
                showDSO
                  ? `${currentColorConfig.activeClass} shadow-sm`
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <span
                className="w-2 h-2 rounded-full inline-block"
                style={{ backgroundColor: showDSO ? currentColorConfig.dsoStroke : '#64748b' }}
              />
              <span>심우주 천체 DSO ({dsos.length})</span>
            </button>

            <button
              onClick={() => setShowConstellationLines(!showConstellationLines)}
              className={`px-2.5 py-1 rounded transition-colors flex items-center space-x-1 ${
                showConstellationLines
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Sparkles className="w-3 h-3" />
              <span>별자리 선 ({constellationLines.length})</span>
            </button>

            <button
              onClick={() => setShowStarLabels(!showStarLabels)}
              className={`px-2.5 py-1 rounded transition-colors flex items-center space-x-1 ${
                showStarLabels
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <span>항성 라벨 ({namedStars.length})</span>
            </button>

            <button
              onClick={toggleGrid}
              title="적경(파랑)·적위(보라) 좌표선"
              className={`px-2.5 py-1 rounded transition-colors flex items-center space-x-1 ${
                showGrid
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Grid3x3 className="w-3 h-3" />
              <span>천구 좌표 격자</span>
            </button>

            <button
              onClick={() => setShowCenterFov(!showCenterFov)}
              className={`px-2.5 py-1 rounded transition-colors flex items-center space-x-1 ${
                showCenterFov
                  ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Compass className="w-3 h-3" />
              <span>방위각 &amp; 화각 중심</span>
            </button>
          </div>

          {/* Right Group: Overlay Color Selector (Left of Opacity) + Opacity slider */}
          <div className="flex flex-wrap items-center gap-3">
            {/* Overlay Color Selector (Left of Opacity) */}
            <div className="flex items-center space-x-1.5">
              <span className="text-[11px] text-slate-400 font-medium whitespace-nowrap">오버레이 색:</span>
              <div className="flex items-center space-x-1 bg-slate-950/80 p-0.5 rounded-lg border border-slate-700/80">
                {(['red', 'yellow', 'green', 'white'] as OverlayColor[]).map((cKey) => {
                  const c = OVERLAY_COLORS[cKey];
                  const isSelected = overlayColor === cKey;
                  return (
                    <button
                      key={cKey}
                      type="button"
                      onClick={() => handleSelectOverlayColor(cKey)}
                      title={`오버레이 색상: ${c.label} (${isSelected ? '현재 선택됨' : '선택'})`}
                      className={`px-2 py-0.5 rounded-md text-[11px] flex items-center space-x-1 transition-all border ${
                        isSelected
                          ? `${c.activeClass} shadow-sm`
                          : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800'
                      }`}
                    >
                      <span
                        className="w-2.5 h-2.5 rounded-full inline-block shadow-sm"
                        style={{
                          backgroundColor: c.dotColor,
                          boxShadow: isSelected ? `0 0 6px ${c.dotColor}` : 'none',
                        }}
                      />
                      <span>{c.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="w-px h-4 bg-slate-700 hidden sm:block" />

            {/* Opacity slider */}
            <div className="flex items-center space-x-2">
              <span className="text-[11px] text-slate-400 whitespace-nowrap">투명도:</span>
              <input
                type="range"
                min="0.1"
                max="1"
                step="0.05"
                value={overlayOpacity}
                onChange={(e) => setOverlayOpacity(parseFloat(e.target.value))}
                className="w-20 h-1.5 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-sky-400"
              />
              <span className="font-mono text-[11px] text-slate-300 w-8">
                {(overlayOpacity * 100).toFixed(0)}%
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
