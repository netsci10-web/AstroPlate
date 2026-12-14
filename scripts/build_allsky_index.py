#!/usr/bin/env python3
"""
AstroPlate 전천(all-sky) 플레이트 솔빙 인덱스 생성기
=====================================================

astrometry.net 의 build-index (Lang et al. 2010, §2.3) 와 같은 방식으로
 1) 하늘을 HEALPix 칸으로 나누고 칸마다 가장 밝은 별 K 개만 남겨 별 밀도를 고르게 만들고 ('uniformize')
 2) 축척 대역(quad 지름 범위)마다 HEALPix 칸 하나에 quad(별 4개 묶음) 하나씩 만든다.
    quad 의 가장 먼 두 별 A,B 사이 거리가 대역 안에 있고, C·D 는 AB 를 지름으로 하는 원 안에 있어야 한다.
브라우저(src/utils/allSkyIndex.ts)는 이 파일들을 읽어 quad 코드를 계산하고 해시 탐색으로 블라인드 솔빙한다.

입력 카탈로그 (둘 중 하나)
 --stellarium DIR : Stellarium 의 stars/hip_gaia3/stars_[0-3]_*.cat (Hipparcos + Gaia DR3, V ≲ 10.5, epoch J2016.0)
                    https://github.com/Stellarium/stellarium  (GPL-2.0-or-later 프로젝트의 데이터 파일)
 --gaia-csv FILE  : Gaia 아카이브(https://gea.esac.esa.int/archive/)에서 받은 CSV. 예시 ADQL:
                      SELECT source_id, ra, dec, phot_g_mean_mag FROM gaiadr3.gaia_source
                      WHERE phot_g_mean_mag < 12
                    (열 이름: source_id, ra, dec, phot_g_mean_mag)

출력 (--out 디렉터리, 기본 public/catalogs/index/allsky)
 stars.NN.bin : 별 레코드 16바이트 × N  [ra uint32 (360°/2^32), dec int32 (90°/2^31), mag int16 (milli-mag), 0 uint16, hip uint32]
              적위 1° 띠(180개)별로, 띠 안에서는 적경 순으로 정렬
 ids.NN.bin   : Gaia DR3 source_id (int64, little-endian), stars.bin 과 같은 순서 (0 = 없음)
 quads.NN.bin : quad 레코드 16바이트 × M  [A, B, C, D 별 번호 uint32]
 meta.json  : 개수, 띠 오프셋 표, 대역 정보, 출처

사용 예
  python3 scripts/build_catalogs.py --stellarium /path/to/stellarium/stars/hip_gaia3
"""
import argparse
import glob
import json
import math
import os
import struct
import sys

import numpy as np
from scipy.spatial import cKDTree

try:
    from astropy_healpix import HEALPix
    import astropy.units as u
except ImportError:  # pragma: no cover
    sys.exit("astropy-healpix 가 필요합니다: pip install astropy-healpix")

FILE_MAGIC = 0x835F040A


def read_stellarium(dirpath, max_level=3):
    """Stellarium Star1 레코드(48바이트) 읽기: (x0,x1,x2)/2e9 = 적도 직교좌표 단위벡터 (epoch J2016.0)"""
    dt = np.dtype([
        ("gaia_id", "<i8"), ("x0", "<i4"), ("x1", "<i4"), ("x2", "<i4"),
        ("dx0", "<i4"), ("dx1", "<i4"), ("dx2", "<i4"),
        ("b_v", "<i2"), ("vmag", "<i2"), ("plx", "<u2"), ("plx_err", "<u2"),
        ("rv", "<i2"), ("spInt", "<u2"), ("objtype", "u1"), ("hip", "u1", (3,)),
    ])
    assert dt.itemsize == 48
    out = []
    for level in range(max_level + 1):
        files = sorted(glob.glob(os.path.join(dirpath, f"stars_{level}_*.cat")))
        if not files:
            continue
        raw = open(files[0], "rb").read()
        magic, typ, major, minor, lev, mag_min = struct.unpack("<6I", raw[:24])
        if magic != FILE_MAGIC or typ != 0:
            print(f"건너뜀 (지원하지 않는 형식): {files[0]}")
            continue
        nz = 20 * 4 ** lev + 1
        sizes = np.frombuffer(raw[28:28 + 4 * nz], dtype="<u4")
        n = int(sizes.sum())
        rec = np.frombuffer(raw[28 + 4 * nz:28 + 4 * nz + 48 * n], dtype=dt)
        v = np.stack([rec["x0"], rec["x1"], rec["x2"]], axis=1).astype(np.float64) / 2e9
        v /= np.linalg.norm(v, axis=1, keepdims=True)
        ra = np.degrees(np.arctan2(v[:, 1], v[:, 0])) % 360.0
        dec = np.degrees(np.arcsin(np.clip(v[:, 2], -1, 1)))
        hipc = rec["hip"][:, 0].astype(np.uint32) | (rec["hip"][:, 1].astype(np.uint32) << 8) | (rec["hip"][:, 2].astype(np.uint32) << 16)
        out.append(dict(ra=ra, dec=dec, mag=rec["vmag"].astype(np.float64) / 1000.0,
                        hip=(hipc >> 5).astype(np.uint32), gaia=rec["gaia_id"].astype(np.int64)))
        print(f"{os.path.basename(files[0])}: {n} stars")
    return {k: np.concatenate([o[k] for o in out]) for k in out[0]}


