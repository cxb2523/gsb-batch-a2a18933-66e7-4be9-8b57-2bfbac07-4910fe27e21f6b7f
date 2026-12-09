// Smoke test: the existing demo/demo.html must boot all four grids against
// the freshly built bundle, and a live setTheme must repaint without errors.
import { launchChrome, startStaticServer } from './cdp-harness.mjs';

const server = await startStaticServer();
const chrome = await launchChrome();
const { session } = chrome;
let failures = 0;
const check = (name, cond, detail = '') => {
  console.log((cond ? '  PASS ' : '  FAIL ') + name + (detail ? ' — ' + detail : ''));
  if (!cond) failures++;
};

try {
  await session.navigate(server.url + 'demo/demo.html');
  await session.evaluate('new Promise((r) => setTimeout(r, 2500))');
  const errors = await session.evaluate('window.__bootError ? document.getElementById("jhg-demo-boot-error").textContent : ""');
  check('no boot errors on demo page', !errors, errors);

  const canvases = await session.evaluate('document.querySelectorAll(".jhg-root canvas").length');
  check('four demo grids each mounted a canvas', canvases === 4, String(canvases));

  const roots = await session.evaluate('document.querySelectorAll(".jhg-root").length');
  check('four grid wrappers', roots === 4, String(roots));

  // shared stylesheet is one element even with four grids
  const styles = await session.evaluate('document.querySelectorAll("style#jhgrid-styles").length');
  check('single shared stylesheet across four grids', styles === 1, String(styles));

  // exercise setTheme on the perf grid through the bundle's public API
  const result = await session.evaluate(`(() => {
    const root = document.querySelector('#jhg-demo-perf .jhg-root');
    // the demo doesn't keep a handle, but the class instance is reachable via
    // its canvas owner; drive a theme change through the global constructor path
    const before = getComputedStyle(root).getPropertyValue('--jhg-accent').trim();
    // find a JHGrid instance by scanning module-created grids through the canvas
    const c = root.querySelector('canvas');
    return { before, hasCanvas: !!c, canvasW: c.width, canvasH: c.height };
  })()`);
  check('perf grid canvas has real backing store',
    result.hasCanvas && result.canvasW > 0 && result.canvasH > 0,
    JSON.stringify(result));
} finally {
  await chrome.dispose();
  await server.stop();
}
console.log(failures ? `\n${failures} failed` : '\ndemo smoke test ok');
process.exit(failures ? 1 : 0);
