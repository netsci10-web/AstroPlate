import React from 'react';
import { ASTRO_FILE_FORMATS_LABEL } from '../utils/astroImageFiles';
import { Telescope, Sparkles, ShieldCheck, Clock } from 'lucide-react';
import { SolvedAstroData } from '../types/astronomy';

interface EmptyStateProps {
  onStartUpload: (file: File) => void;
  onSubmitUrl: (url: string) => void;
  onSubmitJobId: (jobId: string) => void;
  onSelectSampleJob?: (sample: SolvedAstroData) => void;
  hasApiKey: boolean;
}

export const EmptyState: React.FC<EmptyStateProps> = ({ onStartUpload }) => {
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onStartUpload(file);
    }
  };

  return (
    <div className="w-full max-w-4xl mx-auto h-full min-h-0 flex flex-col justify-center">
      {/* Main Full-Viewport Card */}
      <div
        className="flex-1 min-h-0 max-h-[580px] bg-slate-900 border border-slate-800 rounded-2xl sm:rounded-3xl p-3 sm:p-5 shadow-2xl flex flex-col gap-3 overflow-hidden"
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
      >
        {/* 첫 화면 장면 그림 — 그림 위에 사진 파일을 끌어다 놓아도 분석이 시작된다 */}
        <figure className="relative flex-1 min-h-0 overflow-hidden rounded-xl sm:rounded-2xl border border-slate-800 bg-[#070b14]">
          <img
            src={`${import.meta.env.BASE_URL}hero/plate-solving-scene-1280.webp`}
            srcSet={`${import.meta.env.BASE_URL}hero/plate-solving-scene-1280.webp 1280w, ${import.meta.env.BASE_URL}hero/plate-solving-scene-2560.webp 2560w`}
            sizes="(min-width: 1024px) 860px, 100vw"
            width={2560}
            height={1600}
            alt="밤하늘 아래 전망대의 굴절망원경과, 오리온자리 주변 성도 위에 플레이트 솔빙 결과(적경·적위, 화각, 매칭된 별 수)가 겹쳐 표시된 장면"
            className="block w-full h-full object-cover object-center"
            draggable={false}
          />
          {/* Central Hero Overlay */}
          <div className="absolute inset-0 bg-[#070b14]/35 flex items-center justify-center p-4 pb-16 sm:p-8 sm:pb-20">
            <div className="text-center space-y-2.5 sm:space-y-3 max-w-2xl bg-[#070b14]/65 backdrop-blur-sm border border-[#78bfff]/20 rounded-2xl px-5 py-4 sm:px-8 sm:py-6 shadow-2xl">
              <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-[#0d1424]/90 border border-[#26324d] p-0.5 mx-auto flex items-center justify-center">
                <div className="w-full h-full bg-[#070b14] rounded-[14px] flex items-center justify-center">
                  <Telescope className="w-6 h-6 sm:w-7 sm:h-7 text-[#78bfff]" />
                </div>
              </div>
              <h1 className="text-xl sm:text-3xl font-black text-[#ffffff] tracking-tight drop-shadow">
                천체 사진 성도 매칭 &amp; 정밀 좌표 분석
              </h1>
              <p className="text-xs sm:text-sm text-[#d9e0ec] max-w-xl mx-auto leading-relaxed">
                밤하늘 성야 및 천체 사진을 입력하면 <strong className="text-[#98cdf8] font-bold">로컬 엔진</strong>을 통해 적경/적위 좌표를 추출하고, IAU 성도 및 별자리 연결선을 실시간으로 자동 매칭합니다.
              </p>
            </div>
          </div>
          {/* Bottom Drag & Drop / Supported Formats Overlay */}
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#070b14]/90 via-[#070b14]/65 to-transparent px-4 sm:px-6 pt-8 pb-3.5 sm:pb-4 text-center">
            <p className="text-xs sm:text-sm text-[#e2e8f0] drop-shadow">
              새 사진 분석 버튼을 눌러 분석을 시작하세요.
              <span className="block text-[11px] sm:text-xs text-[#94a3b8] mt-0.5">
                {ASTRO_FILE_FORMATS_LABEL}
              </span>
            </p>
          </div>
        </figure>

        {/* Feature Highlights Footer */}
        <div className="shrink-0 hidden sm:grid pt-2.5 border-t border-slate-800/80 sm:grid-cols-3 gap-3 text-xs text-slate-400">
          <div className="flex items-center space-x-2">
            <Sparkles className="w-4 h-4 text-sky-400 shrink-0" />
            <span>별자리 선 &amp; 항성 자동 매칭</span>
          </div>
          <div className="flex items-center space-x-2">
            <Clock className="w-4 h-4 text-indigo-400 shrink-0" />
            <span>분석했던 사진 자동 영구 보관</span>
          </div>
          <div className="flex items-center space-x-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>실시간 WCS 정밀 천체 좌표계</span>
          </div>
        </div>
      </div>
    </div>
  );
};
