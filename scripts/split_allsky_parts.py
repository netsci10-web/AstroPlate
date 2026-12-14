#!/usr/bin/env python3
"""
이미 만들어진 전천 인덱스(stars.bin / ids.bin / quads.bin)를 4MB 이하 조각으로 나누고
meta.json 과 manifest.json 을 맞춘다. (전체 다시 만들기 npm run catalogs:build 없이)

  python3 scripts/split_allsky_parts.py
"""
import hashlib, json, os, sys

sys.path.insert(0, os.path.dirname(__file__))
from build_allsky_index import write_parts  # noqa: E402

ROOT = os.path.join(os.path.dirname(__file__), "..", "public", "catalogs")
OUT = os.path.join(ROOT, "index", "allsky")

meta_path = os.path.join(OUT, "meta.json")
meta = json.load(open(meta_path))
expect = {"stars": meta["starCount"] * 16, "ids": meta["starCount"] * 8, "quads": meta["quadCount"] * 16}
files = {}
for name, nbytes in expect.items():
    single = os.path.join(OUT, f"{name}.bin")
    if os.path.exists(single):
        data = open(single, "rb").read()
    else:
        data = b"".join(open(os.path.join(OUT, fn), "rb").read() for fn in meta.get("files", {}).get(name, []))
    if len(data) != nbytes:
        sys.exit(f"✗ {name}: {len(data)} 바이트 — meta.json 기준 {nbytes} 바이트와 다릅니다 (옛 파일이 섞였을 수 있음)")
    files[name] = write_parts(OUT, name, data)
meta["files"] = files
meta["bytes"] = expect
json.dump(meta, open(meta_path, "w"), ensure_ascii=False)

man_path = os.path.join(ROOT, "manifest.json")
man = json.load(open(man_path))
man["files"] = {k: v for k, v in man["files"].items() if not k.startswith("index/allsky/")}
for fn in sorted(os.listdir(OUT)):
    full = os.path.join(OUT, fn)
    man["files"][f"index/allsky/{fn}"] = {"sha256": hashlib.sha256(open(full, "rb").read()).hexdigest(), "bytes": os.path.getsize(full)}
man["files"] = dict(sorted(man["files"].items()))
json.dump(man, open(man_path, "w"), ensure_ascii=False, indent=2)
print("✓", {k: len(v) for k, v in files.items()}, "조각")
