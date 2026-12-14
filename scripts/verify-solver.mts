/**
 * 로컬 플레이트 솔버 회귀 테스트 (브라우저 없이 Node 에서 실행)
 *   npx tsx scripts/verify-solver.mts
 *
 * 1) 실제 카탈로그(Tycho-2 / Gaia DR3)로 알려진 WCS 의 합성 별 목록을 만들어 블라인드 솔빙 → 중심/축척/회전/패리티 오차 확인
 * 2) 무작위 별 배치(실제 하늘이 아님)를 넣어 '해를 찾았다'고 잘못 답하지 않는지(위양성) 확인
 */
import { useFileCatalogs, readCatalogJson } from './node-catalog-loader.mts';
await useFileCatalogs();
const solver = await import('../src/utils/localPlateSolver.ts');
const allSky = await import('../src/utils/allSkyIndex.ts');
const sipMod = await import('../src/utils/wcsSip.ts');
await solver.ensureSolverCatalogsLoaded();
const idx = (await allSky.loadAllSkyIndex())!;
const cm = await import('../src/utils/coordinateMath.ts');
const tycho = readCatalogJson('index/tycho2_wide_index.json');
const gaia = readCatalogJson('index/gaia_dr3_deepsky_index.json');

let seed = 99;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const W = 1280;
const H = 720;

function makeField(cat: { ra: number; dec: number; mag: number }[], cal: any, nDistract: number) {
  const out: any[] = [];
  for (const s of cat) {
    const p = cm.skyCoordsToPixel(s.ra, s.dec, W, H, cal.ra, cal.dec, cal.pixscale, cal.orientation, cal.parity);
    if (!p || p.x < 13 || p.y < 13 || p.x > W - 13 || p.y > H - 13) continue;
    out.push({ x: p.x + gauss() * 0.7, y: p.y + gauss() * 0.7, flux: 1e6 * Math.pow(10, -0.4 * s.mag), peak: 100, radius: 2, instMag: s.mag });
  }
  const minFlux = Math.min(...out.map((o) => o.flux));
  for (let i = 0; i < nDistract; i++) out.push({ x: 15 + rnd() * (W - 30), y: 15 + rnd() * (H - 30), flux: minFlux * (0.3 + rnd()), peak: 50, radius: 2, instMag: 12 });
  return out.sort((a, b) => b.flux - a.flux).slice(0, 350);
}

const tyc = tycho.stars.map((s: any) => ({ ra: s.raDeg, dec: s.decDeg, mag: s.vtMag }));
const gaiaField = (id: string) => gaia.fields.find((f: any) => f.fieldId === id).stars.map((s: any) => ({ ra: s.raDeg, dec: s.decDeg, mag: s.gMag }));
const cases = [
  { name: '광각 카시오페이아 (Tycho-2)', cat: tyc, cal: { ra: 15, dec: 60, pixscale: 70, orientation: 30, parity: 1 }, nd: 60 },
  { name: '광각 오리온 좌우반전 (Tycho-2)', cat: tyc, cal: { ra: 83, dec: 0, pixscale: 60, orientation: 300, parity: -1 }, nd: 60 },
  { name: '망원 M31 좌우반전 (Gaia DR3)', cat: gaiaField('and_m31'), cal: { ra: 10.75, dec: 41.2, pixscale: 5.5, orientation: 250, parity: -1 }, nd: 120 },
  { name: '망원 M13 (Gaia DR3)', cat: gaiaField('her_m13'), cal: { ra: 250.42, dec: 36.46, pixscale: 3.0, orientation: 75, parity: 1 }, nd: 120 },
  // 좁은 화각 (대각선 약 0.8°): 예전에는 내장 필드 반경(1.2°)의 85% 보다 작은 화각을 시험하지 않아 풀지 못했다
  { name: '협시야 M36 대각선 0.8° (Gaia DR3)', cat: gaiaField('aur_m36'), cal: { ra: 84.075, dec: 34.14, pixscale: 2.0, orientation: 200, parity: 1 }, nd: 40 },
];

