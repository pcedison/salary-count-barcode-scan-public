#!/usr/bin/env node
// Writes .br and .gz copies next to every compressible file in dist/public/assets,
// so the server can send compressed hashed assets without compressing per request.
// A copy is kept only when it is meaningfully smaller than the original.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const assetsDir = path.resolve(process.argv[2] ?? 'dist/public/assets');
const EXTENSIONS = new Set(['.js', '.mjs', '.css', '.svg', '.json']);
const MIN_BYTES = 1024;

if (!fs.existsSync(assetsDir)) {
  console.error(`[precompress-assets] ${assetsDir} not found`);
  process.exit(1);
}

let files = 0;
let before = 0;
let afterBr = 0;
for (const name of fs.readdirSync(assetsDir)) {
  const ext = path.extname(name).toLowerCase();
  if (!EXTENSIONS.has(ext)) continue;
  const filePath = path.join(assetsDir, name);
  const source = fs.readFileSync(filePath);
  if (source.length < MIN_BYTES) continue;

  const br = zlib.brotliCompressSync(source, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: source.length,
    },
  });
  const gz = zlib.gzipSync(source, { level: 9 });

  if (br.length < source.length * 0.9) fs.writeFileSync(`${filePath}.br`, br);
  if (gz.length < source.length * 0.9) fs.writeFileSync(`${filePath}.gz`, gz);
  files += 1;
  before += source.length;
  afterBr += Math.min(br.length, source.length);
}

console.log(
  `[precompress-assets] ${files} files: ${(before / 1024).toFixed(0)} KB -> ${(afterBr / 1024).toFixed(0)} KB (brotli)`
);