def read_gaia_csv(path):
    import csv
    ra, dec, mag, gid = [], [], [], []
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            try:
                ra.append(float(row["ra"])); dec.append(float(row["dec"]))
                mag.append(float(row["phot_g_mean_mag"])); gid.append(int(row["source_id"]))
            except (KeyError, ValueError):
                continue
    n = len(ra)
    return dict(ra=np.array(ra), dec=np.array(dec), mag=np.array(mag),
                hip=np.zeros(n, np.uint32), gaia=np.array(gid, np.int64))


def unit(ra, dec):
    r, d = np.radians(ra), np.radians(dec)
    return np.stack([np.cos(d) * np.cos(r), np.cos(d) * np.sin(r), np.sin(d)], axis=1)


def uniformize(cat, nside, per_cell, dedup_arcsec):
    order = np.argsort(cat["mag"], kind="stable")
    cat = {k: v[order] for k, v in cat.items()}
    xyz = unit(cat["ra"], cat["dec"])
    # 가까운 이중성(시상 안에서 합쳐 보이는 별)은 밝은 별만 남김
    tree = cKDTree(xyz)
    chord = 2 * math.sin(math.radians(dedup_arcsec / 3600) / 2)
    keep = np.ones(len(xyz), bool)
    for i, j in sorted(tree.query_pairs(chord)):
        if keep[i] and keep[j]:
            keep[j] = False  # j 가 더 어두움 (밝기순 정렬)
    hp = HEALPix(nside=nside, order="nested")
    pix = hp.lonlat_to_healpix(cat["ra"] * u.deg, cat["dec"] * u.deg)
    count = np.zeros(hp.npix, np.int32)
    sel = np.zeros(len(xyz), bool)
    for i in np.nonzero(keep)[0]:
        p = pix[i]
        if count[p] < per_cell:
            count[p] += 1
            sel[i] = True
    print(f"uniformize: nside={nside}, 칸당 {per_cell}개 → {sel.sum()} stars (빈 칸 {np.sum(count == 0)} / {hp.npix})")
    return {k: v[sel] for k, v in cat.items()}


