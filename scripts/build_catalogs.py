#!/usr/bin/env python3
"""
AstroPlate 천체 목록 + 인덱스 일괄 생성기
==========================================

목록(항성·천체 대상)과 그 목록에서 만들어지는 인덱스를 **항상 함께** 다시 만든다.
결과는 모두 public/catalogs/ 아래에 두며, 앱 본체(JS 번들)에는 포함되지 않고 필요할 때 fetch 로 읽는다.

  public/catalogs/
    manifest.json                  모든 파일의 sha256, 출처, 인덱스가 어떤 목록으로 만들어졌는지(builtFrom)
    objects/dso.json               심우주 천체 목록 (Messier·NGC·IC·Caldwell·Barnard·Sharpless·LBN·LDN·Collinder·Melotte·
                                   Trumpler·Stock·Ruprecht·vdB·RCW·Ced·Arp·HCG·Abell PN 등 교차 번호, 영어·한국어 이름)
    objects/featured_dso.json      직접 편집하는 대표 천체 목록 (한국어 이름, 앱 기본 주석)
    stars/named_stars.json         이름·바이어·플램스티드 별 (IAU 고유명, 한국어 이름)
    stars/hip_hd.json              HIP → HD 번호 (주석 이름용)
    index/allsky/*                 전천 quad 해시 인덱스 (stars/ 원천 별 목록으로 생성)
    index/reference_fields.json    대상별 망원 기준 필드 (직접 편집)
    index/gaia_dr3_deepsky_index.json, index/tycho2_wide_index.json   (VizieR 에서 받은 내장 인덱스)

출처 (인터넷에서 git 으로 받음, --cache 디렉터리에 보관)
  - Stellarium  https://github.com/Stellarium/stellarium  (GPL-2.0-or-later)
      nebulae/default/catalog.txt, names.dat (DSO 교차 번호·이름), stars/hip_gaia3 (별), po/*/ko.po (한국어 이름)
  - OpenNGC     https://github.com/mattiaverga/OpenNGC     (CC-BY-SA-4.0) NGC/IC/addendum 일반 이름 보강
  - HYG v4.1    https://github.com/astronexus/HYG-Database (CC-BY-SA-4.0) 별 고유명·바이어·플램스티드·HD

사용
  pip install numpy scipy astropy-healpix
  python3 scripts/build_catalogs.py              # 출처 받기 → 목록 → 인덱스 → manifest
  python3 scripts/build_catalogs.py --skip-fetch # 캐시에 있는 출처로만
  npm run catalogs:check                         # 목록과 인덱스가 서로 맞는지 확인 (빌드 전에 자동 실행)
"""
import argparse
import csv
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
OUT = os.path.join(ROOT, "public", "catalogs")

SOURCES = {
    "stellarium": ("https://github.com/Stellarium/stellarium",
                   ["/nebulae/default/catalog.txt", "/nebulae/default/names.dat", "/stars/hip_gaia3/stars_0_*.cat",
                    "/stars/hip_gaia3/stars_1_*.cat", "/stars/hip_gaia3/stars_2_*.cat", "/stars/hip_gaia3/stars_3_*.cat",
                    "/po/stellarium-sky/ko.po", "/po/stellarium-skycultures/ko.po"]),
    "OpenNGC": ("https://github.com/mattiaverga/OpenNGC", ["/database_files/NGC.csv", "/database_files/addendum.csv"]),
    "HYG-Database": ("https://github.com/astronexus/HYG-Database", ["/hyg/CURRENT/hygdata_v41.csv"]),
}

