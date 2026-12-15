/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  Telescope,
  Sparkles,
  Database,
  Upload,
  Globe,
  Compass,
  AlertCircle,
  Loader2,
  ExternalLink,
  Layers,
  Clock,
  Plus,
  Camera,
  Activity,
  RotateCcw,
  Cpu,
} from 'lucide-react';
import { Navbar, GlobalAppTheme } from './components/Navbar';
import { StarPhotoViewer } from './components/StarPhotoViewer';
import { CelestialStarChart } from './components/CelestialStarChart';
import { preloadHipsAllsky } from './utils/hipsSky';
import { loadChartStarCatalog } from './utils/chartStarCatalog';
import { AstroTelemetryPanel } from './components/AstroTelemetryPanel';
import { SimbadInspectorModal } from './components/SimbadInspectorModal';
import { UploadPlateSolveModal } from './components/UploadPlateSolveModal';
import { MyAccountJobsDrawer } from './components/MyAccountJobsDrawer';
import { DualIndexCatalogModal } from './components/DualIndexCatalogModal';
import { EmptyState } from './components/EmptyState';
import { SolvedAstroData, AnalysisHistoryItem } from './types/astronomy';
import {
  identifyConstellations,
  getConstellationObjectTitle,
  formatTitleWithCatalogPriority,
  extractPrimaryObjectIdentifier,
} from './utils/constellations';
import { simbadHomeUrl } from './utils/simbadLinks';
import { degToRA_HMS, degToDec_DMS } from './utils/coordinateMath';
import { SAMPLE_SOLVED_JOBS } from './data/sampleShowcase';
import {
  extractStarsImage2XY,
  verifyAndSnapAnnotationsToDetectedStars,
  solvePlateLocallyInBrowser,
} from './utils/localPlateSolver';
import { buildDualIndexTelemetryForCalibration, ensureLocalIndexesLoaded } from './utils/dualIndexCatalog';
import {
  getRememberedAccountJobs,
  rememberAccountJob,
  deleteRememberedAccountJob,
  clearAllRememberedAccountJobs,
  getDeletedJobIds,
  isJobDeleted,
} from './utils/accountJobs';
import {
  IDB_PREFIX,
  clearJobImages,
  clearJobRecords,
  deleteJobImages,
  deleteJobRecord,
  getAllJobRecords,
  getJobImage,
  isStoragePersisted,
  putJobRecords,
  getOriginalFile,
  idbRef,
  putJobImage,
  resolveIdbUrl,
} from './utils/jobImageStore';

const STORAGE_KEY = 'astroplate_account_jobs';
const LEGACY_STORAGE_KEY = 'astroplate_user_history';
const THEME_STORAGE_KEY = 'astroplate_global_theme';

// ─── 작업 기록 저장: 사진은 IndexedDB, 기록(글자)만 localStorage ─────────────────
const isLocalImage = (u: unknown): u is string => typeof u === 'string' && (u.startsWith('data:') || u.startsWith('blob:'));

/** localStorage 에 넣을 가벼운 기록: data:·blob: 사진 주소를 'idb:작업번호:종류' 표시로 바꾼다 */
function toStorableHistory(items: AnalysisHistoryItem[]): AnalysisHistoryItem[] {
  return items.map((it) => {
    const id = it.jobId;
    const ann = (u: unknown) => (isLocalImage(u) ? idbRef(id, 'annotated') : u);
    const raw = (u: unknown) => (isLocalImage(u) ? idbRef(id, 'raw') : u);
    const sd = it.solvedData
      ? { ...it.solvedData, imageUrl: ann(it.solvedData.imageUrl) as string, rawImageUrl: raw(it.solvedData.rawImageUrl) as string }
      : it.solvedData;
    return { ...it, imageUrl: ann(it.imageUrl) as string, rawImageUrl: raw(it.rawImageUrl) as string, solvedData: sd };
  });
}

/**
 * 기록 저장.
 * - 원본: 사진과 같은 보관함(IndexedDB 'job_records')에 기록 전체를 넣는다. 크기 제한에 걸려 덜어 내는 일이 없다.
 * - 빠른 목록용 사본: localStorage. 가득 차면 세부 분석값만 뺀 가벼운 목록을 두고, 기록 자체는 절대 지우지 않는다.
 * 기록은 '초기화' 또는 그 작업의 '삭제'를 눌렀을 때만 지워진다.
 */
function persistHistory(items: AnalysisHistoryItem[]): void {
  const list = toStorableHistory(items);
  void putJobRecords(list);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    return;
  } catch {}
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.map((x) => ({ ...x, solvedData: undefined }))));
  } catch {
    // 사본을 못 써도 보관함 원본은 남아 있다
  }
}

function sortHistory(items: AnalysisHistoryItem[]): AnalysisHistoryItem[] {
  return [...items].sort((a, b) => {
    const timeA = typeof a.timestamp === 'number' && !isNaN(a.timestamp) ? a.timestamp : 0;
    const timeB = typeof b.timestamp === 'number' && !isNaN(b.timestamp) ? b.timestamp : 0;
    if (timeB !== timeA) return timeB - timeA;
    const numA = Number(String(a.jobId).replace(/\D/g, '')) || 0;
    const numB = Number(String(b.jobId).replace(/\D/g, '')) || 0;
    return numB - numA;
  });
}

/** 기록의 사진(data:·blob:)을 보관함에 넣는다. 이미 있는 blob: 은 건너뜀 */
async function storeHistoryImages(it: AnalysisHistoryItem): Promise<void> {
  const pairs: [ 'raw' | 'annotated', unknown][] = [
    ['raw', it.rawImageUrl ?? it.solvedData?.rawImageUrl],
    ['annotated', it.imageUrl ?? it.solvedData?.imageUrl],
  ];
  for (const [kind, u] of pairs) {
    if (!isLocalImage(u)) continue;
    if (u.startsWith('blob:') && (await getJobImage(it.jobId, kind))) continue;
    await putJobImage(it.jobId, kind, u);
  }
}

/** 'idb:' 표시를 화면용 주소로 되살린다 */
async function hydrateHistoryItem(it: AnalysisHistoryItem): Promise<AnalysisHistoryItem> {
  const fix = async (u: unknown) => (typeof u === 'string' && u.startsWith(IDB_PREFIX) ? (await resolveIdbUrl(u)) ?? '' : u);
  const sd = it.solvedData
    ? { ...it.solvedData, imageUrl: (await fix(it.solvedData.imageUrl)) as string, rawImageUrl: (await fix(it.solvedData.rawImageUrl)) as string }
    : it.solvedData;
  return { ...it, imageUrl: (await fix(it.imageUrl)) as string, rawImageUrl: (await fix(it.rawImageUrl)) as string, solvedData: sd };
}

export type MainTab = 'photo' | 'chart' | 'telemetry';