def build_quads(xyz, mag_rank, bands, passes=3, max_uses=8, ncand=10):
    """대역별로 HEALPix 칸마다 quad 하나 (칸 크기 ≈ 대역 최소 지름에 가장 가까운 nside). 반환: (M,4) 별 번호"""
    tree = cKDTree(xyz)
    quads = []
    seen = set()
    for (dmin, dmax) in bands:
        side = dmin  # 칸 한 변 ≈ quad 최소 지름 → quad 지름 ∈ [side, side·√2]
        # HEALPix nside 는 2의 거듭제곱. 칸 한 변이 대역 최소 지름 이하가 되도록 올림 → 영상 하나에 quad 가 여러 개 들어오게
        nside = 2 ** max(0, int(math.ceil(math.log2(58.6 / side))))
        hp = HEALPix(nside=nside, order="nested")
        lon, lat = hp.healpix_to_lonlat(np.arange(hp.npix))
        centers = unit(lon.to_value(u.deg), lat.to_value(u.deg))
        rmax = 2 * math.sin(math.radians(dmax) / 2)
        cmin = 2 * math.sin(math.radians(dmin) / 2)
        uses = np.zeros(len(xyz), np.int32)
        nb = 0
        for p in range(passes):
            for ci in range(hp.npix):
                cand = tree.query_ball_point(centers[ci], rmax)
                if len(cand) < 4:
                    continue
                cand = [c for c in sorted(cand, key=lambda c: mag_rank[c]) if uses[c] < max_uses][:ncand]
                if len(cand) < 4:
                    continue
                found = None
                pts = xyz[cand]
                m = len(cand)
                ia_l, ib_l = np.triu_indices(m, 1)  # (밝은 별 우선) 쌍 순서
                dab = np.linalg.norm(pts[ia_l] - pts[ib_l], axis=1)
                ok = (dab >= cmin) & (dab <= rmax)
                if not ok.any():
                    continue
                ia_l, ib_l, dab = ia_l[ok], ib_l[ok], dab[ok]
                mid = pts[ia_l] + pts[ib_l]
                mid /= np.linalg.norm(mid, axis=1, keepdims=True)
                mlon = np.degrees(np.arctan2(mid[:, 1], mid[:, 0])) % 360
                mlat = np.degrees(np.arcsin(np.clip(mid[:, 2], -1, 1)))
                mpix = hp.lonlat_to_healpix(mlon * u.deg, mlat * u.deg)
                for t in np.nonzero(mpix == ci)[0]:
                    ia, ib = ia_l[t], ib_l[t]
                    mv = mid[t]
                    # C, D: AB 를 지름으로 하는 원 안 (단위벡터 거리로 근사)
                    dist = np.linalg.norm(pts - mv * (pts @ mv)[:, None], axis=1)
                    inside = [k for k in range(m) if k != ia and k != ib and dist[k] < dab[t] / 2 * 0.999 and pts[k] @ mv > 0]
                    for ic in range(len(inside)):
                        for jd in range(ic + 1, len(inside)):
                            cand4 = (cand[ia], cand[ib], cand[inside[ic]], cand[inside[jd]])
                            if tuple(sorted(cand4)) not in seen:
                                found = cand4
                                break
                        if found:
                            break
                    if found:
                        break
                if found:
                    key = tuple(sorted(found))
                    if key in seen:
                        continue
                    seen.add(key)
                    quads.append(found)
                    for s in found:
                        uses[s] += 1
                    nb += 1
        print(f"band {dmin*60:.0f}'–{dmax*60:.0f}': nside={nside}, quads={nb}")
    return np.array(quads, dtype=np.uint32)


PART_BYTES = 4 * 1024 * 1024  # 파일 하나 4MB 이하 (큰 파일을 받지 않거나 옛것을 남기는 편집기·저장소 대비)


def write_parts(out, name, data: bytes, part_bytes=PART_BYTES):
    """name.bin 을 4MB 이하 조각 name.00.bin, name.01.bin … 으로 쓴다. 옛 조각·단일 파일은 지운다."""
    for fn in os.listdir(out):
        if fn == f"{name}.bin" or (fn.startswith(f"{name}.") and fn.endswith(".bin")):
            os.remove(os.path.join(out, fn))
    parts = []
    for i in range(0, max(1, len(data)), part_bytes):
        fn = f"{name}.{len(parts):02d}.bin"
        with open(os.path.join(out, fn), "wb") as f:
            f.write(data[i:i + part_bytes])
        parts.append(fn)
    return parts