let failures = 0;
for (const c of cases) {
  const stars = makeField(c.cat, c.cal, c.nd);
  const r = await solver.runBlindGeometricQuadSolveAsync(stars, W, H);
  if (!r) {
    failures++;
    console.log(`✗ ${c.name}: 해 없음`);
    continue;
  }
  const k = r.calibration;
  const centerPx = (cm.angularSeparation(k.ra, k.dec, c.cal.ra, c.cal.dec) * 3600) / c.cal.pixscale;
  const scaleErr = Math.abs(k.pixscale / c.cal.pixscale - 1) * 100;
  const oriErr = Math.abs(((k.orientation - c.cal.orientation + 540) % 360) - 180);
  const ok = centerPx < 1.5 && scaleErr < 0.5 && oriErr < 0.3 && k.parity === c.cal.parity;
  if (!ok) failures++;
  console.log(`${ok ? '✓' : '✗'} ${c.name}: 중심오차 ${centerPx.toFixed(2)}px, 축척오차 ${scaleErr.toFixed(3)}%, 회전오차 ${oriErr.toFixed(3)}°, 패리티 ${k.parity}, 일치 ${r.verifiedPairs.length}개, log-odds ${r.logOdds.toFixed(1)}`);
}

// 전천 인덱스: 내장 필드가 없는 하늘(무작위 위치)의 DWARF급 화각(약 2.1°×1.2°, 6″/px) 합성 영상
{
  // 앞쪽 시험이 늘어나도 이 시험의 입력이 바뀌지 않도록 난수 씨앗을 고정
  seed = 4242;
  let ok = 0;
  const N = 8;
  for (let t = 0; t < N; t++) {
    // 은하면 근처(별이 많은 곳)와 먼 곳을 섞어 고른 위치
    const ra = [287, 310, 60, 100, 250, 15, 200, 170][t];
    const dec = [5, 42, 25, -20, 36, 60, -45, 10][t];
    const cal = { ra, dec, pixscale: 6, orientation: rnd() * 360, parity: t % 2 ? -1 : 1 };
    const cone = allSky.queryAllSkyCone(idx, ra, dec, 1.4).map((i) => ({ ra: idx.ra[i], dec: idx.dec[i], mag: idx.mag[i] }));
    const stars = makeField(cone, cal, 120);
    const r = await allSky.solveWithAllSkyIndex(idx, stars, W, H);
    if (r && (cm.angularSeparation(r.calibration.ra, r.calibration.dec, ra, dec) * 3600) / 6 < 2 && r.calibration.parity === cal.parity) ok++;
  }
  // 힌트 없는 전천 탐색은 10초 제한 안에서 약 60~80% 성공 (2026-12 측정, main 과 같음). 실패는 모두 시간 초과.
  const pass = ok >= 5;
  if (!pass) failures++;
  console.log(`${pass ? '✓' : '✗'} 전천 quad 인덱스 블라인드 솔빙: ${ok}/${N} (인덱스 별 ${idx.meta.starCount.toLocaleString()}개, quad ${idx.meta.quadCount.toLocaleString()}개)`);
}

// 힌트 좌표가 틀렸을 때: 3° → 6° → 12° → 24° 로 넓혀 가며 찾는지 (ASTAP 의 바깥쪽 나선 탐색)
{
  const ra = 310;
  const dec = 42;
  const cal = { ra, dec, pixscale: 6, orientation: 123, parity: 1 };
  const cone = allSky.queryAllSkyCone(idx, ra, dec, 1.4).map((i) => ({ ra: idx.ra[i], dec: idx.dec[i], mag: idx.mag[i] }));
  const stars = makeField(cone, cal, 120);
  const t0 = Date.now();
  const near = await allSky.solveWithAllSkyIndex(idx, stars, W, H, { center: { raDeg: ra + 1, decDeg: dec - 1, radiusDeg: 3, maxRadiusDeg: 24 } });
  const t1 = Date.now();
  const far = await allSky.solveWithAllSkyIndex(idx, stars, W, H, { center: { raDeg: ra + 12, decDeg: dec + 3, radiusDeg: 3, maxRadiusDeg: 24 } });
  const t2 = Date.now();
  const okNear = Boolean(near && near.searchRingDeg === 3);
  const okFar = Boolean(far && (far.searchRingDeg ?? 0) >= 12 && cm.angularSeparation(far.calibration.ra, far.calibration.dec, ra, dec) < 0.01);
  if (!okNear || !okFar) failures++;
  console.log(
    `${okNear && okFar ? '✓' : '✗'} 힌트 주변부터 넓혀 가는 탐색: 힌트 1.4° 어긋남 → 반경 ${near?.searchRingDeg}° 에서 ${t1 - t0}ms · 힌트 9.6° 어긋남 → 반경 ${far?.searchRingDeg}° 에서 ${t2 - t1}ms`
  );
}