# Stellarium catalog.txt 교차 번호 열 (1-기준 열 번호, 표시 접두어)
XREF = [
    (19, "M"), (20, "C"), (17, "NGC"), (18, "IC"), (21, "B"), (22, "Sh2-"), (23, "vdB"), (24, "RCW"),
    (25, "LDN"), (26, "LBN"), (27, "Cr"), (28, "Mel"), (31, "Ced"), (32, "Arp"), (33, "VV"), (34, "PK"),
    (35, "PN G"), (36, "SNR G"), (38, "HCG"), (40, "vdBH"), (41, "DWB"), (42, "Tr"), (43, "St"), (44, "Ru"),
    (45, "vdB-Ha"), (37, "Abell"), (29, "PGC"), (30, "UGC"), (39, "ESO"),
]
# names.dat 접두어 → 표시 접두어
NAME_PREFIX = {"M": "M", "C": "C", "NGC": "NGC", "IC": "IC", "B": "B", "SH2": "Sh2-", "VDB": "vdB", "RCW": "RCW",
               "LDN": "LDN", "LBN": "LBN", "CR": "Cr", "MEL": "Mel", "CED": "Ced", "ARP": "Arp", "VV": "VV",
               "PK": "PK", "PNG": "PN G", "SNRG": "SNR G", "HCG": "HCG", "VDBH": "vdBH", "DWB": "DWB",
               "TR": "Tr", "ST": "St", "RU": "Ru", "VDB-HA": "vdB-Ha", "ACO": "Abell", "PGC": "PGC", "UGC": "UGC",
               "ESO": "ESO"}
TYPE_KO = {"G": "은하", "GX": "은하", "Gx": "은하", "GC": "구상성단", "OC": "산개성단", "NB": "성운", "PN": "행성상성운",
           "DN": "암흑성운", "RN": "반사성운", "C+N": "성단+성운", "HA": "H-α 영역", "HII": "HII 영역", "SNR": "초신성 잔해",
           "BN": "쌍극성운", "EN": "발광성운", "SA": "성협", "SC": "성운집단", "CL": "성단", "IG": "상호작용 은하",
           "RG": "전파은하", "QSO": "퀘이사", "*": "별", "**": "이중성", "*Ass": "성군", "Cl+N": "성단+성운"}

GREEK = {"Alp": "α", "Bet": "β", "Gam": "γ", "Del": "δ", "Eps": "ε", "Zet": "ζ", "Eta": "η", "The": "θ", "Iot": "ι",
         "Kap": "κ", "Lam": "λ", "Mu": "μ", "Nu": "ν", "Xi": "ξ", "Omi": "ο", "Pi": "π", "Rho": "ρ", "Sig": "σ",
         "Tau": "τ", "Ups": "υ", "Phi": "φ", "Chi": "χ", "Psi": "ψ", "Ome": "ω"}
SUP = str.maketrans("0123456789", "⁰¹²³⁴⁵⁶⁷⁸⁹")


def sh(cmd, cwd=None):
    subprocess.run(cmd, cwd=cwd, check=True)


def fetch_sources(cache):
    os.makedirs(cache, exist_ok=True)
    for name, (url, paths) in SOURCES.items():
        d = os.path.join(cache, name)
        if not os.path.isdir(os.path.join(d, ".git")):
            sh(["git", "clone", "-q", "--depth", "1", "--filter=blob:none", "--no-checkout", url, d])
        else:
            sh(["git", "fetch", "-q", "--depth", "1", "origin"], cwd=d)
            sh(["git", "reset", "-q", "--soft", "FETCH_HEAD"], cwd=d)
        sh(["git", "sparse-checkout", "set", "--no-cone", *paths], cwd=d)
        sh(["git", "checkout", "-q"], cwd=d)


def git_rev(path):
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=path, capture_output=True, text=True).stdout.strip()
    except Exception:
        return ""


