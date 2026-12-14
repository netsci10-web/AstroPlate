/** TAN-SIP 왜곡 계수 (처리 영상 0-기준 픽셀 좌표 기준) */
export interface SipDistortion {
  order: number;
  /** 기준 픽셀 (0-기준, 처리 영상) */
  crpix: [number, number];
  /** 기준 픽셀의 하늘 좌표 (도) */
  crval: [number, number];
  /** CD 행렬 (도/픽셀) */
  cd: [[number, number], [number, number]];
  /** [p, q, 계수] 목록, 2 ≤ p+q ≤ order */
  a: [number, number, number][];
  b: [number, number, number][];
  /** SIP 적용 후 / 상사변환 TAN 만 썼을 때의 위치 잔차 RMS (px) */
  rmsPx: number;
  tanRmsPx: number;
}

export interface AstrometryCalibration {
  ra: number; // Center RA in degrees (0..360)
  dec: number; // Center Dec in degrees (-90..+90)
  radius: number; // Field radius in degrees
  pixscale: number; // Pixel scale in arcsec/pixel
  /**
   * nova.astrometry.net API 와 같은 값의 방위각(도).
   * 주의: JPEG/PNG 영상에서 이 값은 nova 화면 문구("Up is θ° E of N")와 달리
   * 실제로는 '영상 위쪽이 북쪽에서 서쪽으로 θ°' 를 뜻한다 (net/models.py 의 JPEG 상하 반전 처리 때문).
   * 실제 '북→동' 위치각 = (360 − θ) mod 360 → getUpPositionAngleEastOfNorth() 사용.
   */
  orientation: number;
  parity: number; // +1: 정상(하늘을 안에서 본 모습, 북쪽 위일 때 동쪽이 왼쪽), -1: 좌우 반전 영상
  width_arcsec?: number;
  height_arcsec?: number;
  /**
   * 브라우저 솔버는 긴 변을 1280px 로 줄여 처리하므로 pixscale·width/height 는 처리 영상 기준이다.
   * 원본 사진 해상도 기준 값은 아래 필드에 기록한다 (원본 = 처리 영상과 같으면 생략 가능).
   */
  source_width?: number;
  source_height?: number;
  source_pixscale?: number;
  /** 렌즈 왜곡 다항식 (일치 별이 충분하고 잔차가 의미 있게 줄 때만) */
  sip?: SipDistortion;
}

export interface AstrometryAnnotationItem {
  type: string; // 'bright', 'ngc', 'ic', 'messier', 'hd', etc.
  names: string[];
  pixelx: number;
  pixely: number;
  radius?: number;
  vmag?: number;
  /** 사진에서 잰 보정 등급 (측광 영점 적용, ASTAP 방식) */
  measuredMag?: number;
  /** 화면에 보일 이름 (예: 'NGC 1893 Y자 성단') */
  label?: string;
  /** 카탈로그 크기·모양 (픽셀): rx = 장반경, ry = 단반경, angleDeg = 장축 방향 (영상 x축에서 시계방향) */
  ellipse?: { rx: number; ry: number; angleDeg: number };
}

export interface AstrometryJobInfo {
  status: string;
  objects_in_field: string[];
  machine_tags: string[];
  tags: string[];
  original_filename?: string;
  calibration?: AstrometryCalibration;
}

export interface DetectedStarItem {
  x: number;
  y: number;
  flux: number;
  peak?: number;
  radius: number;
  instMag?: number;
  fwhm?: number;
  ellipticity?: number;
  axisRatio?: number;
  snr?: number;
  /** 조리개 측광으로 잰 HFD (솔버 좌표 px) */
  hfd?: number;
  /** 조리개 측광 SNR (CCD 식) */
  apertureSnr?: number;
  saturated?: boolean;
  /** 측광 영점을 적용한 등급 (선형 FITS 일 때만) */
  calMag?: number;
}

export interface NebulaPipelineTelemetry {
  hotPixelsRemoved: number;
  topHatKernelRadiusPx: number;
  meanNebulaSuppressed: number;
  meshGridSize: string;
  medianSkyBg: number;
  medianLocalSigma: number;
  dogSigma1: number;
  dogSigma2: number;
  rawConnectedComponents: number;
  rejectedFwhmBlobs: number;
  rejectedElongatedFilaments: number;
  verifiedPointStars: number;
  quadBuildingTopK: number;
  meanStarFwhmPx: number;
  meanStarAxisRatio: number;
  executionTimeMs: number;
}

