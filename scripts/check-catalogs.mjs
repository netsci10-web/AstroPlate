#!/usr/bin/env node
/**
 * public/catalogs 의 목록과 인덱스가 서로 맞는지 확인한다 (npm run build 전에 자동 실행).
 *
 *  1. manifest.json 에 적힌 모든 파일이 있고 sha256 이 같은지
 *  2. manifest 에 없는 파일이 새로 생기지 않았는지
 *  3. 전천 인덱스가 '지금의' 목록 파일들로 만들어졌는지 (index/allsky/meta.json 의 builtFrom)
 *
 * 목록을 고치거나 새로 받았다면: npm run catalogs:build  (목록 → 인덱스 → manifest 를 한 번에 다시 만듦)
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public', 'catalogs');
const LIST_FILES = [
  'objects/dso.json',
  'objects/featured_dso.json',
  'stars/named_stars.json',
  'stars/hip_hd.json',
  'index/reference_fields.json',
];
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const errors = [];

const manifestPath = join(root, 'manifest.json');
if (!existsSync(manifestPath)) {
  console.error('✗ public/catalogs/manifest.json 이 없습니다. npm run catalogs:build 를 실행하세요.');
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

for (const [rel, info] of Object.entries(manifest.files || {})) {
  const p = join(root, rel);
  if (!existsSync(p)) errors.push(`없는 파일: ${rel}`);
  else if (sha(p) !== info.sha256) errors.push(`manifest 이후 바뀐 파일: ${rel}`);
}

const walk = (d) =>
  readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
for (const p of walk(root)) {
  const rel = relative(root, p).split(sep).join('/');
  if (rel === 'manifest.json' || rel.endsWith('README.md')) continue;
  if (!manifest.files?.[rel]) errors.push(`manifest 에 없는 파일: ${rel}`);
}

const allskyMeta = join(root, 'index', 'allsky', 'meta.json');
// 전천 인덱스 조각들의 크기가 meta.json 의 별·quad 개수와 맞는지 (옛 파일이 섞이면 솔빙이 조용히 실패한다)
if (existsSync(allskyMeta)) {
  const m = JSON.parse(readFileSync(allskyMeta, 'utf8'));
  const expect = { stars: m.starCount * 16, ids: m.starCount * 8, quads: m.quadCount * 16 };
  for (const [name, nbytes] of Object.entries(expect)) {
    const parts = m.files?.[name] ?? [`${name}.bin`];
    let total = 0;
    for (const fn of parts) {
      const p = join(root, 'index', 'allsky', fn);
      if (!existsSync(p)) errors.push(`전천 인덱스 조각이 없습니다: ${fn}`);
      else {
        const sz = statSync(p).size;
        if (sz > 4 * 1024 * 1024) errors.push(`전천 인덱스 조각이 4MB 를 넘습니다: ${fn} (${sz} 바이트)`);
        total += sz;
      }
    }
    if (total !== nbytes) errors.push(`전천 인덱스 ${name}: ${total} 바이트 — meta.json 기준 ${nbytes} 바이트와 다릅니다`);
  }
}
if (!existsSync(allskyMeta)) errors.push('전천 인덱스 index/allsky/meta.json 이 없습니다');
else {
  const built = JSON.parse(readFileSync(allskyMeta, 'utf8')).builtFrom?.lists || {};
  for (const rel of LIST_FILES) {
    const p = join(root, rel);
    if (!existsSync(p)) {
      errors.push(`목록 파일이 없습니다: ${rel}`);
      continue;
    }
    if (built[rel] !== sha(p)) errors.push(`목록이 바뀌었는데 인덱스를 다시 만들지 않았습니다: ${rel}`);
  }
}

if (errors.length) {
  console.error('✗ catalogs 검사 실패:\n  - ' + errors.join('\n  - '));
  console.error('→ npm run catalogs:build 로 목록·인덱스·manifest 를 함께 다시 만드세요.');
  process.exit(1);
}
console.log(`✓ catalogs 검사 통과 (manifest ${manifest.version}, 파일 ${Object.keys(manifest.files).length}개)`);