def read_po(paths):
    out = {}
    for p in paths:
        if not os.path.exists(p):
            continue
        mid = None
        ctx = None
        txt = open(p, encoding="utf-8").read()
        for block in txt.split("\n\n"):
            m_id = re.search(r'^msgid "(.*)"', block, re.M)
            m_str = re.search(r'^msgstr "(.*)"', block, re.M)
            if m_id and m_str and m_id.group(1) and m_str.group(1):
                out.setdefault(m_id.group(1), m_str.group(1))
    return out


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# Stellarium 한국어 번역(ko.po)의 잘못된 이름 바로잡기: (천체 번호, 영어 이름) → 한국어 이름
# 성단을 '성운'으로, 성운을 '성단'으로, 백조자리를 '궁수자리'로 옮긴 경우 등
KO_NAME_FIXES = {
    ("NGC 1647", "Pirate Moon Cluster"): "해적 달 성단",
    ("NGC 659", "Yin-Yang Cluster"): "음양 성단",
    ("NGC 6818", "Little Gem Nebula"): "작은 보석 성운",
    ("NGC 6445", "Little Gem Nebula"): "작은 보석 성운",
    ("Sh2-101", "Cygnus Star Cloud"): "백조자리 별구름",
    ("Cr 463", "The Queen's Reflection"): "여왕의 그림자",
}
CLUSTER_TYPES = {"OC", "OpC", "GC", "Cl", "CL", "C+N", "PoC", "MGr"}
NEBULA_TYPES = {"EN", "RN", "PN", "DN", "DNe", "RNe", "GNe", "HII", "SNR", "BN", "NB", "PNB", "PPN", "ISM"}


def fix_ko_name(ident, obj_type, name_en, name_ko):
    fixed = KO_NAME_FIXES.get((ident, name_en))
    if fixed:
        return fixed
    # 표에 없더라도 종류와 어긋나는 끝말은 바로잡음 (영어 이름에 그 낱말이 있으면 그대로)
    if obj_type in CLUSTER_TYPES and name_ko.endswith("성운") and "Nebula" not in name_en:
        return name_ko[: -len("성운")] + "성단"
    if obj_type in NEBULA_TYPES and name_ko.endswith("성단") and "Cluster" not in name_en:
        return name_ko[: -len("성단")] + "성운"
    return name_ko


def build_dso(st_dir, openngc_dir, ko):
    cat_path = os.path.join(st_dir, "nebulae", "default", "catalog.txt")
    names_path = os.path.join(st_dir, "nebulae", "default", "names.dat")

    rows = []
    key_to_row = {}
    for line in open(cat_path, encoding="utf-8"):
        if line.startswith("#") or not line.strip():
            continue
        c = line.rstrip("\n").split("\t")
        if len(c) < 45:
            c += [""] * (45 - len(c))
        try:
            ra = float(c[1]); dec = float(c[2])
        except ValueError:
            continue
        bmag = float(c[3]) if c[3].strip() else 99
        vmag = float(c[4]) if c[4].strip() else 99
        mag = vmag if vmag < 90 else bmag
        typ = c[5].strip()
        maj = float(c[7]) if c[7].strip() else 0
        mnr = float(c[8]) if c[8].strip() else 0
        pa = int(float(c[9])) if c[9].strip() else 0
        ids = []
        minor_only = True
        for col, prefix in XREF:
            v = c[col - 1].strip()
            if v and v != "0":
                ident = f"{prefix}{v}" if prefix.endswith("-") else f"{prefix} {v}"
                ids.append(ident)
                if prefix not in ("PGC", "UGC", "ESO", "Abell"):
                    minor_only = False
        if not ids:
            continue
        # PGC/UGC/ESO/Abell 만 있는 어두운 은하는 제외 (밝은 것만 남김)
        if minor_only and not (mag < 12.5):
            continue
        row = {"ra": round(ra, 5), "dec": round(dec, 5), "mag": round(mag, 2) if mag < 90 else None, "type": typ,
               "maj": round(maj, 2), "min": round(mnr, 2), "pa": pa, "ids": ids, "names": [], "namesKo": []}
        rows.append(row)
        for ident in ids:
            key_to_row.setdefault(ident.replace(" ", "").upper(), row)

    def add_name(ident, name):
        r = key_to_row.get(ident.replace(" ", "").upper())
        if not r or not name or name in r["names"]:
            return
        r["names"].append(name)
        k = ko.get(name)
        if k:
            k = fix_ko_name(r["ids"][0], r["type"], name, k)
        if k and k not in r["namesKo"]:
            r["namesKo"].append(k)

    for line in open(names_path, encoding="utf-8"):
        if line.startswith("#") or len(line) < 22:
            continue
        prefix = line[0:5].strip().upper()
        ident = line[5:20].strip()
        m = re.search(r'_\("(.+?)"\)', line)
        if not m or prefix not in NAME_PREFIX:
            continue
        p = NAME_PREFIX[prefix]
        add_name(f"{p}{ident}" if p.endswith("-") else f"{p} {ident}", m.group(1))

    # OpenNGC 일반 이름 보강
    for fn in ("NGC.csv", "addendum.csv"):
        p = os.path.join(openngc_dir, "database_files", fn)
        if not os.path.exists(p):
            continue
        for r in csv.DictReader(open(p, encoding="utf-8"), delimiter=";"):
            nm = r.get("Common names") or ""
            if not nm:
                continue
            name = r["Name"]
            m = re.match(r"^(NGC|IC)0*(\d+)(.*)$", name)
            ident = f"{m.group(1)} {m.group(2)}{m.group(3)}" if m else None
            if r.get("M"):
                ident = f"M {int(r['M'])}"
            if ident:
                for n in nm.split(","):
                    add_name(ident, n.strip())

    # 정렬: Messier → Caldwell → 밝기
    def sort_key(r):
        pri = 0 if r["ids"][0].startswith("M ") else 1 if r["ids"][0].startswith("C ") else 2
        return (pri, r["mag"] if r["mag"] is not None else 99)
    rows.sort(key=sort_key)
    return rows


