#!/usr/bin node
// ---------------------------------------------------------------------------
// Zero-dependency build: bundles src/ (native ESM, no third-party code) into
//   dist/jhgrid.esm.js   - single-file ES module (package "main"/"module")
//   dist/jhgrid.js       - single-file IIFE, global JHGrid.<name>
//   dist/jhgrid.min.js   - same IIFE with whitespace-only minification
//
// The bundler is deliberately tiny: it inlines the local modules in
// dependency order, strips their import/export keywords, and keeps every
// internal binding intact. No node_modules, no network, no transpilation.
// ---------------------------------------------------------------------------

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(resolve(fileURLToPath(import.meta.url)));
const SRC = join(ROOT, 'src');
const DIST = join(ROOT, 'dist');

async function readSrc(name) {
  return readFile(join(SRC, name), 'utf8');
}

// Convert an import/export-bearing module body into plain declarations that
// can share one module scope. Export names are collected for the entry's
// public surface.
function stripModuleSyntax(code) {
  const exported = new Set();
  let out = code
    // export { a, b as c } from './x.js';  (re-exports — drop, handled at entry)
    .replace(/export\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];?/g, '')
    // export { a, b };
    .replace(/export\s*\{([^}]*)\};?/g, (_m, names) => {
      for (const part of names.split(',')) {
        const n = part.trim();
        if (!n) continue;
        const [orig, alias] = n.split(/\s+as\s+/).map((s) => s.trim());
        exported.add(alias || orig);
      }
      return '';
    })
    // export const/let/class/function NAME
    .replace(/export\s+(const|let|class|function)\s+([A-Za-z0-9_$]+)/g, (_m, kind, name) => {
      exported.add(name);
      return `${kind} ${name}`;
    })
    // export default ...
    .replace(/export\s+default\s+/g, 'const __default = ')
    // local import statements: bindings become plain references in scope
    .replace(/import\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"];?/g, '')
    .replace(/import\s+([A-Za-z0-9_$]+)\s+from\s*['"][^'"]+['"];?/g, '');
  return { code: out, exported };
}

async function build() {
  await mkdir(DIST, { recursive: true });

  // Dependency order: leaves first, entry last.
  const order = [
    'theme.js',
    'events.js',
    'styles.js',
    'data-manager.js',
    'renderer.js',
    'editor-surface.js',
    'renderers.js',
    'editors.js',
    'scroller.js',
    'jhgrid-core.js',
    'styles.js', // constants re-exported; body appears only once below
  ];
  const seen = new Set();
  const bodies = [];
  const allExported = new Set();
  for (const name of order) {
    if (seen.has(name)) continue;
    seen.add(name);
    const raw = await readSrc(name);
    const { code, exported } = stripModuleSyntax(raw);
    exported.forEach((e) => allExported.add(e));
    bodies.push(`// ===== ${name} =====\n${code}`);
  }

  const banner = `/* JHGrid @jh-grid/jhgrid-js - zero-dependency canvas data grid. Built ${new Date().toISOString().slice(0, 10)} */`;

  // ---- ESM single file: expose the entry's public names -------------------
  const esmExports = [
    'JHGrid', 'DEFAULT_THEME', 'CellRenderers', 'BuiltinRenderers', 'CellEditors',
    'GRID_CLASSES', 'registerCellRenderer', 'registerCellEditor',
    'Renderer', 'DataManager', 'LocalDataSource', 'VERSION', 'SUPPORTED_BROWSERS',
    'resolveTheme', 'mergeTheme', 'applyThemeCssVars', 'THEME_CSS_VARS',
  ].filter((n) => allExported.has(n));

  const esm = `${banner}
${bodies.join('\n\n')}

export { ${esmExports.join(', ')} };
export default { JHGrid, DEFAULT_THEME, CellRenderers, BuiltinRenderers, CellEditors, GRID_CLASSES, VERSION, SUPPORTED_BROWSERS };
`;
  await writeFile(join(DIST, 'jhgrid.esm.js'), esm, 'utf8');

  // ---- IIFE single file: global JHGrid.NAME -------------------------------
  const iifeBody = `${banner}
(function (global) {
  "use strict";
${bodies.join('\n\n')}

  var __exports = { ${esmExports.join(', ')} };
  global.JHGrid = Object.assign(global.JHGrid || {}, __exports);
  global.JHGrid.JHGrid = JHGrid; // constructor also at JHGrid.JHGrid (pre-0.3.4 shape)
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
`;
  await writeFile(join(DIST, 'jhgrid.js'), iifeBody, 'utf8');

  // whitespace-only minification (no token mangling: keeps the public names
  // and the demo working; removes comments and redundant blanks).
  const min = iifeBody
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    .replace(/\n\s*\n/g, '\n')
    .replace(/^\s+/gm, '')
    .replace(/\s{2,}/g, ' ');
  await writeFile(join(DIST, 'jhgrid.min.js'), min, 'utf8');

  // Sanity: the ESM bundle must itself parse as a module.
  await import(pathToFileURL(join(DIST, 'jhgrid.esm.js')).href + '?t=' + Date.now());
  console.log('build ok:', esmExports.length, 'exports ->',
    ['jhgrid.esm.js', 'jhgrid.js', 'jhgrid.min.js'].join(', '));
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
