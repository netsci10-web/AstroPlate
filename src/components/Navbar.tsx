import React from 'react';
import { Telescope, History, Hash, Upload, Sun, Moon } from 'lucide-react';

export type GlobalAppTheme = 'deep_space' | 'daylight';

interface NavbarProps {
  onOpenUpload: () => void;
  onOpenJobInput: () => void;
  onOpenAccountJobs: () => void;
  onOpenDualIndex?: () => void;
  onReset?: () => void;
  accountJobsCount: number;
  hasApiKey: boolean;
  globalTheme: GlobalAppTheme;
  onToggleTheme: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  onOpenUpload,
  onOpenJobInput,
  onOpenAccountJobs,
  onReset,
  accountJobsCount,
  globalTheme,
  onToggleTheme,
}) => {
  const isDaylight = globalTheme === 'daylight';

  // 보조 버튼 공통 모양: 좁은 화면에서는 아이콘만
  const ghost =
    'h-9 min-w-9 px-2 sm:px-3 rounded-lg text-slate-200 hover:text-white hover:bg-slate-800 border border-slate-800 hover:border-slate-700 flex items-center justify-center gap-1.5 text-xs font-medium transition-colors cursor-pointer';

  return (
    <header className="bg-slate-950/95 backdrop-blur border-b border-slate-800 text-white sticky top-0 z-40">
      <div className="max-w-[1440px] mx-auto px-3 sm:px-6 lg:px-8">
        <div className="flex items-center justify-between gap-2 h-14 sm:h-16">
          {/* 로고: 누르면 처음 화면으로 */}
          <button
            type="button"
            onClick={onReset}
            aria-label="AstroPlate 처음 화면으로"
            className="flex items-center gap-2.5 text-left rounded-xl p-1 -m-1 hover:bg-slate-900 transition-colors cursor-pointer min-w-0"
          >
            <span className="w-9 h-9 rounded-xl bg-slate-900 border border-slate-700 flex items-center justify-center shrink-0">
              <Telescope className="w-5 h-5 text-amber-400" />
            </span>
            <span className="min-w-0">
              <span className="block font-bold text-[17px] leading-tight tracking-tight text-slate-100">AstroPlate</span>
              <span className="hidden sm:block text-xs text-slate-400 truncate">천체사진 위치 찾기 · 성도 맞추기</span>
            </span>
          </button>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={isDaylight ? '어두운 화면으로' : '밝은 화면으로'}
              data-tip={isDaylight ? '어두운 화면 (밤 관측용)' : '밝은 화면 (낮용)'}
              className={ghost}
            >
              {isDaylight ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-sky-400" />}
            </button>

            <button
              type="button"
              onClick={onOpenAccountJobs}
              aria-label="작업 기록"
              data-tip="작업 기록"
              className={`${ghost} relative`}
            >
              <History className="w-4 h-4 text-sky-400" />
              <span className="hidden md:inline">작업 기록</span>
              {accountJobsCount > 0 && (
                <span className="absolute -top-1.5 -right-1.5 md:static md:ml-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-sky-500 text-slate-950 text-[10px] font-bold leading-[18px] text-center">
                  {accountJobsCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={onOpenJobInput}
              aria-label="Job ID로 불러오기"
              data-tip="Astrometry.net Job ID로 불러오기"
              className={ghost}
            >
              <Hash className="w-4 h-4 text-slate-300" />
              <span className="hidden md:inline">Job ID</span>
            </button>

            {/* 주요 동작 하나만 금빛 */}
            <button
              type="button"
              onClick={onOpenUpload}
              aria-label="새 사진 분석"
              className="h-9 px-3 sm:px-4 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs sm:text-sm font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Upload className="w-4 h-4" />
              <span className="hidden sm:inline">새 사진 분석</span>
            </button>
          </div>
        </div>
      </div>
    </header>
  );
};