def build_stars(hyg_path, ko):
    named = []
    hip_hd = []
    for r in csv.DictReader(open(hyg_path, encoding="utf-8")):
        hip = int(r["hip"]) if r["hip"] else 0
        hd = int(r["hd"]) if r["hd"] else 0
        if hip and hd:
            hip_hd.append([hip, hd])
        proper = r["proper"].strip()
        bayer = r["bayer"].strip()
        flam = r["flam"].strip()
        if not (proper or bayer or flam):
            continue
        if r["id"] == "0":  # 태양
            continue
        con = r["con"].strip()
        bayer_disp = ""
        if bayer:
            m = re.match(r"^([A-Za-z]+)(?:-(\d+))?$", bayer)
            if m and m.group(1) in GREEK:
                bayer_disp = GREEK[m.group(1)] + (m.group(2).translate(SUP) if m.group(2) else "") + " " + con
            else:
                bayer_disp = f"{bayer} {con}"
        flam_disp = f"{flam} {con}" if flam else ""
        named.append({
            "hip": hip or None, "hd": hd or None, "hr": int(r["hr"]) if r["hr"] else None,
            "ra": round(float(r["ra"]) * 15, 5), "dec": round(float(r["dec"]), 5), "mag": round(float(r["mag"]), 2),
            "con": con, "proper": proper or None, "properKo": ko.get(proper) if proper else None,
            "bayer": bayer_disp or None, "flamsteed": flam_disp or None,
        })
    named.sort(key=lambda s: s["mag"])
    hip_hd.sort()
    return named, hip_hd


