// Verifies the IIFE/min bundle exposes the global and supports setTheme.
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
  await session.navigate(server.url + 'test/generated/iife-check.html');
  await session.evaluate('new Promise((r) => setTimeout(r, 600))');
  const r = await session.evaluate('window.__iifeResult');
  check('global JHGrid.JHGrid constructor present', r.hasGlobal === true, JSON.stringify(r));
  check('IIFE grid mounted a canvas', r.canvas === true, JSON.stringify(r));
  check('all documented globals exported', r.allExported === true, JSON.stringify(r));
  check('setTheme works through the IIFE global', r.switched === true,
    `${r.before} -> ${r.after}`);
  check('no runtime error', !r.error, r.error || '');
} finally {
  await chrome.dispose();
  await server.stop();
}
process.exit(failures ? 1 : 0);
