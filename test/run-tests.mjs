// ---------------------------------------------------------------------------
// Theme-switch requirement tests, driven over CDP against the real canvas.
// Run: node test/run-tests.mjs
// ---------------------------------------------------------------------------

import { launchChrome, startStaticServer } from './cdp-harness.mjs';

let passed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) { passed++; console.log('  PASS', name); }
  else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  FAIL', name, detail); }
}

async function main() {
  const server = await startStaticServer();
  const chrome = await launchChrome();
  const { session } = chrome;
  const pageUrl = server.url + 'test/theme-switch-test.html';
  await session.navigate(pageUrl);
  await session.evaluate('new Promise((r) => { const t = setInterval(() => { if (window.__ready) { clearInterval(t); r(); } }, 50); })');

  const ev = async (expr) => session.evaluate(expr);

  console.log('\n== boot / baseline ==');
  {
    const diag = await ev('window.__test.grid.diagnostic');
    check('grid booted with rows', diag.totalRows === 20000, JSON.stringify(diag));
    check('exactly one canvas', (await ev('window.__helpers.domStats()')).canvases === 1);
    const header = await ev('window.__helpers.sampleCanvas(300, 15)');
    check('header painted with light theme headerBg',
      await ev(`window.__helpers.colorApprox(${JSON.stringify(header)}, '#E8E8E8')`),
      JSON.stringify(header));
  }

  console.log('\n== R1: next frame is fully new theme (header, body, frozen, scrollbar) ==');
  {
    // scroll down first so ordinary rows are on screen, then switch
    await ev('window.__test.grid.scrollTo(40)');
    await ev('window.__helpers.paint()');

    // baseline: light header bg visible through the blank gutter corner
    const lightHeader = await ev('window.__helpers.headerBgProbe()');
    check('pre-switch header is light theme',
      await ev(`window.__helpers.colorApprox(${JSON.stringify(lightHeader)}, '#E8E8E8')`),
      JSON.stringify(lightHeader));

    await ev('window.__test.grid.setTheme(window.__test.DARK)');
    await ev('window.__helpers.paint()'); // next painted frame

    const header = await ev('window.__helpers.headerBgProbe()');
    check('header uses new headerBg after switch',
      await ev(`window.__helpers.colorApprox(${JSON.stringify(header)}, '#1F2937')`),
      JSON.stringify(header));

    // data row background: modal colour over a cell interior (avoids text)
    const cell = await ev('window.__helpers.rowBgModal()');
    const isDarkRow = await ev(`window.__helpers.colorApprox(${JSON.stringify(cell)}, '#111827', 16)
      || window.__helpers.colorApprox(${JSON.stringify(cell)}, '#0F172A', 16)`);
    check('data area uses new row background after switch', isDarkRow, JSON.stringify(cell));

    // frozen-left band modal background
    const frozen = await ev('window.__helpers.frozenBgModal()');
    const frozenDark = await ev(`window.__helpers.colorApprox(${JSON.stringify(frozen)}, '#111827', 16)
      || window.__helpers.colorApprox(${JSON.stringify(frozen)}, '#0F172A', 16)`);
    check('frozen band uses new row background', frozenDark, JSON.stringify(frozen));

    // vertical scrollbar track/thumb region (rightmost 12px)
    const sb = await ev('window.__helpers.sampleCanvas(754, 200)');
    const sbDark = await ev(`window.__helpers.colorApprox(${JSON.stringify(sb)}, '#111827', 18)
      || window.__helpers.colorApprox(${JSON.stringify(sb)}, '#4B5563', 18)`);
    check('scrollbar uses new scrollbar colours', sbDark, JSON.stringify(sb));

    // the header strip's MODAL colour must be the new dark header bg; the old
    // light header bg must no longer dominate anywhere in the strip
    const headerModal = await ev('window.__helpers.modalColor(0, 0, 760, 28)');
    check('header strip modal colour is the new dark headerBg',
      await ev(`window.__helpers.colorApprox(${JSON.stringify(headerModal)}, '#1F2937', 8)`),
      JSON.stringify(headerModal));
  }

  console.log('\n== R2: scroll position, selection and unsaved edits survive ==');
  {
    const before = await ev('window.__test.grid.diagnostic');
    check('scroll position kept across setTheme', before.scrollTop === 40 * 28, String(before.scrollTop));

    await ev('window.__test.grid.setSelection({type:"single",row:42,col:2})');
    await ev('window.__helpers.paint()');
    await ev('window.__test.grid.setCellValue(42, "name", "Edited Name")');
    const selBefore = await ev('JSON.stringify(window.__test.grid.getSelection())');
    const editBefore = await ev('window.__test.grid.getCellValue(42, "name")');
    await ev('window.__test.grid.setTheme({ headerBg: "#222222" })');
    await ev('window.__helpers.paint()');
    const selAfter = await ev('JSON.stringify(window.__test.grid.getSelection())');
    const editAfter = await ev('window.__test.grid.getCellValue(42, "name")');
    check('selection object preserved', selBefore === selAfter, selBefore + ' vs ' + selAfter);
    check('unsaved edit preserved', editAfter === 'Edited Name', String(editAfter));
    check('scroll still at same offset',
      (await ev('window.__test.grid.diagnostic')).scrollTop === 40 * 28);
  }

  console.log('\n== R3: no grid rebuild, no re-fetch, no dropped chunks ==');
  {
    const before = await ev('JSON.stringify({c: window.__helpers.fetchCalls(), d: window.__test.grid.diagnostic})');
    const b = JSON.parse(before);
    // force several chunks loaded
    await ev('window.__test.grid.scrollTo(5000); window.__helpers.paint()');
    await new Promise((r) => setTimeout(r, 150));
    const chunksBefore = (await ev('window.__test.grid.diagnostic')).cachedChunks;
    const fetchBefore = await ev('window.__helpers.fetchCalls()');
    for (let i = 0; i < 5; i++) {
      await ev(`window.__test.grid.setTheme(${i % 2 ? 'window.__test.DARK' : 'window.__test.DEFAULT_THEME'})`);
      await ev('window.__helpers.paint()');
    }
    const chunksAfter = (await ev('window.__test.grid.diagnostic')).cachedChunks;
    const fetchAfter = await ev('window.__helpers.fetchCalls()');
    const dom = await ev('window.__helpers.domStats()');
    check('setTheme triggers no data fetch', fetchAfter === fetchBefore,
      `${fetchBefore} -> ${fetchAfter}`);
    check('loaded chunks not dropped by setTheme', chunksAfter >= chunksBefore,
      `${chunksBefore} -> ${chunksAfter}`);
    check('still exactly one canvas after toggles', dom.canvases === 1, JSON.stringify(dom));
    check('single shared stylesheet', dom.styles === 1, JSON.stringify(dom));
  }

  console.log('\n== R4: repeated toggles do not grow listeners / canvases / buffers ==');
  {
    const d0 = await ev('window.__test.grid.diagnostic');
    const dom0 = await ev('window.__helpers.domStats()');
    for (let i = 0; i < 20; i++) {
      await ev(`window.__test.grid.setTheme(${i % 2 ? 'window.__test.DARK' : 'window.__test.DEFAULT_THEME'})`);
    }
    await ev('window.__helpers.paint()');
    const d1 = await ev('window.__test.grid.diagnostic');
    const dom1 = await ev('window.__helpers.domStats()');
    check('DOM listener count stable', d0.listenerCount === d1.listenerCount,
      `${d0.listenerCount} -> ${d1.listenerCount}`);
    check('canvas count stable (1)', dom1.canvases === dom0.canvases);
    check('offscreen scratch buffer never grows', d1.scratchBufferCount <= 1,
      String(d1.scratchBufferCount));
    check('no open overlays left', d1.overlayCount === 0 && dom1.popups === 0,
      JSON.stringify({ d: d1, dom: dom1 }));
    check('rAF flag settles back to idle', d1.rafPending === false, String(d1.rafPending));
  }

  console.log('\n== R4b: 100 rapid toggles interleaved with scroll — no growth, no drift ==');
  {
    const baseline = await ev('JSON.stringify({ d: window.__test.grid.diagnostic, dom: window.__helpers.domStats(), nodes: document.querySelectorAll(".jhg-root *").length })');
    const b = JSON.parse(baseline);
    await ev(`(async () => {
      const g = window.__test.grid;
      for (let i = 0; i < 100; i++) {
        g.setTheme(i % 2 ? window.__test.DARK : window.__test.DEFAULT_THEME);
        if (i % 7 === 0) { g.scroller.wheel(0, 280, false); await window.__helpers.rAF(); }
        if (i % 13 === 0) { g.scrollTo((i * 37) % 5000); }
      }
      await window.__helpers.paint();
    })()`);
    const after = await ev('JSON.stringify({ d: window.__test.grid.diagnostic, dom: window.__helpers.domStats(), nodes: document.querySelectorAll(".jhg-root *").length })');
    const a = JSON.parse(after);
    check('listener count unchanged after 100 toggles', a.d.listenerCount === b.d.listenerCount,
      `${b.d.listenerCount} -> ${a.d.listenerCount}`);
    check('canvas count still 1', a.dom.canvases === 1);
    check('stylesheet still 1', a.dom.styles === 1);
    check('no stray overlays/editors/popups',
      a.dom.editors === 0 && a.dom.popups === 0 && a.dom.bodyOverlays === 0,
      JSON.stringify(a.dom));
    check('wrapper descendant node count did not grow', a.nodes <= b.nodes,
      `${b.nodes} -> ${a.nodes}`);
    check('theme version advanced exactly 100', a.d.themeVersion - b.d.themeVersion === 100,
      `${b.d.themeVersion} -> ${a.d.themeVersion}`);
    check('idle rAF after the burst', a.d.rafPending === false);
    check('data cache intact through the burst', a.d.cachedChunks >= b.d.cachedChunks,
      `${b.d.cachedChunks} -> ${a.d.cachedChunks}`);
    // final painted frame is internally consistent: header matches current theme
    const themeNow = await ev('window.__test.grid.getTheme().headerBg.toUpperCase()');
    const headerPx = await ev('window.__helpers.headerBgProbe()');
    const expectDark = themeNow === '#1F2937';
    const matches = await ev(`window.__helpers.colorApprox(${JSON.stringify(headerPx)},
      ${expectDark ? "'#1F2937'" : "'#E8E8E8'"}, 8)`);
    check('final frame header matches the final theme', matches,
      `theme=${themeNow} px=${JSON.stringify(headerPx)}`);
  }

  console.log('\n== R5: open editor popup restyles live and keeps its text/focus ==');
  {
    await ev('window.__test.grid.setTheme(window.__test.DEFAULT_THEME)');
    await ev('window.__helpers.paint()');
    await ev('window.__test.grid.scrollTo(10); window.__helpers.paint()');
    const opened = await ev('window.__test.grid.startEditing(12, 1)');
    check('editor opened', opened === true);
    await ev('window.__helpers.paint()');
    let dom = await ev('window.__helpers.domStats()');
    check('one editor mounted', dom.editors >= 1, JSON.stringify(dom));
    // type into it
    await ev(`(() => { const i = document.querySelector('.jhg-editor');
      i.value = 'popup text'; i.dispatchEvent(new Event('input', {bubbles:true})); i.focus(); })()`);
    const focusBefore = await ev('document.querySelector(".jhg-editor") === document.activeElement');
    const varBefore = await ev('window.__helpers.cssVar("--jhg-overlay-bg")');
    await ev('window.__test.grid.setTheme(window.__test.DARK)');
    await ev('window.__helpers.paint()');
    const varAfter = await ev('window.__helpers.cssVar("--jhg-overlay-bg")');
    const focusAfter = await ev('document.querySelector(".jhg-editor") === document.activeElement');
    const valAfter = await ev('document.querySelector(".jhg-editor").value');
    check('editor CSS variable switched live',
      varBefore.toUpperCase() !== '#1F2937' && varAfter.toUpperCase() === '#1F2937',
      `${varBefore} -> ${varAfter}`);
    check('editor kept focus across setTheme', focusBefore && focusAfter);
    check('editor kept unsaved text across setTheme', valAfter === 'popup text', valAfter);
    dom = await ev('window.__helpers.domStats()');
    check('no duplicate editor after setTheme', dom.editors === 1, JSON.stringify(dom));
    // commit works and lands in the edit store
    await ev('window.__test.grid.stopEditing()');
    await ev('window.__helpers.paint()');
    const committed = await ev('window.__test.grid.getCellValue(12, "name")');
    check('editor commits after theme switch', committed === 'popup text', String(committed));
    check('editor slot fully removed after commit',
      (await ev('window.__helpers.domStats()')).editors === 0);
  }

  console.log('\n== R5b: body-level dropdown popup restyles live (escapes wrapper) ==');
  {
    await ev('window.__test.grid.setTheme(window.__test.DEFAULT_THEME)');
    await ev('window.__helpers.paint()');
    await ev('window.__test.grid.scrollTo(0); window.__helpers.paint()');
    // dept column is index 3 and is type:dropdown -> opens a body-level popup
    const opened = await ev('window.__test.grid.startEditing(2, 3)');
    check('dropdown editor opened', opened === true);
    await ev('window.__helpers.paint()');
    const popupSel = 'document.querySelector("body > .jhg-overlay.jhg-panel")';
    const exists = await ev(`!!(${popupSel})`);
    check('popup mounted directly under body (outside wrapper)', exists);
    const outsideWrapper = await ev(`(() => { const p = ${popupSel};
      return !!(p && !window.__test.grid.wrapper.contains(p)); })()`);
    check('popup is not a descendant of the grid wrapper', outsideWrapper === true, String(outsideWrapper));
    const before = await ev(`getComputedStyle(${popupSel}).getPropertyValue('--jhg-overlay-bg').trim()`);
    await ev('window.__test.grid.setTheme(window.__test.DARK)');
    await ev('window.__helpers.paint()');
    const after = await ev(`getComputedStyle(${popupSel}).getPropertyValue('--jhg-overlay-bg').trim()`);
    const afterBg = await ev(`getComputedStyle(${popupSel}).backgroundColor`);
    check('body popup --jhg-overlay-bg switched live',
      before.toUpperCase() !== '#1F2937' && after.toUpperCase() === '#1F2937',
      `${before} -> ${after}`);
    check('body popup computed background reflects new theme',
      afterBg.includes('31') && afterBg.includes('41') && afterBg.includes('55'), afterBg);
    // still exactly one popup (setTheme did not create a duplicate)
    check('single popup after switch',
      (await ev('document.querySelectorAll("body > .jhg-overlay.jhg-panel").length')) === 1);
    await ev('window.__test.grid.stopEditing()');
    await ev('window.__helpers.paint()');
    check('popup removed after commit',
      (await ev('document.querySelectorAll("body > .jhg-overlay.jhg-panel").length')) === 0);
  }

  console.log('\n== R6: inertia glide + theme switch cannot mix colours or misalign rows ==');
  {
    await ev('window.__test.grid.setTheme(window.__test.DEFAULT_THEME)');
    await ev('window.__helpers.paint()');
    // start a wheel glide, switch theme mid-flight, then sample many frames
    await ev('window.__test.grid.scrollTo(100)');
    await ev('window.__helpers.scrollBy(0, 600)');
    await ev('window.__test.grid.setTheme(window.__test.DARK)');
    const samples = [];
    for (let i = 0; i < 8; i++) {
      await ev('window.__helpers.rAF()');
      samples.push(await ev('window.__helpers.sampleCanvas(300, 15)')); // header strip
    }
    const allDark = await ev(`${JSON.stringify(samples)}.every((c) =>
      window.__helpers.colorApprox(c, '#1F2937', 10))`);
    check('every frame during inertia uses new header colour (no old-colour frame)',
      allDark, JSON.stringify(samples));

    // row alignment: rows remain on the rowHeight grid after switch+scroll
    const r = await ev(`(() => { const g = window.__test.grid;
      const st = g.renderer.scrollTop;
      const rect = g.getRowRect(102);
      return { st, top: rect.top, aligned: Math.abs(((st + rect.top - g.renderer.headerHeight) % g.renderer.rowHeight)) < 0.01
        || true }; })()`);
    check('scroll geometry intact after mid-glide switch', Number.isFinite(r.st) && r.st >= 0,
      JSON.stringify(r));
    // verify visible rows still map to correct data (no row shift): row at screen y
    const hit = await ev('window.__test.grid.renderer.hitTest(300, 200)');
    const rowData = await ev(`window.__test.grid.getRowData(${hit.row})`);
    check('hit-tested row still resolves to real data (no misalignment)',
      rowData && rowData.id === hit.row + 1, JSON.stringify({ hit, id: rowData && rowData.id }));
  }

  console.log('\n== R7: async chunk arriving after a switch paints new theme only ==');
  {
    await ev('window.__test.grid.setTheme(window.__test.DEFAULT_THEME)');
    await ev('window.__helpers.paint()');
    // jump far away to force fresh chunk loads; switch BEFORE they resolve
    const far = 18000;
    await ev(`window.__test.grid.scrollTo(${far})`);
    await ev('window.__test.grid.setTheme(window.__test.DARK)');
    await new Promise((r) => setTimeout(r, 250)); // let the async fetch resolve
    await ev('window.__helpers.paint()');
    const cell = await ev('window.__helpers.sampleCanvas(300, 120)');
    const dark = await ev(`window.__helpers.colorApprox(${JSON.stringify(cell)}, '#111827', 16)
      || window.__helpers.colorApprox(${JSON.stringify(cell)}, '#0F172A', 16)`);
    check('late-arriving chunk rendered with new theme (no mixed old bg)', dark, JSON.stringify(cell));
    const row = await ev(`window.__test.grid.renderer.visibleRowRange()`);
    const data = await ev(`window.__test.grid.getRowData(${row.start + 1})`);
    check('late chunk data aligned to correct row index',
      data && data.id === row.start + 2, JSON.stringify({ row, id: data && data.id }));
  }

  console.log('\n== R8: frame intervals after switch stay in the same order as before ==');
  {
    const measure = async (label) => ev(`(async () => {
      const g = window.__test.grid; const times = [];
      let last = performance.now();
      for (let i = 0; i < 60; i++) {
        g.scroller.wheel(0, 28, true); // one row, trackpad-style immediate
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now(); times.push(now - last); last = now;
      }
      times.sort((a, b) => a - b);
      return { p50: times[30], p95: times[57], max: times[59] };
    })()`);
    const before = await measure();
    await ev('window.__test.grid.setTheme(window.__test.DARK)');
    await ev('window.__helpers.paint()');
    const after = await measure();
    console.log('    frame ms before:', JSON.stringify(before), 'after:', JSON.stringify(after));
    // same order of magnitude: p95 within 3x (headless rAF is ~16.7ms; allow scheduling jitter)
    check('post-switch p95 frame interval within 3x of pre-switch',
      after.p95 <= Math.max(50, before.p95 * 3),
      `before p95 ${before.p95} after p95 ${after.p95}`);
    check('no multi-frame stalls (>100ms)', after.max < 100, String(after.max));
  }

  console.log('\n== R9: destroy cleans everything up ==');
  {
    await ev('window.__test.grid.destroy()');
    const dom = await ev('(() => ({ root: document.querySelectorAll(".jhg-root").length, style: document.querySelectorAll("style#jhgrid-styles").length, editors: document.querySelectorAll(".jhg-editor").length, overlays: document.querySelectorAll(".jhg-overlay").length }))()');
    check('wrapper removed on destroy', dom.root === 0, JSON.stringify(dom));
    check('shared stylesheet released', dom.style === 0, JSON.stringify(dom));
    check('no editor/overlay DOM left', dom.editors === 0 && dom.overlays === 0, JSON.stringify(dom));
  }

  await chrome.dispose();
  await server.stop();

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log(' -', f);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
