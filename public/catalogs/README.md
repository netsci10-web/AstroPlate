# AstroPlate 목록·인덱스 폴더 (`public/catalogs`)

항성 목록, 천체 대상 목록, 플레이트 솔빙 인덱스를 앱 본체와 분리해 두는 곳입니다.
앱(JS 번들)에는 들어가지 않고, 필요할 때만 브라우저가 내려받습니다(첫 화면 속도에 영향 없음).

| 경로 | 내용 | 언제 받나 |
|---|---|---|
| `objects/dso.json` | 심우주 천체 약 2만 개: Messier, Caldwell, NGC, IC, Barnard, Sharpless, LBN, LDN, Collinder, Melotte, Trumpler, Stock, Ruprecht, vdB, RCW, Ced, Arp, HCG, 행성상성운(PK/PN G), 초신성 잔해 등 교차 번호, 영어·한국어 이름, 크기·등급 | 솔빙 후 주석, 이름 힌트 |
| `objects/featured_dso.json` | 대표 천체 목록 (한국어 이름, **직접 편집**) | 솔빙 시작 시 |
| `stars/named_stars.json` | IAU 고유명·바이어·플램스티드 별 약 3,400개 (한국어 고유명 포함) | 솔빙 후 별 이름 |
| `stars/hip_hd.json` | HIP → HD 번호 약 9.9만 쌍 | 솔빙 후 별 이름 |
| `index/reference_fields.json` | 대상별 망원 기준 필드 (**직접 편집**) | 솔빙 시작 시 |
| `index/gaia_dr3_deepsky_index.json` | Gaia DR3 대상별 필드 인덱스 (VizieR I/355) | 솔빙 시작 시 |
| `index/tycho2_wide_index.json` | Tycho-2 밝은 별 인덱스 (VizieR I/259) | 솔빙 시작 시 |
| `index/allsky/*` | 전천 quad 해시 인덱스 (약 14MB) | 내장 필드로 안 풀릴 때 |
| `manifest.json` | 모든 파일의 sha256, 출처 커밋, 인덱스가 만들어진 목록 | 항상 (작음) |

## 목록을 바꾸면 인덱스도 함께 다시 만들기

```bash
pip install numpy scipy astropy-healpix
npm run catalogs:build     # 출처 받기 → 목록 → 인덱스(전천 + Gaia 필드) → manifest
npm run catalogs:check     # 목록과 인덱스가 맞는지 확인
```

`npm run build` 는 먼저 `catalogs:check` 를 실행합니다. 목록 파일(직접 편집하는 두 파일 포함)을 고치고 인덱스를 다시 만들지 않으면
빌드가 멈추고 `npm run catalogs:build` 를 하라고 알려 줍니다. 그래서 목록과 인덱스가 서로 어긋난 채로 배포되지 않습니다.

## 출처와 이용 조건

- **Stellarium** (https://github.com/Stellarium/stellarium, GPL-2.0-or-later): DSO 카탈로그·이름(`nebulae/default`), 별(`stars/hip_gaia3`: Hipparcos + Gaia DR3, V ≲ 10.5, epoch J2016.0), 한국어 번역(`po/*/ko.po`)
- **OpenNGC** (https://github.com/mattiaverga/OpenNGC, CC-BY-SA-4.0): NGC/IC 일반 이름 보강
- **HYG Database v4.1** (https://github.com/astronexus/HYG-Database, CC-BY-SA-4.0): 별 고유명·바이어·플램스티드·HD
- **Gaia DR3**: ESA/Gaia/DPAC (https://www.cosmos.esa.int/gaia), CDS VizieR I/355
- **Tycho-2**: Høg et al. 2000, CDS VizieR I/259

저장소 라이선스를 정할 때 위 조건(특히 Stellarium 데이터의 GPL, OpenNGC·HYG 의 CC-BY-SA 표시 의무)을 함께 고려해야 합니다.