def refresh_gaia_fields(timeout=15):
    """index/reference_fields.json 의 필드마다 VizieR(I/355/gaiadr3)에서 Gaia DR3 별을 다시 받아
    index/gaia_dr3_deepsky_index.json 을 새로 만든다. 네트워크가 안 되면 기존 파일을 그대로 둔다."""
    import urllib.parse
    import urllib.request
    ref = json.load(open(os.path.join(OUT, "index", "reference_fields.json"), encoding="utf-8"))["fields"]
    old_path = os.path.join(OUT, "index", "gaia_dr3_deepsky_index.json")
    old = json.load(open(old_path, encoding="utf-8")) if os.path.exists(old_path) else {}
    old_fields = {f["fieldId"]: f for f in old.get("fields", [])}
    fields = []
    for f in ref:
        radius = min(1.6, max(0.5, f.get("defaultRadiusDeg", 1.0)))
        q = urllib.parse.urlencode({
            "-source": "I/355/gaiadr3", "-c": f"{f['centerRaDeg']:.5f}{f['centerDecDeg']:+.5f}", "-c.rd": f"{radius:.3f}",
            "-out": "Source,RA_ICRS,DE_ICRS,Gmag,BPmag,RPmag", "Gmag": "<13.5", "-sort": "Gmag", "-out.max": "80",
        })
        url = "https://vizier.cds.unistra.fr/viz-bin/asu-tsv?" + q
        with urllib.request.urlopen(url, timeout=timeout) as r:
            txt = r.read().decode("utf-8", "replace")
        stars = []
        for line in txt.splitlines():
            if not line or line.startswith("#") or line.startswith("-") or line.startswith("Source"):
                continue
            c = [x.strip() for x in line.split("\t")]
            try:
                stars.append({"sourceId": c[0], "gaiaDesignation": f"Gaia DR3 {c[0]}", "raDeg": round(float(c[1]), 6),
                              "decDeg": round(float(c[2]), 6), "gMag": round(float(c[3]), 3),
                              **({"bpMag": round(float(c[4]), 3)} if c[4] else {}), **({"rpMag": round(float(c[5]), 3)} if c[5] else {})})
            except (ValueError, IndexError):
                continue
        prev = old_fields.get(f["id"], {})
        fields.append({"fieldId": f["id"], "nameKo": prev.get("nameKo", f["nameKo"]), "nameEn": prev.get("nameEn", f["nameEn"]),
                       "constellation": f["constellation"], "centerRaDeg": f["centerRaDeg"], "centerDecDeg": f["centerDecDeg"],
                       "radiusDeg": radius, "stars": stars})
    out = {"catalog": "Gaia DR3 (ESA / CDS VizieR I/355/gaiadr3)", "series": "Gaia DR3 대상별 필드 인덱스 (epoch J2016.0)",
           "downloadedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
           "totalFields": len(fields), "totalStars": sum(len(x["stars"]) for x in fields), "limitingMagG": 13.5, "fields": fields}
    write_json(old_path, out)
    return out["totalStars"]


