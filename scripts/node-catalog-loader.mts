/** Node(테스트)에서 public/catalogs 를 fetch 대신 파일로 읽도록 설정 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const CATALOG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'catalogs');

export async function useFileCatalogs(): Promise<void> {
  (globalThis as any).localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { setCatalogLoader } = await import('../src/utils/catalogStore.ts');
  setCatalogLoader(async (rel: string) => {
    const p = path.join(CATALOG_DIR, rel);
    const ok = fs.existsSync(p);
    const buf = ok ? fs.readFileSync(p) : Buffer.alloc(0);
    return {
      ok,
      json: async () => JSON.parse(buf.toString('utf8')),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  });
}

export function readCatalogJson<T = any>(rel: string): T {
  return JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, rel), 'utf8'));
}
