// ---------------------------------------------------------------------------
// Node-only unit tests: no DOM/browser required. Run with node test/unit.mjs.
// Covers the theme-merge invariants and the data layer that setTheme must
// never disturb.
// ---------------------------------------------------------------------------

import assert from 'node:assert/strict';
import {
  DEFAULT_THEME, resolveTheme, mergeTheme, applyThemeCssVars, THEME_CSS_VARS,
} from '../src/theme.js';
import { DataManager, LocalDataSource } from '../src/data-manager.js';
import { EventEmitter } from '../src/events.js';

let n = 0;
const failures = [];
async function test(name, fn) {
  n++;
  try { await fn(); console.log('  PASS', name); }
  catch (e) { failures.push(name); console.error('  FAIL', name, '\n   ', e.message); }
}
// Resolve once the chunk holding a given ROW index is resident. Waiting on a
// chunk count alone cannot detect an LRU *replacement* (count stays at the
// cap), so tests that evict must wait on a representative row instead.
const waitForChunk = async (dm, rowIndex, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!dm.hasChunk(rowIndex) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
};
const waitForChunks = async (dm, count, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (dm.cachedChunkCount < count && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function main() {
console.log('== theme model ==');

await test('DEFAULT_THEME is frozen', () => {
  assert.throws(() => { DEFAULT_THEME.headerBg = '#000'; });
});

await test('resolveTheme merges against defaults and returns a fresh object', () => {
  const a = resolveTheme({ headerBg: '#123456' });
  const b = resolveTheme({ headerBg: '#654321' });
  assert.equal(a.headerBg, '#123456');
  assert.equal(b.headerBg, '#654321');
  assert.equal(a.cellText, DEFAULT_THEME.cellText); // untouched keys default
  assert.notEqual(a, b);
  assert.notEqual(a, DEFAULT_THEME);
});

await test('unknown theme keys are ignored', () => {
  const t = resolveTheme({ notARealKey: 'x', rowEven: '#abc' });
  assert.equal(t.rowEven, '#abc');
  assert.equal('notARealKey' in t, false);
});

await test('mergeTheme mutates the SAME object reference (no rewiring)', () => {
  const t = resolveTheme({ headerBg: '#aaaaaa' });
  const ref = t;
  mergeTheme(t, { headerBg: '#bbbbbb', scrollbarThumb: '#cccccc' });
  assert.equal(t, ref);
  assert.equal(t.headerBg, '#bbbbbb');
  assert.equal(t.scrollbarThumb, '#cccccc');
  assert.equal(t.rowEven, DEFAULT_THEME.rowEven);
});

await test('mergeTheme ignores unknown keys and tolerates bad input', () => {
  const t = resolveTheme();
  mergeTheme(t, null);
  mergeTheme(t, undefined);
  mergeTheme(t, { bogus: 1 });
  assert.deepEqual({ ...t }, { ...resolveTheme() });
});

await test('every DOM token has a bridged CSS variable', () => {
  for (const key of Object.keys(THEME_CSS_VARS)) {
    assert.ok(key in DEFAULT_THEME, `${key} must be a real theme key`);
    assert.match(THEME_CSS_VARS[key], /^--jhg-/);
  }
});

await test('applyThemeCssVars writes vars and tolerates a missing element', () => {
  const vars = {};
  const fakeEl = { style: { setProperty: (k, v) => { vars[k] = v; } } };
  const t = resolveTheme({ selectionColor: '#ff0000' });
  applyThemeCssVars(t, fakeEl);
  assert.equal(vars['--jhg-accent'], '#ff0000');
  assert.doesNotThrow(() => applyThemeCssVars(t, null));
  assert.doesNotThrow(() => applyThemeCssVars(t, {}));
});

console.log('== DataManager (must be theme-switch agnostic) ==');

await test('getRow returns null on miss, triggers one fetch, resolves after load', async () => {
  let calls = 0;
  const dm = new DataManager({
    chunkSize: 10, maxChunks: 2,
    fetchData: async (page, size) => {
      calls++;
      return { rows: Array.from({ length: size }, (_, i) => ({ id: page * size + i })) };
    },
  });
  assert.equal(dm.getRow(0), null);
  assert.equal(dm.getRow(0), null); // deduped: still one in-flight
  await waitForChunks(dm, 1);
  assert.equal(calls, 1);
  assert.deepEqual(dm.getRow(0), { id: 0 });
  assert.deepEqual(dm.getRow(9), { id: 9 });
});

await test('LRU eviction respects maxChunks', async () => {
  const dm = new DataManager({
    chunkSize: 5, maxChunks: 2,
    fetchData: async (page) => ({ rows: Array.from({ length: 5 }, (_, i) => ({ id: page * 5 + i })) }),
  });
  dm.getRow(0); await waitForChunks(dm, 1);    // chunk 0 = rows 0-4
  dm.getRow(5); await waitForChunks(dm, 2);    // chunk 1 = rows 5-9
  dm.getRow(10);                                // chunk 2 = rows 10-14 -> evicts chunk 0
  await waitForChunk(dm, 10);                   // wait for the REPLACEMENT chunk (by a row it holds)
  assert.equal(dm.cachedChunkCount, 2);
  // hasChunk takes a ROW index: rows 0-4's chunk is gone, 5-9 and 10-14 remain
  assert.equal(dm.hasChunk(0), false);   // row 0 -> evicted chunk 0
  assert.equal(dm.hasChunk(7), true);    // row 7 -> retained chunk 1
  assert.equal(dm.hasChunk(12), true);   // row 12 -> new chunk 2
  assert.deepEqual([...dm._chunks.keys()].sort((a, b) => a - b), [1, 2]);
});

await test('clear() empties chunks without external references', async () => {
  const dm = new DataManager({
    chunkSize: 5,
    fetchData: async (page) => ({ rows: [{ page }] }),
  });
  dm.getRow(0);
  await waitForChunks(dm, 1);
  assert.equal(dm.cachedChunkCount, 1);
  dm.clear();
  assert.equal(dm.cachedChunkCount, 0);
  assert.equal(dm.inFlightCount, 0);
});

await test('a setFetch supersedes in-flight answers (no stale cache write)', async () => {
  let resolveFirst;
  const dm = new DataManager({
    chunkSize: 5,
    fetchData: () => new Promise((res) => { resolveFirst = () => res({ rows: [{ stale: true }] }); }),
  });
  dm.getRow(0);
  const staleGeneration = dm._generation;
  dm.setFetch(async () => ({ rows: [{ fresh: true }] }));
  assert.notEqual(dm._generation, staleGeneration);
  resolveFirst(); // old fetch resolves after supersession
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dm.cachedChunkCount, 0); // stale answer thrown away
  // drive the NEW fetch and poll (do not rely on hook-vs-resolution ordering)
  dm.getRow(0);
  for (let i = 0; i < 50 && dm.cachedChunkCount === 0; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(dm.getRow(0), { fresh: true });
});

await test('LocalDataSource slices pages from an in-memory array', async () => {
  const lds = new LocalDataSource([{ a: 1 }, { a: 2 }, { a: 3 }]);
  const meta = await lds.fetchMeta();
  assert.equal(meta.totalRows, 3);
  const page = await lds.fetchData(1, 2);
  assert.deepEqual(page.rows, [{ a: 3 }]);
});

await test('LocalDataSource accepts a function and a promise', async () => {
  const lds = new LocalDataSource(async () => [{ x: 1 }]);
  const meta = await lds.fetchMeta();
  assert.equal(meta.totalRows, 1);
});

console.log('== EventEmitter ==');

await test('on/off/once/listenerCount semantics', () => {
  const ee = new EventEmitter();
  const fn = () => {};
  const off = ee.on('e', fn);
  ee.on('e', fn); // same fn replaces, does not duplicate
  assert.equal(ee.listenerCount('e'), 1);
  assert.equal(ee.off('e', fn), true);
  assert.equal(ee.listenerCount('e'), 0);
  off(); // safe after removal
  let onceCount = 0;
  ee.on('x', () => { onceCount++; }, { once: true });
  ee.emit('x'); ee.emit('x');
  assert.equal(onceCount, 1);
});

await test('a throwing handler does not stop the others', () => {
  const ee = new EventEmitter();
  let reached = false;
  ee.on('e', () => { throw new Error('boom'); });
  ee.on('e', () => { reached = true; });
  ee.emit('e');
  assert.equal(reached, true);
});
}

main().then(() => {
  console.log(`\n${n} unit checks finished, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error(' -', f);
    process.exit(1);
  }
});