export interface DualIndexComparisonTelemetry {
  selectedCatalog: 'Tycho-2' | 'Gaia DR3';
  fovClass: 'wide_field' | 'deep_sky';
  matchedIndexSeries: string;
  // 아래 수치는 모두 실제 측정값이며, 해당 인덱스를 평가하지 않았으면 null
  tycho2Inliers: number | null;
  tycho2RmsPx: number | null;
  tycho2LogOdds: number | null;
  tycho2PoolCount: number | null;
  gaiaDr3Inliers: number | null;
  gaiaDr3RmsPx: number | null;
  gaiaDr3LogOdds: number | null;
  gaiaDr3PoolCount: number | null;
  localIndexFilesLoaded: string[];
  initialPatternStars?: number;
  verificationThresholdStars?: number;
  distortionModelTargetStars?: number;
  /** 채택 기준 log-odds (astrometry.net 기본값 ln(1e9) ≈ 20.72) */
  logOddsThreshold?: number;
  /** 솔빙 근거: 'blind' = 이번 실행에서 검증, 'previous_calibration' = 이전 솔빙 결과(WCS) 재사용 */
  solveSource?: 'blind' | 'hinted_field' | 'live_vizier' | 'nova_assist' | 'previous_calibration';
  solvingGrade?: 'high_precision_sip' | 'verified_standard' | 'sparse_field';
  magnitudeCutoffDesc?: string;
}

export interface SolvedAstroData {
  jobId: number | string;
  solverType?: 'local' | 'astrometry';
  title?: string;
  imageUrl: string;
  rawImageUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
  calibration: AstrometryCalibration;
  annotations: AstrometryAnnotationItem[];
  info: AstrometryJobInfo;
  matchedConstellations: ConstellationMatch[];
  detectedStars?: DetectedStarItem[];
  dualIndexTelemetry?: DualIndexComparisonTelemetry;
  nebulaPipelineTelemetry?: NebulaPipelineTelemetry;
  /** 영상 품질·측광 (HFD·틸트·상면만곡, 영점·한계등급·SQM) */
  imageQuality?: ImageQualitySummary;
}

export type ImageQualitySummary = Omit<import('../utils/imageQuality').ImageQualityReport, 'perStar'>;

export interface ConstellationMatch {
  code: string; // e.g. "Cas"
  nameKo: string; // "카시오페이아자리"
  nameEn: string; // "Cassiopeia"
  genitive: string; // "Cassiopeiae"
  family: string; // "Perseus family"
  brightestStar: string; // "Shedar (α Cas)"
  isPrimary: boolean;
  starsCountInField: number;
}

export interface ConstellationDefinition {
  code: string;
  nameEn: string;
  nameKo: string;
  raCenter: number; // in hours (0..24)
  decCenter: number; // in degrees
  lines: [string, string][]; // Pairs of star identifiers or Bayer letters e.g. ['alpha', 'beta']
  stars: {
    bayer: string;
    greek: string;
    flamsteed?: number;
    name?: string;
    ra: number; // degrees
    dec: number; // degrees
    mag: number;
  }[];
}

export interface SimbadObjectData {
  query: string;
  standardName: string;
  objectType: string;
  objectTypeDescKo?: string | null;
  coordinatesHMS: string | null;
  raDeg: number | null;
  decDeg: number | null;
  vMag: number | null;
  bMag?: number | null;
  gMag?: number | null;
  jMag?: number | null;
  spectralType?: string | null;
  parallaxMas?: number | null;
  radialVelocityKms?: number | null;
  properMotionMasYr?: number | null;
  source: string;
}

export interface AnalysisHistoryItem {
  id: string;
  jobId: number | string;
  title: string;
  imageUrl: string;
  rawImageUrl?: string;
  timestamp: number;
  raDeg: number;
  decDeg: number;
  radiusDeg: number;
  primaryConstellationKo: string;
  primaryConstellationCode: string;
  starsCount: number;
  dsosCount: number;
  objects?: string[];
  solvedData?: SolvedAstroData;
}

