import { build } from 'esbuild';
import fs from 'node:fs';
await build({ entryPoints: ['src/main.js'], bundle: true, format: 'esm', outfile: 'public/bundle.js', minify: true, sourcemap: true, target: 'es2022', logLevel: 'warning' });
fs.copyFileSync('node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs', 'public/pdf.worker.min.mjs');
console.log('built');