// SIP: 가장자리에서 6px 휘는 배럴 왜곡을 2·3차 SIP 로 보정
{
  const truth = { ra: 120, dec: 40, pixscale: 30, orientation: 37, parity: 1 };
  const k = 6 / Math.pow(Math.hypot(W, H) / 2, 3);
  const pairs: any[] = [];
  for (let i = 0; i < 80; i++) {
    const x0 = 10 + rnd() * (W - 20);
    const y0 = 10 + rnd() * (H - 20);
    const sky = cm.pixelToSkyCoords(x0, y0, W, H, truth.ra, truth.dec, truth.pixscale, truth.orientation, truth.parity);
    const dx = x0 - W / 2;
    const dy = y0 - H / 2;
    const r2 = dx * dx + dy * dy;
    pairs.push({ x: W / 2 + dx * (1 + k * r2) + gauss() * 0.3, y: H / 2 + dy * (1 + k * r2) + gauss() * 0.3, raDeg: sky.ra, decDeg: sky.dec });
  }
  const fit = solver.fitWcsFromMatchedPairs(pairs, W, H, truth.ra, truth.dec)!;
  const sip = sipMod.fitSipFromPairs(pairs, fit.calibration, W, H, fit.rmsPx);
  const pass = Boolean(sip && sip.rmsPx < 0.6 && sip.rmsPx < fit.rmsPx * 0.6);
  if (!pass) failures++;
  console.log(`${pass ? '✓' : '✗'} SIP 왜곡 보정: TAN RMS ${fit.rmsPx.toFixed(2)}px → SIP ${sip ? `${sip.order}차 RMS ${sip.rmsPx.toFixed(2)}px` : '미채택'}`);
  if (sip) {
    const inv = sipMod.fitInverseSip(sip, W, H);
    const invPass = Boolean(inv && inv.maxErrPx < 0.05);
    if (!invPass) failures++;
    console.log(`${invPass ? '✓' : '✗'} 역방향 SIP(AP/BP ${inv?.order}차): 격자 왕복 최대 오차 ${inv ? inv.maxErrPx.toFixed(4) : '—'} px`);
    const cal = { ...fit.calibration, sip, source_width: W * 2, source_height: H * 2 };
    const fs = await import('node:fs');
    fs.writeFileSync('/tmp/astroplate_sip_header.txt', sipMod.buildWcsHeaderCards(cal, W, H, { toSourceResolution: true }).join(''));
  }
}

