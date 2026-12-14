import React, { useMemo, useState } from 'react';
import { Aperture, Gauge, Info } from 'lucide-react';
import type { SolvedAstroData } from '../types/astronomy';
import { computeSqm } from '../utils/imageQuality';

/**
 * 영상 품질·측광 패널 (ASTAP 의 Aberration inspector · Photometry · SQM 을 참고)
 */
export const ImageQualityPanel: React.FC<{ data: SolvedAstroData }> = ({ data }) => {
  const q = data.imageQuality;
  const ph = q?.photometry ?? null;
  const ab = q?.aberration ?? null;
  const [pedestalText, setPedestalText] = useState<string>(() => String(ph?.pedestalDefault ?? 0));

  // 처리 영상 px → 원본 px
  const toSrc =
    data.calibration?.source_width && data.imageWidth ? data.calibration.source_width / data.imageWidth : 1;

  const sqm = useMemo(() => {
    if (!ph || ph.zeroPoint === null || !ph.pixscaleArcsec || !ph.linear) return null;
    const ped = Number(pedestalText);
    return computeSqm({
      zeroPoint: ph.zeroPoint,
      skyBackground: ph.skyBackground,
      pedestal: Number.isFinite(ped) ? ped : 0,
      pixscaleArcsec: ph.pixscaleArcsec,
      extinctionMag: ph.extinctionMag,
    });
  }, [ph, pedestalText]);

  if (!q) return null;

  const fmt = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
  const hfdArc = (px: number | null | undefined) =>
    px !== null && px !== undefined && ph?.pixscaleArcsec ? `${(px * ph.pixscaleArcsec).toFixed(1)}″` : '';
  const tiltColor =
    ab?.tiltPct === null || ab?.tiltPct === undefined
      ? 'text-slate-400'
      : ab.tiltPct < 10
      ? 'text-emerald-300'
      : ab.tiltPct < 20
      ? 'text-amber-300'
      : 'text-rose-300';

  const gridMin = ab ? Math.min(...ab.grid.map((c) => c.hfdMedianPx ?? Infinity)) : 0;
  const gridMax = ab ? Math.max(...ab.grid.map((c) => c.hfdMedianPx ?? -Infinity)) : 1;
  const cellColor = (v: number | null) => {
    if (v === null || !Number.isFinite(gridMin) || gridMax <= gridMin) return 'rgba(51,65,85,0.5)';
    const t = (v - gridMin) / (gridMax - gridMin);
    // 작을수록(선명) 초록, 클수록 빨강
    const r = Math.round(40 + 190 * t);
    const g = Math.round(180 - 120 * t);
    return `rgba(${r},${g},90,0.55)`;
  };

  const linear = !!ph?.linear;
  const approx = ph?.approx ?? null;

  return (
    <section
      aria-label="사진 품질과 밝기"
      className="bg-slate-900/80 rounded-2xl p-4 sm:p-5 border border-slate-800 shadow-xl space-y-5"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-xl bg-slate-800 border border-slate-700">
            <Aperture className="w-4 h-4 text-emerald-300" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-white">사진 품질 · 밝기</h3>
            <p className="text-[11px] text-slate-400">별 {q.measuredStars}개를 재서 초점·기울어짐과 등급을 계산했습니다 (ASTAP 방식)</p>
          </div>
        </div>
        <span
          className={`text-[11px] px-2 py-1 rounded-md border ${
            linear ? 'border-emerald-700/60 text-emerald-200 bg-emerald-950/40' : 'border-amber-700/60 text-amber-200 bg-amber-950/30'
          }`}
        >
          {linear ? '선형 원본(FITS·16/32비트 TIFF) · 측정값' : '스트레치된 사진 · 참고값'}
        </span>
      </header>

      {/* 1. 초점·광학 */}
      <div className="space-y-3">
        <h4 className="text-xs font-bold text-emerald-300">초점과 광학</h4>
        {ab ? (
          <div className="grid gap-4 md:grid-cols-[1fr_auto]">
            <div className="space-y-3">
              <div className="grid grid-cols-2 xl:grid-cols-4 gap-2 text-[11px]">
                <Stat label="별 크기 (HFD 중앙값)" value={`${fmt(ab.hfdMedianPx * toSrc)} px`} sub={hfdArc(ab.hfdMedianPx) || undefined} />
                <Stat
                  label="센서 기울어짐 (틸트)"
                  value={ab.tiltPct !== null ? `${fmt(ab.tiltPct, 1)}%` : '—'}
                  sub={ab.tiltClass ? `${ab.tiltClass}${ab.worstCorner ? ` · ${ab.worstCorner}` : ''}` : '모서리 별 부족'}
                  valueClass={tiltColor}
                />
                <Stat
                  label="가장자리 번짐"
                  value={ab.offAxisAberrationPx !== null ? `${ab.offAxisAberrationPx > 0 ? '+' : ''}${fmt(ab.offAxisAberrationPx * toSrc)} px` : '—'}
                  sub={ab.offAxisAberrationPct !== null ? `가운데보다 ${fmt(Math.abs(ab.offAxisAberrationPct), 0)}% ${ab.offAxisAberrationPct >= 0 ? '큼' : '작음'}` : '가운데·가장자리 별 부족'}
                />
                <Stat label="잰 별" value={`${ab.starsUsed}개`} sub={`SNR ${ab.snrThreshold} 이상`} />
              </div>
              {ab.gradientDirectionDeg !== null && ab.gradientSpanPx !== null && (
                <p className="text-[11px] text-slate-300">
                  별이 커지는 쪽: 사진 위쪽에서 시계방향 <strong className="font-mono">{fmt(ab.gradientDirectionDeg, 0)}°</strong> · 양끝 차이{' '}
                  <span className="font-mono">{fmt(ab.gradientSpanPx * toSrc)} px</span>
                </p>
              )}
              <p className="text-[10px] text-slate-500 leading-relaxed">
                틸트 = (가장 나쁜 모서리 − 가장 좋은 모서리) ÷ 중앙값. 5% 미만 없음 · 10% 미만 거의 없음 · 15% 미만 약함 · 20% 미만 보통 · 30% 미만 심함 · 그 이상
                매우 심함.
              </p>
            </div>
            {/* 9분할 지도 */}
            <figure className="w-full md:w-[220px]">
              <div className="grid grid-cols-3 gap-1">
                {ab.grid.map((c) => (
                  <div
                    key={`${c.row}${c.col}`}
                    className="rounded-md text-center py-1.5 border border-slate-700/60"
                    style={{ background: cellColor(c.hfdMedianPx) }}
                  >
                    <div className="text-[12px] font-mono text-white">{c.hfdMedianPx !== null ? fmt(c.hfdMedianPx * toSrc) : '—'}</div>
                    <div className="text-[9px] text-slate-200/80">
                      {c.ellipticityMedian !== null ? `e ${fmt(c.ellipticityMedian)} · ` : ''}
                      {c.count}개
                    </div>
                  </div>
                ))}
              </div>
              <figcaption className="mt-1 text-[10px] text-slate-400">9칸별 별 크기(px) · e 는 찌그러짐. 초록일수록 선명</figcaption>
            </figure>
          </div>
        ) : (
          <p className="text-[11px] text-slate-400">잴 수 있는 별(SNR 10 이상, 포화되지 않은 별)이 8개보다 적습니다.</p>
        )}
      </div>

      {/* 2. 등급·밤하늘 밝기 */}
      <div className="space-y-3 border-t border-slate-800 pt-4">
        <h4 className="text-xs font-bold text-sky-300 flex items-center gap-1.5">
          <Gauge className="w-3.5 h-3.5" /> 등급과 밤하늘 밝기
        </h4>

        {linear && ph ? (
          <>
            <div className="grid grid-cols-2 xl:grid-cols-4 gap-2 text-[11px]">
              <Stat
                label="한계등급 (SNR 7)"
                value={ph.limitingMag !== null ? `${fmt(ph.limitingMag, 1)}등급` : '—'}
                sub="이 사진에서 보이는 가장 어두운 별"
                valueClass="text-sky-200"
              />
              <Stat
                label="밤하늘 밝기 (SQM)"
                value={sqm !== null ? fmt(sqm, 2) : '—'}
                sub={`mag/arcsec² · 소광 +${fmt(ph.extinctionMag, 2)}${ph.altitudeDeg !== null ? ` (고도 ${fmt(ph.altitudeDeg, 0)}°)` : ' (천정 가정)'}`}
                valueClass="text-indigo-200"
              />
              <Stat
                label="측광 영점"
                value={ph.zeroPoint !== null ? fmt(ph.zeroPoint, 3) : '—'}
                sub={
                  ph.zeroPoint !== null
                    ? `σ ${fmt(ph.zeroPointSigma, 2)} · 기준 별 ${ph.referenceStarsUsed}/${ph.referenceStarsTotal}개`
                    : `기준 별 ${ph.referenceStarsTotal}개 (3개 이상 필요)`
                }
              />
              <Stat label="배경" value={`${fmt(ph.skyBackground, 1)} ADU`} sub={`잡음 σ ${fmt(ph.skyBackgroundSigma, 1)}`} />
            </div>
            <label className="flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
              다크 평균값(페데스탈, ADU)
              <input
                type="number"
                value={pedestalText}
                onChange={(e) => setPedestalText(e.target.value)}
                className="w-24 bg-slate-900 border border-slate-700 rounded px-2 py-0.5 text-white font-mono"
              />
              <span className="text-slate-500">입력하면 SQM 이 다시 계산됩니다</span>
            </label>
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 xl:grid-cols-4 gap-2 text-[11px]">
              <Stat
                label="한계등급 (어림)"
                value={approx?.limitingMag != null ? `약 ${fmt(approx.limitingMag, 1)}등급` : '—'}
                sub={approx ? '찍힌 별 중 어두운 쪽 5% 기준' : '맞춘 기준 별이 5개보다 적음'}
                valueClass="text-sky-200"
              />
              <Stat
                label="등급 맞춤 오차"
                value={approx ? `±${fmt(approx.sigma, 2)}등급` : '—'}
                sub={approx ? `기준 별 ${approx.used}개 · 기울기 ${fmt(approx.slope, 2)}` : undefined}
              />
              <Stat label="밤하늘 밝기 (SQM)" value="원본 필요" sub="밝기가 바뀐 사진은 잴 수 없음" valueClass="text-slate-400" />
              <Stat label="측광 영점" value="원본 필요" sub="선형 원본에서만 하나로 정해짐" valueClass="text-slate-400" />
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              이 사진은 밝기를 늘려(스트레치) 저장되어 등급을 정확히 맞출 수 없습니다. 위 값은 카탈로그 별과 비교해 어림한 참고값입니다. 밤하늘
              밝기와 정확한 한계등급은 FITS 원본이나 스택 직후 저장한 16·32비트 TIFF 를 올리면 계산됩니다.
            </p>
          </>
        )}

        {ph && ph.sqmWarnings.length > 0 && linear && (
          <ul className="text-[10px] text-amber-200/90 list-disc pl-4 space-y-0.5">
            {ph.sqmWarnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
        {ph?.passbandNote && <p className="text-[10px] text-slate-500">기준 등급: {ph.passbandNote}</p>}
      </div>

      {q.notes.filter((n) => !n.startsWith('JPEG/PNG')).map((n) => (
        <p key={n} className="flex items-start gap-2 text-[11px] text-amber-200">
          <Info className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          {n}
        </p>
      ))}
    </section>
  );
};

const Stat: React.FC<{ label: string; value: string; sub?: string; valueClass?: string }> = ({ label, value, sub, valueClass }) => (
  <div className="bg-slate-900/70 rounded-lg border border-slate-800 px-2.5 py-2">
    <div className="text-[10px] text-slate-400">{label}</div>
    <div className={`text-sm font-mono font-bold ${valueClass ?? 'text-white'}`}>{value}</div>
    {sub && <div className="text-[10px] text-slate-400">{sub}</div>}
  </div>
);