def write_json(path, obj, compact=True):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        if compact:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
        else:
            json.dump(obj, f, ensure_ascii=False, indent=1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=os.path.join(ROOT, ".catalog-cache"))
    ap.add_argument("--skip-fetch", action="store_true")
    ap.add_argument("--skip-gaia-refresh", action="store_true", help="VizieR 에서 Gaia 필드 인덱스를 다시 받지 않음")
    args = ap.parse_args()

    if not args.skip_fetch:
        fetch_sources(args.cache)
    st = os.path.join(args.cache, "stellarium")
    ongc = os.path.join(args.cache, "OpenNGC")
    hyg = os.path.join(args.cache, "HYG-Database", "hyg", "CURRENT", "hygdata_v41.csv")

    ko = read_po([os.path.join(st, "po", "stellarium-sky", "ko.po"), os.path.join(st, "po", "stellarium-skycultures", "ko.po")])
    print(f"한국어 번역 {len(ko)}개")

    # 1) 천체 대상 목록
    dso = build_dso(st, ongc, ko)
    fields = ["ra", "dec", "mag", "type", "maj", "min", "pa", "ids", "names", "namesKo"]
    write_json(os.path.join(OUT, "objects", "dso.json"), {
        "description": "심우주 천체 목록 (Stellarium DSO 카탈로그 + OpenNGC 일반 이름, 한국어 이름은 Stellarium 번역)",
        "fields": fields, "typeKo": TYPE_KO,
        "rows": [[r[k] for k in fields] for r in dso],
    })
    print(f"objects/dso.json: {len(dso)}개 (이름 있는 천체 {sum(1 for r in dso if r['names'])}개)")

    # 2) 항성 목록
    named, hip_hd = build_stars(hyg, ko)
    write_json(os.path.join(OUT, "stars", "named_stars.json"), {
        "description": "고유명·바이어·플램스티드 별 (HYG v4.1, 한국어 고유명은 Stellarium 번역)", "stars": named})
    write_json(os.path.join(OUT, "stars", "hip_hd.json"), {"description": "HIP → HD (HYG v4.1)", "pairs": hip_hd})
    print(f"stars/named_stars.json: {len(named)}개, stars/hip_hd.json: {len(hip_hd)}쌍")

    # 3) 인덱스: 목록을 만들 때마다 항상 다시 만든다
    gaia_refreshed = False
    if not args.skip_gaia_refresh:
        try:
            n = refresh_gaia_fields()
            gaia_refreshed = True
            print(f"index/gaia_dr3_deepsky_index.json: VizieR 에서 다시 받음 ({n} stars)")
        except Exception as e:  # 네트워크 불가 등
            print(f"경고: Gaia 필드 인덱스를 VizieR 에서 다시 받지 못해 기존 파일을 유지합니다 ({e.__class__.__name__}: {e})")
    sys.path.insert(0, HERE)
    import build_allsky_index as bai
    star_dir = os.path.join(st, "stars", "hip_gaia3")
    cat = bai.read_stellarium(star_dir)
    lists = {}
    for rel in ("objects/dso.json", "objects/featured_dso.json", "stars/named_stars.json", "stars/hip_hd.json",
                "index/reference_fields.json"):
        p = os.path.join(OUT, rel)
        if os.path.exists(p):
            lists[rel] = sha256(p)
    star_source_hash = hashlib.sha256()
    for f in sorted(os.listdir(star_dir)):
        if f.startswith("stars_") and f.endswith(".cat"):
            star_source_hash.update(open(os.path.join(star_dir, f), "rb").read())
    allsky_meta = bai.build(cat, "Stellarium hip_gaia3 stars_0..3 (Hipparcos + Gaia DR3, epoch J2016.0)",
                            os.path.join(OUT, "index", "allsky"),
                            extra_meta={"builtFrom": {"starSource": star_source_hash.hexdigest(), "lists": lists}})

    # 4) manifest
    files = {}
    for dirpath, _, fnames in os.walk(OUT):
        for fn in sorted(fnames):
            if fn in ("manifest.json", "README.md"):
                continue
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, OUT).replace(os.sep, "/")
            files[rel] = {"sha256": sha256(full), "bytes": os.path.getsize(full)}
    manifest = {
        "version": datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d%H%M%S"),
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "sources": {
            "stellarium": {"url": SOURCES["stellarium"][0], "commit": git_rev(st), "license": "GPL-2.0-or-later"},
            "OpenNGC": {"url": SOURCES["OpenNGC"][0], "commit": git_rev(ongc), "license": "CC-BY-SA-4.0"},
            "HYG-Database": {"url": SOURCES["HYG-Database"][0], "commit": git_rev(os.path.join(args.cache, "HYG-Database")), "license": "CC-BY-SA-4.0"},
        },
        "counts": {"dso": len(dso), "namedStars": len(named), "hipHd": len(hip_hd),
                   "allskyStars": allsky_meta["starCount"], "allskyQuads": allsky_meta["quadCount"]},
        "index": {"allsky": {"builtFrom": allsky_meta["builtFrom"]},
                  "gaiaFields": {"refreshedFromVizieR": gaia_refreshed}},
        "files": files,
    }
    write_json(os.path.join(OUT, "manifest.json"), manifest, compact=False)
    print(f"manifest.json: 파일 {len(files)}개")


if __name__ == "__main__":
    main()