def build(cat, source, out, nside=128, per_cell=8, dedup_arcsec=5.0, min_quad_arcmin=21.0, max_quad_arcmin=680.0, extra_meta=None):
    """별 목록(cat: ra, dec, mag, hip, gaia 배열) → out 디렉터리에 stars.bin / ids.bin / quads.bin / meta.json"""
    good = np.isfinite(cat["mag"]) & (cat["mag"] < 16.5)
    cat = {k: v[good] for k, v in cat.items()}
    print(f"입력 {len(cat['ra'])} stars, mag {cat['mag'].min():.2f}..{cat['mag'].max():.2f}")

    cat = uniformize(cat, nside, per_cell, dedup_arcsec)

    # 적위 1° 띠 → 띠 안에서 적경 순
    band = np.clip(np.floor(cat["dec"] + 90).astype(int), 0, 179)
    order = np.lexsort((cat["ra"], band))
    cat = {k: v[order] for k, v in cat.items()}
    band = band[order]
    offsets = np.searchsorted(band, np.arange(181)).tolist()

    xyz = unit(cat["ra"], cat["dec"])
    mag_rank = np.argsort(np.argsort(cat["mag"], kind="stable"), kind="stable")

    bands = []
    d = min_quad_arcmin / 60.0
    while d * 60 < max_quad_arcmin - 1e-6:
        bands.append((d, d * math.sqrt(2)))
        d *= math.sqrt(2)
    quads = build_quads(xyz, mag_rank, bands)

    os.makedirs(out, exist_ok=True)
    n = len(cat["ra"])
    rec = np.zeros(n, dtype=[("ra", "<u4"), ("dec", "<i4"), ("mag", "<i2"), ("pad", "<u2"), ("hip", "<u4")])
    rec["ra"] = np.round(cat["ra"] / 360.0 * 2 ** 32).astype(np.uint64) % (2 ** 32)
    rec["dec"] = np.round(cat["dec"] / 90.0 * (2 ** 31 - 1)).astype(np.int64)
    rec["mag"] = np.round(cat["mag"] * 1000).astype(np.int16)
    rec["hip"] = cat["hip"]
    files = {
        "stars": write_parts(out, "stars", rec.tobytes()),
        "ids": write_parts(out, "ids", cat["gaia"].astype("<i8").tobytes()),
        "quads": write_parts(out, "quads", quads.astype("<u4").tobytes()),
    }
    meta = dict(
        version=1,
        source=source,
        epoch="J2016.0 (ICRS)",
        starCount=int(n),
        quadCount=int(len(quads)),
        magLimit=float(np.round(cat["mag"].max(), 2)),
        uniformize=dict(healpixNside=nside, starsPerCell=per_cell, dedupArcsec=dedup_arcsec),
        quadBandsArcmin=[[round(a * 60, 1), round(b * 60, 1)] for a, b in bands],
        decBandOffsets=offsets,
        starRecord="ra:u32(360/2^32) dec:i32(90/(2^31-1)) mag:i16(mmag) pad:u16 hip:u32, little-endian",
        files=files,
        bytes={"stars": int(n) * 16, "ids": int(n) * 8, "quads": int(len(quads)) * 16},
    )
    if extra_meta:
        meta.update(extra_meta)
    with open(os.path.join(out, "meta.json"), "w") as f:
        json.dump(meta, f, ensure_ascii=False)
    sz = sum(os.path.getsize(os.path.join(out, x)) for v in files.values() for x in v)
    print(f"완료: {n} stars, {len(quads)} quads, {sz/1e6:.1f} MB → {os.path.abspath(out)}")
    return meta


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stellarium")
    ap.add_argument("--gaia-csv")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "public", "catalogs", "index", "allsky"))
    ap.add_argument("--nside", type=int, default=128, help="uniformize HEALPix nside (128 → 칸 약 0.21 deg², 칸당 8개 → 약 38개/deg²)")
    ap.add_argument("--per-cell", type=int, default=8)
    ap.add_argument("--dedup-arcsec", type=float, default=5.0)
    ap.add_argument("--min-quad-arcmin", type=float, default=21.0)
    ap.add_argument("--max-quad-arcmin", type=float, default=680.0)
    args = ap.parse_args()

    if args.stellarium:
        cat = read_stellarium(args.stellarium)
        source = "Stellarium hip_gaia3 stars_0..3 (Hipparcos + Gaia DR3, epoch J2016.0)"
    elif args.gaia_csv:
        cat = read_gaia_csv(args.gaia_csv)
        source = f"Gaia DR3 CSV ({os.path.basename(args.gaia_csv)}, epoch J2016.0)"
    else:
        sys.exit("--stellarium 또는 --gaia-csv 를 지정하세요")
    build(cat, source, args.out, args.nside, args.per_cell, args.dedup_arcsec, args.min_quad_arcmin, args.max_quad_arcmin)
    print("주의: 목록·인덱스를 함께 다시 만들고 manifest 를 갱신하려면 scripts/build_catalogs.py 를 사용하세요.")


if __name__ == "__main__":
    main()
