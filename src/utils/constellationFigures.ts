/**
 * 88개 IAU 별자리 선 (public/catalogs/constellations/lines.json, 런타임에 불러옴).
 *
 * 앱 번들 안의 CONSTELLATION_FIGURES 는 31개 별자리(174개 선)뿐이라, 큰곰자리도 북두칠성만
 * 있었다. 목록 원칙(목록은 public/catalogs 에 따로 두고 메인 번들에 넣지 않는다)에 따라
 * 전체 별자리 선은 목록 폴더에서 받고, 받기 전·실패 시에는 내장 31개를 그대로 쓴다.
 */
import { useEffect, useState } from 'react';
import { CONSTELLATION_FIGURES, type ConstellationFigure } from '../data/celestialCatalog';
import { fetchCatalogJson } from './catalogStore';

interface LinesFile {
  source?: string;
  constellations: {
    code: string;
    nameKo: string;
    nameEn: string;
    centerRaDeg: number;
    centerDecDeg: number;
    lines: [number, number, number, number][];
  }[];
}

let full: ConstellationFigure[] | null = null;
let loading: Promise<ConstellationFigure[]> | null = null;
const listeners = new Set<() => void>();

/** 지금 쓸 수 있는 별자리 선 (전체 88개를 받았으면 그것, 아니면 내장 31개) */
export function getConstellationFigures(): ConstellationFigure[] {
  return full ?? CONSTELLATION_FIGURES;
}

export function loadConstellationFigures(): Promise<ConstellationFigure[]> {
  if (full) return Promise.resolve(full);
  if (!loading) {
    loading = fetchCatalogJson<LinesFile>('constellations/lines.json')
      .then((file) => {
        const builtin = new Map(CONSTELLATION_FIGURES.map((f) => [f.code, f]));
        const list: ConstellationFigure[] = (file?.constellations || [])
          .filter((c) => c && c.code && Array.isArray(c.lines) && c.lines.length > 0)
          .map((c) => {
            const b = builtin.get(c.code);
            return {
              code: c.code,
              nameKo: c.nameKo || b?.nameKo || c.code,
              nameEn: c.nameEn || b?.nameEn || c.code,
              family: b?.family || '',
              centerRaDeg: c.centerRaDeg,
              centerDecDeg: c.centerDecDeg,
              lines: c.lines,
            };
          });
        // 목록 파일이 비었거나 망가졌으면 내장 31개를 그대로 쓴다
        if (list.length < CONSTELLATION_FIGURES.length) return CONSTELLATION_FIGURES;
        full = list;
        for (const fn of listeners) fn();
        return list;
      })
      .catch(() => {
        loading = null;
        return CONSTELLATION_FIGURES;
      });
  }
  return loading;
}

/** React: 전체 별자리 선을 받으면 다시 그린다 */
export function useConstellationFigures(): ConstellationFigure[] {
  const [figs, setFigs] = useState<ConstellationFigure[]>(getConstellationFigures);
  useEffect(() => {
    const update = () => setFigs(getConstellationFigures());
    listeners.add(update);
    void loadConstellationFigures().then(update);
    return () => {
      listeners.delete(update);
    };
  }, []);
  return figs;
}
