import fs from 'fs';
import { build } from 'esbuild';

const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));

// Packages that stay in node_modules instead of being bundled:
// - loaded lazily and only for rare jobs (PDF payslips, LINE push, mail), so
//   bundling them would only add to every cold start;
// - read files next to their own source at runtime (connect-pg-simple reads
//   table.sql), or have optional native parts (pg -> pg-native).
// Everything else is bundled into dist/index.js: one file loads much faster
// than resolving hundreds of separate modules when a new instance starts.
const KEEP_EXTERNAL = [
  'puppeteer-core',
  '@line/bot-sdk',
  'nodemailer',
  'connect-pg-simple',
  'pg',
  'pg-native',
  'jszip',
  'qrcode',
];

await build({
  entryPoints: ['server/index.ts'],
  platform: 'node',
  bundle: true,
  external: KEEP_EXTERNAL,
  format: 'esm',
  outdir: 'dist',
  target: 'node24',
  // Bundled CommonJS packages call require(); give the ESM bundle one.
  banner: {
    js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);",
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'process.env.APP_VERSION': JSON.stringify(packageJson.version),
  },
});
