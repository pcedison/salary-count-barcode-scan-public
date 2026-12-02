import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('./storage', () => ({ storage: {} }));

import { createPrecompressedAssetHandler, IMMUTABLE_ASSET_CACHE_CONTROL } from './static';
import { isSessionFreePath } from './session';

let dir: string;
let baseUrl: string;
let close: () => Promise<void>;
const source = 'console.log("hello");'.repeat(200);

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-'));
  fs.writeFileSync(path.join(dir, 'app-abc123.js'), source);
  fs.writeFileSync(path.join(dir, 'app-abc123.js.br'), zlib.brotliCompressSync(source));
  fs.writeFileSync(path.join(dir, 'app-abc123.js.gz'), zlib.gzipSync(source));
  fs.writeFileSync(path.join(dir, 'plain-def456.js'), source);

  const app = express();
  app.use('/assets', createPrecompressedAssetHandler(dir), express.static(dir, { immutable: true, maxAge: '365d' }));
  const server = await new Promise<import('http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address() as import('net').AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  close = () => new Promise((resolve) => server.close(() => resolve()));
});

afterAll(async () => {
  await close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('precompressed hashed assets', () => {
  it('sends the brotli copy with a one-year immutable cache', async () => {
    const res = await fetch(`${baseUrl}/assets/app-abc123.js`, { headers: { 'accept-encoding': 'br, gzip' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('br');
    expect(res.headers.get('cache-control')).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    expect(res.headers.get('vary')).toContain('Accept-Encoding');
    expect(await res.text()).toBe(source);
  });

  it('falls back to gzip, then to the plain file', async () => {
    const gz = await fetch(`${baseUrl}/assets/app-abc123.js`, { headers: { 'accept-encoding': 'gzip' } });
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(await gz.text()).toBe(source);

    const plain = await fetch(`${baseUrl}/assets/plain-def456.js`, { headers: { 'accept-encoding': 'br' } });
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(plain.headers.get('cache-control')).toContain('immutable');
    expect(await plain.text()).toBe(source);
  });

  it('ignores an encoding the browser refuses with q=0', async () => {
    const res = await fetch(`${baseUrl}/assets/app-abc123.js`, { headers: { 'accept-encoding': 'br;q=0, gzip' } });
    expect(res.headers.get('content-encoding')).toBe('gzip');
  });

  it('never serves files outside the assets folder', async () => {
    const res = await fetch(`${baseUrl}/assets/..%2f..%2fetc%2fpasswd.js`, { headers: { 'accept-encoding': 'br' } });
    expect(res.status).not.toBe(200);
  });
});

describe('session-free paths', () => {
  it('skips the session store only for static files and health checks', () => {
    expect(isSessionFreePath('/assets/app-abc123.js')).toBe(true);
    expect(isSessionFreePath('/live')).toBe(true);
    expect(isSessionFreePath('/ready')).toBe(true);
    expect(isSessionFreePath('/favicon.ico')).toBe(true);
    expect(isSessionFreePath('/api/line/clock-in')).toBe(false);
    expect(isSessionFreePath('/api/admin/session')).toBe(false);
    expect(isSessionFreePath('/clock-in')).toBe(false);
  });
});
