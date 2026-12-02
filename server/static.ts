import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { dirname } from 'path';
import { fileURLToPath } from 'url';

import { staticAssetLimiter } from './middleware/rateLimiter';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Vite puts a content hash in every file name under /assets, so a file there never changes. */
export const IMMUTABLE_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** The HTML shell must always be revalidated so a new deploy is picked up at once. */
export const HTML_CACHE_CONTROL = 'no-cache';

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function acceptsEncoding(req: Request, encoding: 'br' | 'gzip'): boolean {
  const header = req.headers['accept-encoding'];
  if (typeof header !== 'string') return false;
  return header.split(',').some((part) => {
    const [name, ...params] = part.trim().split(';');
    if (name.trim().toLowerCase() !== encoding) return false;
    const q = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    return !q || Number.parseFloat(q.slice(2)) > 0;
  });
}

/**
 * Serves `file.br` / `file.gz` written next to a hashed asset at build time
 * (scripts/precompress-assets.mjs) when the browser accepts it. No CPU is spent
 * compressing at request time; anything without a precompressed copy falls
 * through to express.static unchanged.
 */
export function createPrecompressedAssetHandler(assetsDir: string) {
  const root = path.resolve(assetsDir);
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const ext = path.extname(req.path).toLowerCase();
    const contentType = CONTENT_TYPES[ext];
    if (!contentType) return next();

    let relative: string;
    try {
      relative = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    const filePath = path.resolve(root, `.${relative}`);
    if (!filePath.startsWith(root + path.sep)) return next();

    res.append('Vary', 'Accept-Encoding');
    for (const [encoding, suffix] of [['br', '.br'], ['gzip', '.gz']] as const) {
      if (!acceptsEncoding(req, encoding)) continue;
      const candidate = `${filePath}${suffix}`;
      if (!fs.existsSync(candidate)) continue;
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', IMMUTABLE_ASSET_CACHE_CONTROL);
      return res.sendFile(candidate, { cacheControl: false, lastModified: false });
    }
    return next();
  };
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, 'public');

  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`
    );
  }

  const assetsPath = path.join(distPath, 'assets');
  app.use(
    '/assets',
    staticAssetLimiter,
    createPrecompressedAssetHandler(assetsPath),
    express.static(assetsPath, { immutable: true, maxAge: '365d', index: false })
  );

  app.use(
    staticAssetLimiter,
    express.static(distPath, {
      index: false,
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', HTML_CACHE_CONTROL);
      },
    })
  );
  app.use('*', staticAssetLimiter, (_req, res) => {
    res.setHeader('Cache-Control', HTML_CACHE_CONTROL);
    res.sendFile(path.resolve(distPath, 'index.html'));
  });
}