export default function App() {
  const [loading, setLoading] = useState(false);
  const [solvedData, setSolvedData] = useState<SolvedAstroData | null>(null);
  const [activeJobId, setActiveJobId] = useState<number | string | null>(null);
  const [activeMainTab, setActiveMainTab] = useState<MainTab>('photo');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [accountJobs, setAccountJobs] = useState<AnalysisHistoryItem[]>([]);
  const [globalTheme, setGlobalTheme] = useState<GlobalAppTheme>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'daylight' || saved === 'deep_space') return saved;
    } catch {}
    return 'deep_space';
  });

  // 실시간 전천성도의 실사 배경(사진성도)과 별 목록을 미리 받아 둔다 → 탭을 누르면 바로 성도가 보인다
  useEffect(() => {
    const start = () => {
      preloadHipsAllsky();
      void loadChartStarCatalog().catch(() => {});
    };
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
    if (w.requestIdleCallback) w.requestIdleCallback(start, { timeout: 2500 });
    else setTimeout(start, 800);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', globalTheme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, globalTheme);
    } catch {}
  }, [globalTheme]);

  const handleToggleGlobalTheme = useCallback(() => {
    setGlobalTheme((prev) => (prev === 'deep_space' ? 'daylight' : 'deep_space'));
  }, []);

  // Modals state
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [isAccountJobsDrawerOpen, setIsAccountJobsDrawerOpen] = useState(false);
  const [isDualIndexModalOpen, setIsDualIndexModalOpen] = useState(false);
  const [modalInitialFile, setModalInitialFile] = useState<File | null>(null);
  const [modalInitialUrl, setModalInitialUrl] = useState<string>('');
  const [modalInitialJobId, setModalInitialJobId] = useState<string>('');
  const [modalInitialTab, setModalInitialTab] = useState<'upload' | 'url' | 'jobId' | 'myJobs'>('upload');
  const [modalInitialHint, setModalInitialHint] = useState<string>('');

  // 외부 연동 (예: NoxChart DWARF 제어창)
  //  1) URL 파라미터: ?ra=83.82&dec=-5.39&target=M42&image=https://...  → 업로드 창을 힌트와 함께 연다
  //  2) postMessage: { type: 'astroplate:solve', imageDataUrl | imageUrl, filename?, ra?, dec?, target? }
  //     AstroPlate 가 준비되면 열어 준 창(opener)에 { type: 'astroplate:ready' } 를 보낸다
  useEffect(() => {
    const buildHint = (target?: unknown, ra?: unknown, dec?: unknown) => {
      const raS = ra !== undefined && ra !== null ? String(ra).trim() : '';
      const decS = dec !== undefined && dec !== null ? String(dec).trim() : '';
      if (raS && decS) return `${raS} ${decS}`;
      return typeof target === 'string' ? target.trim() : '';
    };
    try {
      const params = new URLSearchParams(window.location.search);
      const hint = buildHint(params.get('target') ?? undefined, params.get('ra') ?? undefined, params.get('dec') ?? undefined);
      const image = params.get('image') || '';
      if (hint || image) {
        setModalInitialHint(hint);
        if (image) {
          setModalInitialUrl(image);
          setModalInitialTab('url');
        }
        setIsUploadModalOpen(true);
      }
    } catch {}

    const onMessage = async (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'astroplate:solve') return;
      const hint = buildHint(msg.target, msg.ra, msg.dec);
      setModalInitialHint(hint);
      try {
        if (typeof msg.imageDataUrl === 'string' && msg.imageDataUrl.startsWith('data:')) {
          const blob = await (await fetch(msg.imageDataUrl)).blob();
          const file = new File([blob], String(msg.filename || 'noxchart_capture.jpg'), { type: blob.type });
          setModalInitialFile(file);
          setModalInitialUrl('');
          setModalInitialTab('upload');
        } else if (typeof msg.imageUrl === 'string' && msg.imageUrl) {
          setModalInitialFile(null);
          setModalInitialUrl(msg.imageUrl);
          setModalInitialTab('url');
        }
      } catch {}
      setIsUploadModalOpen(true);
    };
    window.addEventListener('message', onMessage);
    try {
      window.opener?.postMessage({ type: 'astroplate:ready' }, '*');
    } catch {}
    return () => window.removeEventListener('message', onMessage);
  }, []);
  const [selectedTargetForSimbad, setSelectedTargetForSimbad] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [isReAnalyzing, setIsReAnalyzing] = useState(false);
  const [reAnalyzingMode, setReAnalyzingMode] = useState<'local' | 'astrometry' | null>(null);
  const [reAnalyzeStatus, setReAnalyzeStatus] = useState<string | null>(null);

  // Reset all state to clean initial home view when AstroPlate logo/brand is clicked
  const handleResetHome = useCallback(() => {
    setSolvedData(null);
    setActiveJobId(null);
    setActiveMainTab('photo');
    setErrorNotice(null);
    setLoading(false);
    setIsUploadModalOpen(false);
    setIsAccountJobsDrawerOpen(false);
    setIsDualIndexModalOpen(false);
    setModalInitialFile(null);
    setModalInitialUrl('');
    setModalInitialJobId('');
    setModalInitialTab('upload');
  }, []);

  // Open modal for file upload
  const handleOpenNewPhoto = () => {
    setModalInitialFile(null);
    setModalInitialUrl('');
    setModalInitialJobId('');
    setModalInitialTab('upload');
    setIsUploadModalOpen(true);
  };

  // Open modal directly for Job ID lookup
  const handleOpenJobInput = () => {
    setModalInitialFile(null);
    setModalInitialUrl('');
    setModalInitialJobId('');
    setModalInitialTab('jobId');
    setIsUploadModalOpen(true);
  };

  // 1. Re-run astrophoto plate solve locally in browser (로컬 분석)
  const handleReAnalyzeLocal = async () => {
    if (!solvedData) {
      handleOpenNewPhoto();
      return;
    }

    setIsReAnalyzing(true);
    setReAnalyzingMode('local');
    setReAnalyzeStatus('브라우저 자체 엔진: simplexy 항성 추출 및 Equal-Density 듀얼 인덱스 정밀 재분석 중...');

    try {
      const imgSrc =
        solvedData.rawImageUrl ||
        solvedData.imageUrl ||
        `/api/astrometry/image-proxy/${solvedData.jobId}/original`;

      const isAuthenticRemoteJob = !String(solvedData.jobId).startsWith('local_');
      const allFieldObjects = isAuthenticRemoteJob
        ? [
            ...(solvedData.info?.objects_in_field || []),
            ...(solvedData.info?.tags || []),
          ]
        : [];
      const extractedPrimaryTarget = isAuthenticRemoteJob
        ? extractPrimaryObjectIdentifier(
            allFieldObjects,
            solvedData.info?.original_filename,
            solvedData.title
          )
        : null;
      const targetHint = extractedPrimaryTarget || '';
      const fovDeg =
        isAuthenticRemoteJob && solvedData.calibration?.radius
          ? solvedData.calibration.radius * 2
          : undefined;

      const rawOrigName = solvedData.info?.original_filename || '';
      const trailingFileMatch = rawOrigName.match(/\(([^()]+\.(?:jpg|jpeg|png|fit|fits|tif|tiff|webp))\)\s*\)*$/i);
      const cleanReAnalyzeFilename = trailingFileMatch
        ? trailingFileMatch[1].trim()
        : /\.(?:jpg|jpeg|png|fit|fits|tif|tiff|webp)$/i.test(rawOrigName.trim())
        ? rawOrigName.trim()
        : 'astrophoto.jpg';

      const result = await solvePlateLocallyInBrowser(imgSrc, {
        filename: cleanReAnalyzeFilename,
        targetHint,
        fovHintDeg: fovDeg,
        existingJobId: solvedData.jobId,
        calibrationHint: isAuthenticRemoteJob ? solvedData.calibration : undefined,
        existingAnnotations: isAuthenticRemoteJob ? solvedData.annotations : undefined,
        existingObjectsInField: isAuthenticRemoteJob ? solvedData.info?.objects_in_field || [] : [],
        onProgress: (p) => {
          if (p.message) setReAnalyzeStatus(p.message);
        },
      });

      const localSolved: SolvedAstroData = {
        ...result,
        solverType: 'local',
      };

      setSolvedData(localSolved);
      setActiveJobId(localSolved.jobId);
      setActiveMainTab('photo');
      saveToAccountJobs(localSolved, localSolved.rawImageUrl);
      setErrorNotice(null);
    } catch (err: any) {
      setErrorNotice(err?.message || '로컬 재분석 중 오류가 발생했습니다.');
    } finally {
      setIsReAnalyzing(false);
      setReAnalyzingMode(null);
      setReAnalyzeStatus(null);
    }
  };

  // 2. Re-run astrophoto plate solve via nova.astrometry.net (Astrometry.net 분석)
  const handleReAnalyzeAstrometry = async () => {
    if (!solvedData) {
      handleOpenNewPhoto();
      return;
    }

    setIsReAnalyzing(true);
    setReAnalyzingMode('astrometry');
    setErrorNotice(null);
    setReAnalyzeStatus('nova.astrometry.net 서버 연결 및 플레이트 솔빙 재분석 요청 중...');

    try {
      const imgSrc =
        solvedData.rawImageUrl ||
        solvedData.imageUrl ||
        `/api/astrometry/image-proxy/${solvedData.jobId}/original`;

      const rawOrigName = solvedData.info?.original_filename || '';
      const trailingFileMatch = rawOrigName.match(/\(([^()]+\.(?:jpg|jpeg|png|fit|fits|tif|tiff|webp))\)\s*\)*$/i);
      const cleanReAnalyzeFilename = trailingFileMatch
        ? trailingFileMatch[1].trim()
        : /\.(?:jpg|jpeg|png|fit|fits|tif|tiff|webp)$/i.test(rawOrigName.trim())
        ? rawOrigName.trim()
        : 'astrophoto.jpg';

      // Case A: If the current photo already has a known numeric Astrometry.net Job ID,
      // re-fetch and re-verify directly from /api/astrometry/jobs/:jobId/full
      const proxyJobMatch = imgSrc.match(/\/api\/astrometry\/image-proxy\/(\d+)/i);
      const numericExistingJobId = !String(solvedData.jobId).startsWith('local_') && /^\d+$/.test(String(solvedData.jobId))
        ? String(solvedData.jobId)
        : proxyJobMatch
        ? proxyJobMatch[1]
        : null;

      if (numericExistingJobId) {
        setReAnalyzeStatus(`nova.astrometry.net Job #${numericExistingJobId} 원격 WCS 보정 및 항성 카탈로그 정밀 재분석 중...`);
        await loadJobData(
          numericExistingJobId,
          imgSrc.startsWith('data:') ? imgSrc : undefined,
          true,
          true
        );
        return;
      }

      // Case B: Photo is a local job (local_...) -> Submit image to /api/astrometry/solve and poll submission
      const solveResp = await fetch('/api/astrometry/solve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageUrl: imgSrc,
          filename: cleanReAnalyzeFilename,
        }),
      }).catch(() => null);

      if (solveResp && solveResp.ok) {
        const solveData = await solveResp.json().catch(() => null);
        if (solveData?.subid) {
          const subid = solveData.subid;
          setReAnalyzeStatus(`Astrometry.net 작업 등록 완료 (Submission #${subid}). 서버 패턴 매칭 대기 중...`);

          let solvedJobId: number | string | null = null;
          for (let attempt = 1; attempt <= 45; attempt++) {
            await new Promise((r) => setTimeout(r, 2500));
            const subResp = await fetch(`/api/astrometry/submissions/${subid}`).catch(() => null);
            if (!subResp || !subResp.ok) continue;
            const subData = await subResp.json().catch(() => null);
            if (!subData) continue;

            if (subData.error_message) {
              throw new Error(`Astrometry.net 분석 오류: ${subData.error_message}`);
            }

            if (Array.isArray(subData.job_calibrations) && subData.job_calibrations.length > 0) {
              solvedJobId = subData.job_calibrations[0][0];
              break;
            }

            const validJobs = Array.isArray(subData.jobs)
              ? subData.jobs.filter((j: any) => j !== null && j !== undefined && !isNaN(Number(j)))
              : [];

            if (validJobs.length > 0) {
              let done = false;
              for (const jId of validJobs) {
                const jobResp = await fetch(`/api/astrometry/jobs/${jId}/status`).catch(() => null);
                if (jobResp && jobResp.ok) {
                  const jobData = await jobResp.json().catch(() => null);
                  if (jobData?.status === 'success') {
                    solvedJobId = jId;
                    done = true;
                    break;
                  }
                }
              }
              if (done) break;
              setReAnalyzeStatus(`Astrometry.net 패턴 매칭 진행 중 (Job #${validJobs[0]})...`);
            } else {
              setReAnalyzeStatus(`Astrometry.net 항성 추출 및 큐 대기 중 (Submission #${subid}, ${attempt * 2.5}초 경과)...`);
            }
          }

          if (solvedJobId) {
            setReAnalyzeStatus(`Astrometry.net WCS 보정 완료 (Job #${solvedJobId})! 성도 데이터 로드 중...`);
            const oldLocalJobId = String(solvedData.jobId).startsWith('local_') ? solvedData.jobId : null;
            await loadJobData(solvedJobId, imgSrc, true, true);
            if (oldLocalJobId && String(oldLocalJobId) !== String(solvedJobId)) {
              handleDeleteAccountJob(oldLocalJobId);
            }
            return;
          }
        }
      }

      // Case C: Fallback to server-assisted Astrometry index lookup (/api/astrometry/assist-local-solve)
      setReAnalyzeStatus('Astrometry.net 인덱스 서버 대조 및 원격 Job 매칭 확인 중...');
      const ext = await extractStarsImage2XY(imgSrc, { keepOriginalCoords: true });
      if (ext.stars.length >= 4) {
        const assistResp = await fetch('/api/astrometry/assist-local-solve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            detectedStars: ext.stars.slice(0, 60).map((s) => ({ x: s.x, y: s.y, flux: s.flux })),
            width: ext.width,
            height: ext.height,
            calibrationHint: solvedData.calibration,
          }),
        }).catch(() => null);

        if (assistResp && assistResp.ok) {
          const assistData = await assistResp.json().catch(() => null);
          const matchedJobIdMatch = String(assistData?.fieldId || '').match(/^assist_(\d+)$/);
          if (matchedJobIdMatch) {
            const matchedJobId = Number(matchedJobIdMatch[1]);
            const oldLocalJobId = String(solvedData.jobId).startsWith('local_') ? solvedData.jobId : null;
            await loadJobData(matchedJobId, imgSrc, true, true);
            if (oldLocalJobId && String(oldLocalJobId) !== String(matchedJobId)) {
              handleDeleteAccountJob(oldLocalJobId);
            }
            return;
          }
        }
      }

      setErrorNotice(
        'nova.astrometry.net 원격 서버 분석 응답이 지연되거나 API 키가 설정되지 않았습니다. 잠시 후 다시 시도하거나 로컬 분석을 이용해 주세요.'
      );
    } catch (err: any) {
      setErrorNotice(err?.message || 'Astrometry.net 재분석 중 오류가 발생했습니다.');
    } finally {
      setIsReAnalyzing(false);
      setReAnalyzingMode(null);
      setReAnalyzeStatus(null);
    }
  };

  // Check API key & load remembered history
  useEffect(() => {
    fetch('/api/astrometry/status')
      .then((r) => {
        if (!r.ok) return { hasApiKey: false };
        const ct = r.headers.get('content-type') || '';
        return ct.includes('application/json') ? r.json() : { hasApiKey: false };
      })
      .then((d) => setHasApiKey(Boolean(d?.hasApiKey)))
      .catch(() => setHasApiKey(false));

    // Read remembered account jobs from local storage (with legacy fallback)
    let localJobs: AnalysisHistoryItem[] = [];
    try {
      const stored = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          localJobs = parsed
            .filter(
              (item) =>
                item &&
                item.jobId &&
                !isJobDeleted(item.jobId) &&
                !(String(item.jobId).startsWith('local_') && item.raDeg === 280 && item.decDeg === -28)
            )
            .sort((a, b) => {
              const timeA = typeof a.timestamp === 'number' && !isNaN(a.timestamp) ? a.timestamp : 0;
              const timeB = typeof b.timestamp === 'number' && !isNaN(b.timestamp) ? b.timestamp : 0;
              if (timeB !== timeA) return timeB - timeA;
              const numA = Number(String(a.jobId).replace(/\D/g, '')) || 0;
              const numB = Number(String(b.jobId).replace(/\D/g, '')) || 0;
              return numB - numA;
            });
        }
      }
    } catch (e) {
      console.error('Failed to parse localStorage account jobs:', e);
    }

    const validLocalJobs = localJobs
      .filter((item) => !isJobDeleted(item.jobId))
      .map((item) => {
        const cleanConstTitle = getConstellationObjectTitle(
          item.primaryConstellationKo,
          item.raDeg,
          item.decDeg,
          item.objects || item.solvedData?.info?.objects_in_field || [],
          item.title,
          item.solvedData?.title
        );
        return {
          ...item,
          title: cleanConstTitle,
          primaryConstellationKo: cleanConstTitle,
          solvedData: item.solvedData
            ? {
                ...item.solvedData,
                title: cleanConstTitle,
              }
            : item.solvedData,
        };
      });

    setAccountJobs(validLocalJobs);
    // 보관함(IndexedDB)의 기록과 합친다 — 보관함 쪽이 원본(세부 분석값까지 온전함).
    // localStorage 에만 있던 예전 기록과 data: 사진은 보관함으로 옮기고, 'idb:' 표시는 화면용 주소로 되살린다.
    void (async () => {
      void isStoragePersisted();
      const stored = (await getAllJobRecords<AnalysisHistoryItem>()).filter(
        (r) => r && r.jobId && !isJobDeleted(r.jobId)
      );
      const storedIds = new Set(stored.map((r) => String(r.jobId)));
      const merged = new Map<string, AnalysisHistoryItem>();
      for (const j of validLocalJobs) merged.set(String(j.jobId), j);
      for (const r of stored) {
        const local = merged.get(String(r.jobId));
        merged.set(String(r.jobId), local && !r.solvedData && local.solvedData ? { ...r, solvedData: local.solvedData } : r);
      }
      const all = sortHistory([...merged.values()]);
      for (const j of all) await storeHistoryImages(j);
      const toMigrate = validLocalJobs.filter(
        (j) => !storedIds.has(String(j.jobId)) || isLocalImage(j.imageUrl) || isLocalImage(j.rawImageUrl) || isLocalImage(j.solvedData?.rawImageUrl)
      );
      if (toMigrate.length > 0) await putJobRecords(toStorableHistory(toMigrate));
      const hydrated = await Promise.all(all.map(hydrateHistoryItem));
      setAccountJobs((cur) => {
        // 그사이 새로 분석된 작업은 그대로 두고 앞에 둔다
        const hydratedIds = new Set(hydrated.map((h) => String(h.jobId)));
        const fresh = cur.filter((c) => !hydratedIds.has(String(c.jobId)) && !storedIds.has(String(c.jobId)) && !validLocalJobs.some((v) => String(v.jobId) === String(c.jobId)));
        const curById = new Map(cur.map((c) => [String(c.jobId), c]));
        const kept = hydrated.map((h) => {
          const c = curById.get(String(h.jobId));
          // 화면에서 이미 바뀐(새로 분석된) 기록이면 그쪽을 쓴다
          return c && (c.timestamp ?? 0) > (h.timestamp ?? 0) ? c : h;
        });
        return sortHistory([...fresh, ...kept]);
      });
    })();
    setSolvedData(null);
    setActiveJobId(null);
    setLoading(false);
  }, []);

  // Sync with job update / delete events across components
  useEffect(() => {
    const handleJobsSync = (e: any) => {
      const deleted = getDeletedJobIds();
      setAccountJobs((prev) => {
        const filtered = prev.filter((j) => !deleted.has(String(j.jobId)));
        try {
          persistHistory(filtered);
        } catch (e) {}
        return filtered;
      });
      if (e?.detail?.action === 'clearAll') {
        setAccountJobs([]);
        setSolvedData(null);
        setActiveJobId(null);
      }
    };
    window.addEventListener('astroplate_jobs_updated', handleJobsSync);
    return () => window.removeEventListener('astroplate_jobs_updated', handleJobsSync);
  }, []);

  // Save item to account jobs keyed by Job ID with full solved data cache
  const saveToAccountJobs = useCallback((solved: SolvedAstroData, customImgUrl?: string) => {
    const safeAnnotations = Array.isArray(solved.annotations) ? solved.annotations : [];
    const primaryConst = solved.matchedConstellations?.[0];
    const constTitle = getConstellationObjectTitle(
      primaryConst?.nameKo,
      solved.calibration.ra,
      solved.calibration.dec,
      [...(solved.info?.objects_in_field || []), ...(solved.info?.tags || [])],
      solved.info?.original_filename,
      solved.title
    );
    const starsCount = safeAnnotations.filter(
      (a) => a.type === 'bright' || a.type === 'star' || a.type === 'hd'
    ).length;
    const dsosCount = safeAnnotations.length - starsCount;

    // Use reliable image URLs linked to Job ID (preserve Data URLs for local in-browser jobs)
    const isLocalJob = String(solved.jobId).startsWith('local_');
    const validImgUrl = isLocalJob
      ? solved.imageUrl
      : `/api/astrometry/image-proxy/${solved.jobId}/annotated`;
    const validRawImgUrl = isLocalJob
      ? solved.rawImageUrl || solved.imageUrl
      : solved.rawImageUrl ||
        (customImgUrl && !customImgUrl.startsWith('blob:')
          ? customImgUrl
          : `/api/astrometry/image-proxy/${solved.jobId}/original`);

    const effectiveTitle = constTitle;

    const nowTs = Date.now();
    let finalItemToSync: AnalysisHistoryItem | null = null;

    setAccountJobs((prev) => {
      // Find existing job by Job ID or by matching rawImageUrl for local jobs so we update in-place
      const matchedExisting = prev.find((h) => {
        if (String(h.jobId) === String(solved.jobId)) return true;
        if (isLocalJob && String(h.jobId).startsWith('local_')) {
          if (validRawImgUrl && h.rawImageUrl && h.rawImageUrl === validRawImgUrl) return true;
        }
        return false;
      });

      const resolvedJobId = matchedExisting ? matchedExisting.jobId : solved.jobId;
      const newItem: AnalysisHistoryItem = {
        id: `job_${resolvedJobId}`,
        jobId: resolvedJobId,
        title: effectiveTitle || `Job #${resolvedJobId}`,
        imageUrl: validImgUrl,
        rawImageUrl: validRawImgUrl,
        timestamp: nowTs,
        raDeg: solved.calibration.ra,
        decDeg: solved.calibration.dec,
        radiusDeg: solved.calibration.radius,
        primaryConstellationKo: constTitle,
        primaryConstellationCode: primaryConst?.code || '',
        starsCount,
        dsosCount,
        objects: solved.info?.objects_in_field || solved.info?.tags || [],
        solvedData: {
          ...solved,
          jobId: resolvedJobId,
          annotations: safeAnnotations,
          imageUrl: validImgUrl,
          rawImageUrl: validRawImgUrl,
        },
      };

      finalItemToSync = newItem;
      void storeHistoryImages(newItem);

      // Remember Job ID in accountJobs store with refreshed timestamp
      rememberAccountJob(
        resolvedJobId,
        solved.title,
        solved.info?.objects_in_field || [],
        'success',
        solved.calibration
      );

      const filtered = prev.filter(
        (h) =>
          String(h.jobId) !== String(resolvedJobId) &&
          String(h.jobId) !== String(solved.jobId)
      );
      const updated = [newItem, ...filtered].sort((a, b) => {
        const timeA = typeof a.timestamp === 'number' && !isNaN(a.timestamp) ? a.timestamp : 0;
        const timeB = typeof b.timestamp === 'number' && !isNaN(b.timestamp) ? b.timestamp : 0;
        if (timeB !== timeA) return timeB - timeA;
        const numA = Number(String(a.jobId).replace(/\D/g, '')) || 0;
        const numB = Number(String(b.jobId).replace(/\D/g, '')) || 0;
        return numB - numA;
      });
      try {
        persistHistory(updated);
      } catch (e) {}

      if (String(resolvedJobId) !== String(solved.jobId)) {
        setActiveJobId(resolvedJobId);
        setSolvedData((cur) => (cur ? { ...cur, jobId: resolvedJobId } : cur));
      }

      return updated;
    });

    // Sync to server endpoint
    if (finalItemToSync) {
      fetch('/api/astrometry/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(finalItemToSync),
      }).catch(() => {});
    }
  }, []);

  // Fetch full Astrometry solved data for a specific Job ID
  const loadJobData = async (
    jobId: number | string,
    customImageUrl?: string,
    shouldSaveToAccountJobs = true,
    forceRemoteFetch = false
  ) => {
    if (!forceRemoteFetch) {
      setLoading(true);
    }
    setErrorNotice(null);
    setActiveMainTab('photo');

    const strJobId = String(jobId);
    const isLocalJob = strJobId.startsWith('local_');

    // 1. Search cached job record in accountJobs or localStorage
    let existingJob = accountJobs.find((h) => String(h.jobId) === strJobId);
    if (!existingJob) {
      try {
        const stored = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed)) {
            existingJob = parsed.find((h: any) => String(h?.jobId) === strJobId);
          }
        }
      } catch {}
    }

    // 보관함 표시('idb:')가 남아 있으면 화면용 주소로 바꿔서 연다
    if (existingJob) existingJob = await hydrateHistoryItem(existingJob);

    // If full solvedData is already preserved (and not forcing a fresh remote Astrometry.net re-analysis)
    if (!forceRemoteFetch && existingJob?.solvedData && String(existingJob.solvedData.jobId) === strJobId) {
      const cachedData: SolvedAstroData = {
        ...existingJob.solvedData,
        annotations: Array.isArray(existingJob.solvedData.annotations)
          ? existingJob.solvedData.annotations
          : [],
      };
      setSolvedData(cachedData);
      setActiveJobId(jobId);
      if (shouldSaveToAccountJobs) {
        saveToAccountJobs(cachedData, cachedData.rawImageUrl || existingJob.rawImageUrl);
      }
      setLoading(false);
      return;
    }

    // 2. Check pre-computed sample jobs
    const sample = SAMPLE_SOLVED_JOBS.find((s) => String(s.jobId) === strJobId);
    if (sample && (!customImageUrl || customImageUrl.startsWith('blob:'))) {
      setSolvedData(sample);
      setActiveJobId(sample.jobId);
      if (shouldSaveToAccountJobs) {
        saveToAccountJobs(sample);
      }
      setLoading(false);
      return;
    }

    // 3. Reconstruct local in-browser job if record exists in storage (skip when forcing remote Astrometry fetch)
    if (!forceRemoteFetch && existingJob && (isLocalJob || typeof existingJob.raDeg === 'number')) {
      const ra = typeof existingJob.raDeg === 'number' ? existingJob.raDeg : 0;
      const dec = typeof existingJob.decDeg === 'number' ? existingJob.decDeg : 0;
      const radius =
        typeof existingJob.radiusDeg === 'number' && existingJob.radiusDeg > 0
          ? existingJob.radiusDeg
          : 1;
      const matched = identifyConstellations(
        existingJob.objects || [],
        existingJob.objects || [],
        ra,
        dec,
        []
      );
      // 저장된 기록에는 픽셀 스케일·회전·영상 크기가 없으므로 추정값을 만들지 않는다.
      // (이전 버전은 pixscale 1.5 고정값과 임의 픽셀 위치(200+60i, 150+50i)에 주석을 그렸음)
      const reconstructedCal = {
        ra,
        dec,
        radius,
        pixscale: 0,
        orientation: 0,
        parity: 1,
      };
      await ensureLocalIndexesLoaded();
      const dualIndexTelemetry = buildDualIndexTelemetryForCalibration(reconstructedCal, 0, {
        matchedIndexSeries: '저장된 요약 기록에서 복원 (픽셀 단위 보정값 없음 · 재분석 필요)',
      });
      const resolvedImg =
        existingJob.imageUrl ||
        customImageUrl ||
        (isLocalJob ? '' : `/api/astrometry/image-proxy/${jobId}/annotated`);
      const resolvedRaw =
        existingJob.rawImageUrl ||
        customImageUrl ||
        (isLocalJob ? '' : `/api/astrometry/image-proxy/${jobId}/original`) ||
        resolvedImg;

      const reconstructed: SolvedAstroData = {
        jobId,
        title: existingJob.title || `Job #${jobId}`,
        imageUrl: resolvedImg,
        rawImageUrl: resolvedRaw,
        calibration: reconstructedCal,
        matchedConstellations: matched,
        annotations: [],
        dualIndexTelemetry,
        info: {
          status: 'success',
          original_filename: existingJob.title || `Job #${jobId}`,
          objects_in_field: existingJob.objects || [],
          machine_tags: existingJob.objects || [],
          tags: existingJob.objects || [],
        },
      };

      setSolvedData(reconstructed);
      setActiveJobId(jobId);
      if (shouldSaveToAccountJobs) {
        saveToAccountJobs(reconstructed, resolvedRaw);
      }
      setLoading(false);
      return;
    }

    // 4. If this is a local job with no local cache, never hit external Astrometry API
    if (isLocalJob) {
      if (sample) {
        setSolvedData(sample);
        setActiveJobId(sample.jobId);
      } else {
        setErrorNotice(
          `로컬 계산 작업 #${jobId}의 상세 캐시를 찾을 수 없습니다. 원본 사진 파일을 다시 선택하여 솔빙해주세요.`
        );
      }
      setLoading(false);
      return;
    }

    // 5. Fetch from Astrometry.net API using Job ID
    try {
      const resp = await fetch(`/api/astrometry/jobs/${jobId}/full`);
      if (!resp.ok) {
        if (sample) {
          setSolvedData(sample);
          setActiveJobId(sample.jobId);
          if (shouldSaveToAccountJobs) saveToAccountJobs(sample);
          return;
        }
        if (existingJob) {
          setErrorNotice(`Job #${jobId} 원격 데이터를 불러올 수 없어 저장된 요약 정보로 표시합니다.`);
          return;
        }
        setErrorNotice(`Job #${jobId} 데이터 조회 실패 (HTTP ${resp.status})`);
        return;
      }

      const raw = await resp.json();
      const calibration = raw.calibration;
      const rawAnnotations = Array.isArray(raw.annotations)
        ? raw.annotations
        : Array.isArray(raw.annotations?.annotations)
        ? raw.annotations.annotations
        : [];
      const info = raw.info && typeof raw.info === 'object' ? raw.info : {};

      // Determine photo URLs: canonical Astrometry image proxies for this specific Job ID
      const resolvedImageUrl = `/api/astrometry/image-proxy/${jobId}/annotated`;
      const resolvedRawImageUrl =
        customImageUrl || `/api/astrometry/image-proxy/${jobId}/original`;

      // Extract real image dimensions and detected star centroids from the photo so star labels match actual stars and never float in empty space
      let calW =
        calibration?.width_arcsec && calibration?.pixscale && calibration.pixscale > 0
          ? Math.round(calibration.width_arcsec / calibration.pixscale)
          : 0;
      let calH =
        calibration?.height_arcsec && calibration?.pixscale && calibration.pixscale > 0
          ? Math.round(calibration.height_arcsec / calibration.pixscale)
          : 0;
      let detectedStarsList: SolvedAstroData['detectedStars'] = undefined;
      let nebulaPipelineTelemetry: SolvedAstroData['nebulaPipelineTelemetry'] = undefined;
      let verifiedAnnotations = Array.isArray(rawAnnotations) ? rawAnnotations : [];

      try {
        const ext = await extractStarsImage2XY(resolvedRawImageUrl, { keepOriginalCoords: true });
        if (ext.width > 0 && ext.height > 0) {
          if (!calW || !calH) {
            calW = ext.width;
            calH = ext.height;
          }
          if (calibration && calibration.pixscale > 0) {
            if (!calibration.width_arcsec) {
              calibration.width_arcsec = Number((calW * calibration.pixscale).toFixed(2));
            }
            if (!calibration.height_arcsec) {
              calibration.height_arcsec = Number((calH * calibration.pixscale).toFixed(2));
            }
          }
          nebulaPipelineTelemetry = ext.pipelineTelemetry;
          detectedStarsList = ext.stars.map((ds) => ({
            x: Number(ds.x.toFixed(1)),
            y: Number(ds.y.toFixed(1)),
            flux: Number(ds.flux.toFixed(1)),
            peak: Number((ds.peak || 0).toFixed(1)),
            radius: Number(ds.radius.toFixed(1)),
            instMag: ds.instMag,
            fwhm: ds.fwhm,
            ellipticity: ds.ellipticity,
            axisRatio: ds.axisRatio,
            snr: ds.snr,
          }));
          if (ext.stars.length > 0) {
            verifiedAnnotations = verifyAndSnapAnnotationsToDetectedStars(
              rawAnnotations,
              ext.stars,
              calW,
              calH
            );
          }
        }
      } catch {
        // Fallback if image proxy could not be decoded on canvas
      }

      if (!Array.isArray(verifiedAnnotations)) {
        verifiedAnnotations = [];
      }

      if (!calW) calW = 1920;
      if (!calH) calH = 1080;

      // Match constellations using IAU definitions, Astrometry tags, coordinates, and verified star annotations
      const matched = identifyConstellations(
        Array.isArray(info.tags) ? info.tags : [],
        Array.isArray(info.objects_in_field) ? info.objects_in_field : [],
        calibration?.ra || 0,
        calibration?.dec || 0,
        verifiedAnnotations
      );

      const starAnnCount = verifiedAnnotations.filter((a: any) => {
        const t = (a?.type || '').toLowerCase();
        return t === 'bright' || t === 'hd' || t === 'star';
      }).length;

      if (calibration) await ensureLocalIndexesLoaded();
      const dualIndexTelemetry = calibration
        ? buildDualIndexTelemetryForCalibration(calibration, starAnnCount)
        : undefined;

      const primaryMatchedConstKo = matched[0]?.nameKo;
      const annotationObjectNames = verifiedAnnotations
        .slice(0, 12)
        .flatMap((a: any) => (Array.isArray(a?.names) ? a.names : []));
      const computedConstellationTitle = getConstellationObjectTitle(
        primaryMatchedConstKo,
        calibration?.ra || 0,
        calibration?.dec || 0,
        [
          ...(Array.isArray(info.objects_in_field) ? info.objects_in_field : []),
          ...(Array.isArray(info.tags) ? info.tags : []),
          ...annotationObjectNames,
        ],
        info.original_filename
      );
      const resolvedTitle = computedConstellationTitle;

      const solved: SolvedAstroData = {
        jobId,
        solverType: 'astrometry',
        title: resolvedTitle || `Astrometry Plate Solve #${jobId}`,
        imageUrl: resolvedImageUrl,
        rawImageUrl: resolvedRawImageUrl,
        imageWidth: calW,
        imageHeight: calH,
        calibration,
        annotations: verifiedAnnotations,
        detectedStars: detectedStarsList,
        dualIndexTelemetry,
        nebulaPipelineTelemetry,
        info,
        matchedConstellations: matched,
      };

      setSolvedData(solved);
      setActiveJobId(jobId);

      // Automatically remember analyzed photo in account jobs
      if (shouldSaveToAccountJobs) {
        saveToAccountJobs(solved, resolvedRawImageUrl);
      }
    } catch (err: any) {
      console.warn('Job data load fallback warning:', err);
      if (existingJob?.solvedData) {
        setSolvedData({
          ...existingJob.solvedData,
          annotations: Array.isArray(existingJob.solvedData.annotations)
            ? existingJob.solvedData.annotations
            : [],
        });
        setActiveJobId(jobId);
      } else if (sample) {
        setSolvedData(sample);
        setActiveJobId(sample.jobId);
        if (shouldSaveToAccountJobs) saveToAccountJobs(sample);
      } else {
        setErrorNotice(err.message || `Astrometry.net Job #${jobId} 데이터 로드 중 오류가 발생했습니다.`);
      }
    } finally {
      setLoading(false);
    }
  };

  // Delete single account job
  const handleDeleteAccountJob = (jobId: string | number) => {
    deleteRememberedAccountJob(jobId);
    void deleteJobImages(jobId);
    void deleteJobRecord(jobId);
    setAccountJobs((prev) => {
      const updated = prev.filter(
        (item) => String(item.jobId) !== String(jobId) && item.id !== `job_${jobId}`
      );
      try {
        persistHistory(updated);
      } catch (e) {}

      // If active job was deleted, switch to first item or null
      if (String(activeJobId) === String(jobId)) {
        if (updated.length > 0) {
          loadJobData(updated[0].jobId, updated[0].imageUrl, false);
        } else {
          setSolvedData(null);
          setActiveJobId(null);
        }
      }
      return updated;
    });

    fetch(`/api/astrometry/my-jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
    fetch(`/api/astrometry/history/${jobId}`, { method: 'DELETE' }).catch(() => {});
  };

  // Clear all account jobs
  const handleClearAllAccountJobs = () => {
    const ids = accountJobs.map((j) => j.jobId);
    clearAllRememberedAccountJobs(ids);
    void clearJobImages();
    void clearJobRecords();
    setAccountJobs([]);
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch (e) {}
    setSolvedData(null);
    setActiveJobId(null);
    fetch('/api/astrometry/my-jobs', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobIds: ids, all: true }),
    }).catch(() => {});
    fetch('/api/astrometry/history', { method: 'DELETE' }).catch(() => {});
  };

  const isHomeView = !loading && !solvedData;
  const isViewportLocked =
    isHomeView || (!loading && Boolean(solvedData) && (activeMainTab === 'photo' || activeMainTab === 'chart'));

  return (
    <div
      className={`${
        isViewportLocked ? 'h-[100dvh] overflow-hidden' : 'min-h-screen overflow-x-clip'
      } bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-sky-500 selection:text-white`}
    >
      {/* Navigation Header */}
      <Navbar
        onOpenUpload={handleOpenNewPhoto}
        onOpenJobInput={handleOpenJobInput}
        onOpenAccountJobs={() => setIsAccountJobsDrawerOpen(true)}
        onOpenDualIndex={() => setIsDualIndexModalOpen(true)}
        onReset={handleResetHome}
        accountJobsCount={accountJobs.length}
        hasApiKey={hasApiKey}
        globalTheme={globalTheme}
        onToggleTheme={handleToggleGlobalTheme}
      />

      {/* 분석 결과 탭 (사진을 분석한 뒤에만) */}
      {!loading && solvedData && (
        <div className="shrink-0 bg-slate-900/95 backdrop-blur-md border-b border-slate-700/80 shadow-md sticky top-14 sm:top-16 z-30">
          <div
            className={`max-w-[1440px] mx-auto px-3 sm:px-6 lg:px-8 flex items-center justify-between gap-3 ${
              isViewportLocked ? 'py-1.5' : 'py-2.5'
            }`}
          >
            <nav
              className="inline-flex items-center gap-1.5 p-1 rounded-xl bg-slate-950/90 border border-slate-700/80 shadow-inner overflow-x-auto scrollbar-none"
              aria-label="분석 결과 보기"
            >
              {(
                [
                  { id: 'photo', icon: Camera, label: '사진', long: '천체사진 분석' },
                  { id: 'telemetry', icon: Activity, label: '좌표·세부', long: '천체좌표 및 세부내용' },
                  { id: 'chart', icon: Compass, label: '전천성도', long: '실시간 전천성도' },
                ] as const
              ).map((t) => {
                const active = activeMainTab === t.id;
                const Icon = t.icon;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setActiveMainTab(t.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`h-10 px-3.5 sm:px-5 rounded-lg text-sm font-bold flex items-center gap-2 whitespace-nowrap transition-all cursor-pointer ${
                      active
                        ? 'bg-sky-500 text-white shadow-lg shadow-sky-500/25 ring-1 ring-sky-300/60'
                        : 'bg-slate-900/70 text-slate-200 border border-slate-700/70 hover:text-white hover:bg-slate-800 hover:border-slate-500'
                    }`}
                  >
                    <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-white' : 'text-sky-400'}`} />
                    <span className="sm:hidden">{t.label}</span>
                    <span className="hidden sm:inline">{t.long}</span>
                  </button>
                );
              })}
            </nav>

            {/* 풀이 상태: 넓은 화면에서만 자세히 */}
            <div className="hidden md:flex items-center gap-2 text-xs text-slate-400 shrink-0">
              {(solvedData.solverType
                ? solvedData.solverType === 'astrometry'
                : !String(solvedData.jobId).startsWith('local_')) ? (
                <span className="flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-sky-400" />
                  Astrometry.net 분석
                </span>
              ) : (
                <span className="flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-emerald-400" />
                  브라우저 자체 계산
                </span>
              )}
              <span className="text-slate-600">|</span>
              <span className="font-mono text-slate-500">#{solvedData.jobId}</span>
              <span className="flex items-center gap-1 text-slate-500" title="작업 기록에 저장됨">
                <Database className="w-3.5 h-3.5" />
                저장됨
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Body */}
      <main
        className={
          isViewportLocked
            ? 'flex-1 min-h-0 max-w-[1440px] w-full mx-auto px-3 sm:px-6 lg:px-8 py-2 flex flex-col gap-2 overflow-hidden'
            : 'flex-1 max-w-[1440px] w-full mx-auto px-3 sm:px-6 lg:px-8 py-4 sm:py-6 space-y-4 sm:space-y-6 min-w-0'
        }
      >
        {/* Error Notification */}
        {errorNotice && (
          <div className="shrink-0 p-3 sm:p-4 bg-rose-950/50 border border-rose-800/80 rounded-2xl text-xs text-rose-300 flex items-center justify-between shadow-lg">
            <div className="flex items-center space-x-2">
              <AlertCircle className="w-4 h-4 text-rose-400" />
              <span>{errorNotice}</span>
            </div>
            <button
              onClick={() => setErrorNotice(null)}
              className="text-xs px-2.5 py-1 rounded bg-rose-900/60 hover:bg-rose-800 text-white transition-colors"
            >
              닫기
            </button>
          </div>
        )}

        {/* Loading Spinner */}
        {loading && (
          <div className="h-96 bg-slate-900 rounded-2xl border border-slate-800 flex flex-col items-center justify-center space-y-4">
            <Loader2 className="w-10 h-10 text-sky-400 animate-spin" />
            <div className="text-center">
              <p className="text-sm font-bold text-white">
                nova.astrometry.net 실시간 관측 데이터베이스 분석 중...
              </p>
              <p className="text-xs text-slate-400 mt-1">
                WCS 정밀 좌표 추출 및 성도 별자리 매칭 알고리즘 적용 중
              </p>
            </div>
          </div>
        )}

        {/* Empty State: Shown when no photo has been analyzed yet */}
        {!loading && !solvedData && (
          <EmptyState
            onStartUpload={(file) => {
              setModalInitialFile(file);
              setIsUploadModalOpen(true);
            }}
            onSubmitUrl={(url) => {
              setModalInitialUrl(url);
              setIsUploadModalOpen(true);
            }}
            onSubmitJobId={(jobId) => loadJobData(jobId, undefined, true)}
            onSelectSampleJob={(sample) => {
              setSolvedData(sample);
              setActiveJobId(sample.jobId);
              setActiveMainTab('photo');
              saveToAccountJobs(sample);
            }}
            hasApiKey={hasApiKey}
          />
        )}

        {/* 대상 제목과 위치 (분석 결과) */}
        {!loading && solvedData && (
          <div
            className={`shrink-0 flex flex-col lg:flex-row lg:items-baseline lg:justify-between gap-1.5 lg:gap-6 px-1 ${
              isViewportLocked ? 'py-0' : ''
            }`}
          >
            <h1
              className={`leading-tight font-bold text-slate-50 tracking-tight truncate ${
                isViewportLocked ? 'text-lg sm:text-xl' : 'text-xl sm:text-[28px]'
              }`}
            >
              {formatTitleWithCatalogPriority(
                solvedData.title || `천체 관측 사진 #${solvedData.jobId}`,
                solvedData.info?.objects_in_field || solvedData.info?.tags || []
              )}
            </h1>
            <dl className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-xs sm:text-sm shrink-0">
              <div className="flex items-baseline gap-1.5">
                <dt className="text-slate-500 text-xs">별자리</dt>
                <dd className="text-amber-300 font-medium">
                  {solvedData.matchedConstellations[0]?.nameKo || '—'}
                  {solvedData.matchedConstellations[0]?.code ? ` ${solvedData.matchedConstellations[0].code}` : ''}
                </dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-slate-500 text-xs">적경</dt>
                <dd className="font-mono text-sky-300">{degToRA_HMS(solvedData?.calibration?.ra ?? 0)}</dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-slate-500 text-xs">적위</dt>
                <dd className="font-mono text-sky-300">{degToDec_DMS(solvedData?.calibration?.dec ?? 0)}</dd>
              </div>
              <div className="flex items-baseline gap-1.5">
                <dt className="text-slate-500 text-xs">화각 반경</dt>
                <dd className="font-mono text-slate-200">
                  {typeof solvedData?.calibration?.radius === 'number' && !isNaN(solvedData.calibration.radius)
                    ? `${solvedData.calibration.radius.toFixed(2)}°`
                    : '—'}
                </dd>
              </div>
            </dl>
          </div>
        )}

        {/* Tab 1: 천체사진 분석 */}
        {!loading && solvedData && activeMainTab === 'photo' && (
          <section aria-label="천체사진 분석" className="relative isolate z-10 flex-1 min-h-0 flex flex-col gap-2">
            {reAnalyzeStatus && (
              <div className="shrink-0 p-2.5 bg-sky-950/80 border border-sky-700/70 rounded-2xl text-xs text-sky-200 flex items-center space-x-2 shadow-lg animate-pulse">
                <Loader2 className="w-4 h-4 text-sky-400 animate-spin shrink-0" />
                <span className="font-medium">{reAnalyzeStatus}</span>
              </div>
            )}
            <StarPhotoViewer
              data={solvedData}
              onSelectObject={(obj) => setSelectedTargetForSimbad(obj)}
              onReAnalyzeLocal={handleReAnalyzeLocal}
              onReAnalyzeAstrometry={handleReAnalyzeAstrometry}
              isReAnalyzing={isReAnalyzing}
              reAnalyzingMode={reAnalyzingMode}
            />
          </section>
        )}

        {/* Tab 2: 천체좌표 및 세부내용 */}
        {!loading && solvedData && activeMainTab === 'telemetry' && (
          <section aria-label="천체좌표 및 세부내용">
            <AstroTelemetryPanel
              data={solvedData}
              onSelectObject={(obj) => setSelectedTargetForSimbad(obj)}
              onOpenDualIndexModal={() => setIsDualIndexModalOpen(true)}
            />
          </section>
        )}

        {/* Tab 3: 실시간 전천성도 (마지막 탭) */}
        {!loading && solvedData && activeMainTab === 'chart' && (
          <section aria-label="실시간 전천성도" className="flex-1 min-h-0 flex flex-col">
            <CelestialStarChart
              data={solvedData}
              archivedJobs={accountJobs}
              onOpenArchivedJob={(jobId) => {
                // 성도에서 누른 사진을 '현재 사진'으로 — 성도 탭에 그대로 머문다
                void (async () => {
                  const job = accountJobs.find((h) => String(h.jobId) === String(jobId));
                  if (!job?.solvedData) {
                    loadJobData(jobId, undefined, false);
                    return;
                  }
                  const h = await hydrateHistoryItem(job);
                  const sd = h.solvedData!;
                  setSolvedData({
                    ...sd,
                    jobId: h.jobId,
                    imageUrl: sd.imageUrl || h.imageUrl,
                    rawImageUrl: sd.rawImageUrl || h.rawImageUrl,
                    annotations: Array.isArray(sd.annotations) ? sd.annotations : [],
                  });
                  setActiveJobId(h.jobId);
                })();
              }}
              onSelectConstellation={(code) => {
                console.log('Selected constellation:', code);
              }}
            />
          </section>
        )}
      </main>

      {/* Footer */}
      <footer
        className={`bg-slate-900 border-t border-slate-800 text-xs text-slate-400 ${
          isViewportLocked ? 'shrink-0 py-1.5 mt-0' : 'py-6 mt-12'
        }`}
      >
        <div className="max-w-[1440px] mx-auto px-3 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-3">
          <button
            type="button"
            onClick={handleResetHome}
            title="AstroPlate 홈으로 초기화 (메인 화면으로 이동)"
            className="flex items-center space-x-2 text-left hover:text-white transition-colors cursor-pointer group"
          >
            <Telescope className="w-4 h-4 text-sky-400 group-hover:text-sky-300 transition-colors" />
            <span className="font-semibold text-slate-300 group-hover:text-white transition-colors">AstroPlate Platform</span>
            <span>— 실시간 Astrometry.net API &amp; IAU 성도 별자리 매칭 시스템</span>
          </button>
          <div className="flex items-center space-x-4">
            <button
              onClick={() => setIsAccountJobsDrawerOpen(true)}
              className="hover:text-sky-400 transition-colors flex items-center gap-1 cursor-pointer"
              title="Astrometry.net 및 로컬 솔빙 작업 히스토리 열기"
            >
              <Database className="w-3 h-3 text-sky-400" />
              <span>작업 히스토리 ({accountJobs.length})</span>
            </button>
            <a
              href="https://nova.astrometry.net/api_help"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-sky-400 transition-colors"
            >
              Astrometry API Help
            </a>
            <a
              href={simbadHomeUrl()}
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-sky-400 transition-colors"
            >
              CDS SIMBAD
            </a>
          </div>
        </div>
      </footer>

      {/* Upload & Solve Modal */}
      <UploadPlateSolveModal
        isOpen={isUploadModalOpen}
        onClose={() => {
          setIsUploadModalOpen(false);
          setModalInitialFile(null);
          setModalInitialUrl('');
          setModalInitialJobId('');
          setModalInitialTab('upload');
          setModalInitialHint('');
        }}
        onSolveSuccess={(jobId, imgUrl, originalFile) => {
          if (originalFile) void putJobImage(jobId, 'original', originalFile, originalFile.name);
          loadJobData(jobId, imgUrl, true);
        }}
        onLocalSolveSuccess={(solvedResult, originalFile) => {
          // 처음 올린 파일(FITS·TIFF 포함)을 그대로 보관 → 나중에 원본으로 다시 분석
          if (originalFile) void putJobImage(solvedResult.jobId, 'original', originalFile, originalFile.name);
          setSolvedData(solvedResult);
          setActiveJobId(solvedResult.jobId);
          setActiveMainTab('photo');
          setErrorNotice(null);
          setLoading(false);
          saveToAccountJobs(solvedResult, solvedResult.rawImageUrl);
        }}
        hasApiKey={hasApiKey}
        initialFile={modalInitialFile}
        initialUrl={modalInitialUrl}
        initialJobId={modalInitialJobId}
        initialTab={modalInitialTab}
        initialHint={modalInitialHint}
        accountJobs={accountJobs}
      />

      {/* My Astrometry Account Jobs Drawer */}
      <MyAccountJobsDrawer
        isOpen={isAccountJobsDrawerOpen}
        onClose={() => setIsAccountJobsDrawerOpen(false)}
        jobs={accountJobs}
        activeJobId={activeJobId}
        onSelectJob={(jobId) => loadJobData(jobId, undefined, true)}
        onReAnalyzeJob={async (item) => {
          loadJobData(item.jobId, item.rawImageUrl, true);
          // 보관해 둔 원본 파일이 있으면 그것으로 (FITS·TIFF 의 선형 값까지 다시 계산)
          const original = await getOriginalFile(item.jobId);
          setModalInitialJobId(String(item.jobId));
          if (original) {
            setModalInitialFile(original);
            setModalInitialUrl('');
            setModalInitialTab('upload');
          } else {
            const targetUrl =
              item.rawImageUrl ||
              item.imageUrl ||
              `/api/astrometry/image-proxy/${item.jobId}/original`;
            setModalInitialFile(null);
            setModalInitialUrl(targetUrl);
            setModalInitialTab('url');
          }
          setIsUploadModalOpen(true);
        }}
        onDeleteJob={handleDeleteAccountJob}
        onClearAllJobs={handleClearAllAccountJobs}
      />

      {/* CDS SIMBAD Real-time Database Inspector Modal */}
      <SimbadInspectorModal
        targetName={selectedTargetForSimbad}
        onClose={() => setSelectedTargetForSimbad(null)}
      />

      {/* Dual-Index (Tycho-2 Wide-Field vs Gaia DR3 Deep-Sky) Catalog & Download Modal */}
      <DualIndexCatalogModal
        isOpen={isDualIndexModalOpen}
        onClose={() => setIsDualIndexModalOpen(false)}
        solvedData={solvedData}
      />
    </div>
  );
}