// 영상 품질·측광 (ASTAP 방식): 합성 선형 영상 — 오른쪽 아래로 갈수록 별이 커지는 틸트 + 알려진 영점
{
  const iq = await import('../src/utils/imageQuality.ts');
  const PW = 900;
  const PH = 600;
  const data = new Float32Array(PW * PH);
  const sky = 1000;
  const zpTrue = 25.0;
  const gain = 1;
  for (let i = 0; i < data.length; i++) data[i] = sky + gauss() * Math.sqrt(sky / gain + 25);
  const stars: { x: number; y: number }[] = [];
  const refs: { imgIdx: number; catMag: number }[] = [];
  let k = 0;
  for (let gy = 0; gy < 12; gy++) {
    for (let gx = 0; gx < 18; gx++) {
      const x = 25 + gx * 47 + rnd() * 8;
      const y = 25 + gy * 47 + rnd() * 8;
      const mag = 11 + rnd() * 4;
      const flux = Math.pow(10, (zpTrue - mag) / 2.5);
      // σ(PSF): 왼쪽 위 1.2 → 오른쪽 아래 1.8 (틸트)
      const sig = 1.2 + 0.6 * (0.5 * (x / PW) + 0.5 * (y / PH));
      for (let dy = -10; dy <= 10; dy++)
        for (let dx = -10; dx <= 10; dx++) {
          const px = Math.round(x) + dx;
          const py = Math.round(y) + dy;
          if (px < 0 || py < 0 || px >= PW || py >= PH) continue;
          const r2 = (px - x) ** 2 + (py - y) ** 2;
          data[py * PW + px] += (flux / (2 * Math.PI * sig * sig)) * Math.exp(-r2 / (2 * sig * sig));
        }
      stars.push({ x, y });
      refs.push({ imgIdx: k, catMag: mag + gauss() * 0.03 });
      k++;
    }
  }
  const rep = iq.analyseImageQuality({
    plane: { data, w: PW, h: PH, scale: 1, linear: true, saturationLevel: 65535, gainEPerAdu: gain, pedestal: 0 },
    stars,
    pixscaleArcsec: 2,
    references: refs,
    center: { raDeg: 0, decDeg: 0 },
  });
  const ab = rep.aberration!;
  const ph = rep.photometry!;
  // 하늘 밝기 정답: ZP − 2.5 log10(sky / ps²) + 0.28
  const sqmTrue = zpTrue - 2.5 * Math.log10(sky / 4) + 0.28;
  // HFD(가우스) ≈ 2·σ·√(π/2) ≈ 2.507σ
  const okTilt = ab.tiltPct !== null && ab.tiltPct > 15 && ab.worstCorner === '오른쪽 아래' && ab.bestCorner === '왼쪽 위';
  const okDir = ab.gradientDirectionDeg !== null && ab.gradientDirectionDeg > 100 && ab.gradientDirectionDeg < 170;
  const okZp = ph.zeroPoint !== null && Math.abs(ph.zeroPoint - zpTrue) < 0.05;
  const okSqm = ph.sqm !== null && Math.abs(ph.sqm - sqmTrue) < 0.05;
  const okLim = ph.limitingMag !== null && ph.limitingMag > 16 && ph.limitingMag < 20;
  for (const ok of [okTilt, okDir, okZp, okSqm, okLim]) if (!ok) failures++;
  console.log(
    `${okTilt && okDir ? '✓' : '✗'} 틸트 분석: HFD 중앙값 ${ab.hfdMedianPx.toFixed(2)}px · 틸트 ${ab.tiltPct?.toFixed(1)}% (${ab.tiltClass}) · 나쁜 모서리 ${ab.worstCorner} · 방향 ${ab.gradientDirectionDeg?.toFixed(0)}° · 주변부 수차 ${ab.offAxisAberrationPx?.toFixed(2)}px`
  );
  console.log(
    `${okZp && okSqm && okLim ? '✓' : '✗'} 측광: 영점 ${ph.zeroPoint?.toFixed(3)} (정답 ${zpTrue}, ${ph.referenceStarsUsed}/${ph.referenceStarsTotal}개) · 한계등급(SNR 7) ${ph.limitingMag?.toFixed(2)} · SQM ${ph.sqm?.toFixed(2)} (정답 ${sqmTrue.toFixed(2)})`
  );
}

// 천체·항성 이름 목록 (public/catalogs/objects, stars)
{
  const oc = await import('../src/utils/objectCatalog.ts');
  await oc.ensureObjectCatalogs();
  const q = ['M31', 'NGC 7000', 'Caldwell 14', 'Sh2-155', '안드로메다 은하', 'Vega', '베가'].map((n) => [n, oc.resolveObjectName(n)] as const);
  const okNames = q.every(([, r]) => r !== null);
  const vega = oc.lookupStarName(279.2347, 38.7837, 91262);
  const cal: any = { ra: 29.41, dec: 37.74, radius: 1.23, pixscale: 6.01, orientation: 196.3, parity: 1 };
  const inField = oc.findDsosInField(cal, W, H, (ra, dec) => solver.skyCoordsToPixel(ra, dec, W, H, cal));
  const has752 = inField.some((d) => d.record.ids.includes('NGC 752'));
  const pass = okNames && Boolean(vega?.display.includes('α Lyr')) && has752;
  if (!pass) failures++;
  console.log(
    `${pass ? '✓' : '✗'} 이름 목록: ${q.map(([n, r]) => `${n}→${r ? r.label : '없음'}`).join(', ')} / HIP 91262→${vega?.display} / NGC 752 화각 천체 ${inField.length}개: ${inField.slice(0, 4).map((d) => d.ann.names[0]).join(', ')}`
  );
}

const base = makeField(gaiaField('per_double_cluster'), { ra: 34.8, dec: 57.13, pixscale: 6, orientation: 163, parity: 1 }, 250);
let fp = 0;
const N = 10;
for (let t = 0; t < N; t++) {
  const fake = base.map((s: any) => ({ ...s, x: 15 + rnd() * (W - 30), y: 15 + rnd() * (H - 30) }));
  if (await solver.runBlindGeometricQuadSolveAsync(fake, W, H)) fp++;
}
console.log(`${fp === 0 ? '✓' : '✗'} 무작위 별 배치 ${N}개 중 잘못 채택된 해: ${fp}개`);
if (fp) failures++;
process.exit(failures ? 1 : 0);
