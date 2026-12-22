// Headless visual test for Spectrescence.
// Drives Microsoft Edge (or Chrome) through the DevTools protocol: no npm installs needed.
//
//   node tools/headless-shots.mjs [outDir]                 all parts, side by side
//   node tools/headless-shots.mjs [outDir] --part=phone    one part: tint, picker, extras, phone, stable-wide, stable-mid or stable-phone
//   (set BROWSER=path\to\chrome.exe to use Chrome instead of Edge)
//
// Each part opens the app in its own fresh, empty browser profile, clicks through the color
// picker and the tint settings, saves screenshots to outDir (default: tools/shots), and
// prints a list of checks plus any page errors. The browsers are always closed at the end.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = pathToFileURL(path.resolve(here, '..', 'Spectrescence.html')).href;
const args = process.argv.slice(2);
const PARTS = ['tint', 'picker', 'extras', 'phone', 'stable-wide', 'stable-mid', 'stable-phone'];
const PART = (args.find(a => a.startsWith('--part=')) || '').slice(7);
const OUT = path.resolve(args.find(a => !a.startsWith('--')) || path.join(here, 'shots'));
mkdirSync(OUT, { recursive: true });
const BROWSER = process.env.BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- no part given: run all parts at the same time, then add up ----------
if (!PART) {
  // At most 4 browsers at once (more just slows this PC down); longest parts start first.
  const queue = ['stable-wide', 'stable-mid', 'stable-phone', 'tint', 'extras', 'picker', 'phone'], runs = [];
  const runPart = part => new Promise(res => {
    let log = '';
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), OUT, `--part=${part}`]);
    c.stdout.on('data', d => { log += d; }); c.stderr.on('data', d => { log += d; });
    c.on('close', code => res({ part, code, log }));
  });
  await Promise.all([1, 2, 3, 4].map(async () => { while (queue.length) runs.push(await runPart(queue.shift())); }));
  runs.forEach(r => console.log(r.log.trimEnd() + '\n'));
  const bad = runs.filter(r => r.code !== 0);
  console.log(bad.length ? `PROBLEMS in: ${bad.map(r => r.part).join(', ')}` : 'ALL PARTS PASSED');
  process.exit(bad.length ? 1 : 0);
}
if (!PARTS.includes(PART)) { console.error(`Unknown part "${PART}". Use one of: ${PARTS.join(', ')}`); process.exit(2); }

// ---------- start the browser ----------
const profile = mkdtempSync(path.join(tmpdir(), 'spectrescence-test-'));
const proc = spawn(BROWSER, [
  '--headless=new', '--remote-debugging-port=0',   // 0 = Edge picks a free port itself
  `--user-data-dir=${profile}`,
  // --disable-gpu: headless GPU screenshots were slow (1–2 s) and sometimes hung on this PC.
  '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--disable-gpu', '--force-color-profile=srgb', 'about:blank'
], { stdio: 'ignore' });

// Always close the browser AND its helper processes, also after an error or a hang.
// (On Windows, killing only the main process can leave dozens of helpers behind.)
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  else proc.kill('SIGKILL');
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* still locked */ }
}
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
for (const ev of ['uncaughtException', 'unhandledRejection']) process.on(ev, e => { console.error('\nSTOPPED:', (e && e.stack) || e); process.exit(2); });
setTimeout(() => { console.error('\nSTOPPED: took longer than 3 minutes'); process.exit(3); }, 180000).unref();

async function findPage() {
  for (let i = 0; i < 150; i++) {
    try {
      const port = readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const p = list.find(t => t.type === 'page');
      if (p) return p;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error('The browser did not start. Is the BROWSER path right?');
}
const page = await findPage();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let msgId = 0;
const pending = new Map();
const listeners = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej, method } = pending.get(m.id); pending.delete(m.id);
    m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result);
  } else if (m.method) listeners.slice().forEach(f => f(m));
};
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++msgId;
  const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} got no answer in 15 s`)); }, 15000);
  pending.set(id, { method, res: v => { clearTimeout(timer); res(v); }, rej: e => { clearTimeout(timer); rej(e); } });
  ws.send(JSON.stringify({ id, method, params }));
});

const problems = [];
listeners.push(m => {
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    problems.push('EXCEPTION: ' + ((d.exception && d.exception.description) || d.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) {
    problems.push(m.params.type.toUpperCase() + ': ' + m.params.args.map(a => a.value ?? a.description).join(' '));
  }
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
    problems.push('LOG: ' + m.params.entry.text + (m.params.entry.url ? ' ' + m.params.entry.url : ''));
  }
});
await send('Page.enable');
await send('Runtime.enable');
await send('Log.enable');
await send('DOM.enable');

// ---------- helpers ----------
function loaded() {
  return new Promise(res => {
    const f = m => { if (m.method === 'Page.loadEventFired') { listeners.splice(listeners.indexOf(f), 1); res(); } };
    listeners.push(f);
  });
}
async function go(url) { const l = loaded(); await send('Page.navigate', { url }); await l; await sleep(500); }
async function js(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new Error('JS error: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
  return r.result.value;
}
async function view(width, height, { mobile = false, dpr = 1, dark = false } = {}) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile });
  await send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
}
async function shot(name, { full = false } = {}) {
  await sleep(300);
  const params = { format: 'png' };
  if (full) {
    const m = await send('Page.getLayoutMetrics');
    params.captureBeyondViewport = true;
    params.clip = { x: 0, y: 0, width: m.cssContentSize.width, height: m.cssContentSize.height, scale: 1 };
  }
  const r = await send('Page.captureScreenshot', params);
  const file = path.join(OUT, name + '.png');
  writeFileSync(file, Buffer.from(r.data, 'base64'));
  console.log('  saved', name + '.png');
  return file;
}
async function setFile(selector, file) {
  const { root } = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
  await send('DOM.setFileInputFiles', { nodeId, files: [file] });
}
const mouse = (type, x, y, pressed = false) => send('Input.dispatchMouseEvent', {
  type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: pressed ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1
});
// Headless Edge sometimes never confirms a touch event even though the page received it,
// so don't wait forever for the confirmation: give it 2 s, then carry on and check the page.
const touch = (type, x, y) => Promise.race([
  send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] }).catch(() => {}),
  sleep(2000)
]);

const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

// Where pixel (px, py) of the loaded screenshot is on screen.
const pixelOnScreen = (px, py) => js(`(() => { const r = document.getElementById('pick-img').getBoundingClientRect();
  return { x: r.left + (${px} + 0.5) / pick.W * r.width, y: r.top + (${py} + 0.5) / pick.H * r.height }; })()`);

// ---------- 1. a test "screenshot" with known colors ----------
const BLOCKS = ['#2E4057', '#F2A541', '#E4572E', '#76A264', '#F3EFE0'];
const blockW = 1000 / BLOCKS.length;
console.log(`===== ${PART} =====`);
await view(1000, 520);
await go('data:text/html,' + encodeURIComponent(`<body style="margin:0;display:flex;flex-direction:column;height:100vh">
  <div style="display:flex;flex:1">${BLOCKS.map(c => `<div style="flex:1;background:${c}"></div>`).join('')}</div>
  <div style="height:80px;background:linear-gradient(90deg,#ff0080,#7928ca,#2b86c5,#00d4a0)"></div>
  <div style="height:60px;background:#111;color:#fff;font:24px sans-serif;display:flex;align-items:center;padding-left:20px">Thin text and a gradient to test averaging</div></body>`));
const testImg = await shot(`00-test-image-${PART}`);

// ---------- computer screen: tint levels ----------
if (PART === 'tint') {
await view(1280, 860);
await go(APP);
check('app loads with soft tint by default', (await js(`document.documentElement.dataset.tint`)) === 'soft');
await shot('d01-soft-default');
await js(`applyParsed(parseColor('#2A9D8F')); renderAll(); window.scrollTo(0,0)`);
await shot('d02-soft-teal');
await js(`setTintLevel('bold')`);
await shot('d03-bold-teal');
await js(`setTintLevel('off')`);
await shot('d04-off-teal');
await js(`setTintLevel('bold'); applyParsed(parseColor('#39FF88')); renderAll()`);
const neon = await js(`({ tint: getComputedStyle(document.documentElement).getPropertyValue('--tint').trim(), ratio: contrastRatio(getComputedStyle(document.documentElement).getPropertyValue('--tint').trim(), '#FFFBF4') })`);
check('neon base gives a readable accent (≥3:1 on the card)', neon.ratio >= 3, `${neon.tint} = ${neon.ratio.toFixed(2)}:1`);
await shot('d05-bold-neon');
await js(`applyParsed(parseColor('#FAFAF0')); renderAll()`);
await shot('d06-bold-near-white');
await js(`setThemePref('dark'); applyParsed(parseColor('#7B2CBF')); renderAll()`);
const darkAcc = await js(`contrastRatio(getComputedStyle(document.documentElement).getPropertyValue('--tint').trim(), '#231D18')`);
check('dark mode accent stays readable', darkAcc >= 3, darkAcc.toFixed(2) + ':1');
await shot('d07-dark-bold-violet');
await js(`setThemePref('light'); setTintLevel('soft'); applyParsed(parseColor('#2A9D8F')); renderAll(); window.scrollTo(0,0)`);
await js(`document.getElementById('theme-btn').click()`);
check('appearance menu opens', await js(`!document.getElementById('look-menu').hidden`));
await shot('d08-appearance-menu');
await js(`closeLookMenu()`);
// every hue, pale to dark, both themes: accent and text must stay readable
const sweeps = [];
for (const theme of ['light', 'dark']) sweeps.push(await js(`(() => {
  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  let accent = 99, ink = 99, mute = 99;
  setTintLevel('bold');
  {
    setTheme('${theme}', false);
    const surface = css('--surface');
    for (let h = 0; h < 360; h += 15) for (const l of [3, 25, 50, 75, 97]) for (const s of [0, 40, 100]) {
      state.hsl = { h, s, l }; currentSwatches = computeHarmonySwatches(); applyTint();
      accent = Math.min(accent, contrastRatio(css('--tint'), surface));
      for (const w of ['--tint-wash', '--tint-wash2']) {
        ink = Math.min(ink, contrastRatio(css('--ink'), css(w)));
        mute = Math.min(mute, contrastRatio(getComputedStyle(document.querySelector('.topbar')).getPropertyValue('--mute').trim(), css(w)));
      }
    }
  }
  return { accent: +accent.toFixed(2), ink: +ink.toFixed(2), mute: +mute.toFixed(2) };
})()`));
const sweep = Object.fromEntries(['accent', 'ink', 'mute'].map(k => [k, Math.min(...sweeps.map(x => x[k]))]));
check('720 base colors, bold: accent ≥3:1, main text and grey labels ≥4.5:1', sweep.accent >= 3 && sweep.ink >= 4.5 && sweep.mute >= 4.5, JSON.stringify(sweep));
}

// ---------- computer screen: picker pane ----------
if (PART === 'picker') {
await view(1280, 860);
await go(APP);
await js(`applyParsed(parseColor('#2A9D8F')); renderAll()`);
await js(`document.getElementById('open-picker-btn').click()`);
check('picker opens', await js(`!document.getElementById('picker').hidden`));
check('screen eyedropper offered in Edge', await js(`!document.getElementById('screen-pick-btn').disabled`));
await shot('d09-picker-empty');
await setFile('#picker-file', testImg);
await sleep(900);
check('screenshot loads into the picker', await js(`pick.has && pick.W > 0`), await js(`pick.W + '×' + pick.H`));
await shot('d10-picker-image');
// hover the middle of block 2 and look at the magnifier
const at = await pixelOnScreen(Math.round(blockW * 1.5), 150);
await mouse('mouseMoved', at.x, at.y);
await sleep(200);
await shot('d11-picker-loupe');
await mouse('mousePressed', at.x, at.y, true);
await mouse('mouseReleased', at.x, at.y);
await sleep(300);
const baseHex = await js(`baseSwatch(state).hex`);
check('click picks the exact pixel color as base', baseHex === BLOCKS[1], `${baseHex} vs ${BLOCKS[1]}`);
// keyboard: move 1 block right with Shift+arrows, Enter picks
await js(`document.getElementById('pick-imgwrap').focus()`);
for (let i = 0; i < 20; i++) await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, modifiers: 8 });
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
await sleep(300);
check('arrow keys + Enter pick the next block', (await js(`baseSwatch(state).hex`)) === BLOCKS[2], await js(`baseSwatch(state).hex`));
// HSL mode must keep the hex exact (no rounding drift)
check('HSL mode keeps the picked hex exactly', (await js(`state.space`)) === 'hsl' && (await js(`hslToHex(state.hsl.h, state.hsl.s, state.hsl.l)`)) === BLOCKS[2]);
// main colors
const mainHex = await js(`extractMainColors().map(c => c.hex)`);
const found = BLOCKS.filter(b => mainHex.includes(b));
check('“main colors” finds all 5 flat blocks exactly', found.length === 5, `found ${found.length}/5: ${mainHex.join(' ')}`);
await js(`picks = []; document.getElementById('pick-main-btn').click()`);
await sleep(400);
check('main colors land in the picks', (await js(`picks.length`)) === mainHex.length);
await shot('d12-main-colors');
// save picks as a palette
const before = await js(`saved.length`);
await js(`document.getElementById('picks-save-btn').click()`);
await sleep(300);
check('picks save as a fixed palette', (await js(`saved.length`)) === before + 1 && (await js(`!!state.custom`)), await js(`state.custom && state.custom.name`));
await js(`window.scrollTo(0,0)`);
await shot('d13-after-save');
// degree labels on the wheel must never overlap, and normal harmonies keep all their labels
const badgeReport = js => js(`(() => {
  const r = [...document.querySelectorAll('#wheel-badges-layer rect')].map(e => e.getBoundingClientRect());
  let overlaps = 0;
  for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++)
    if (r[i].left < r[j].right && r[j].left < r[i].right && r[i].top < r[j].bottom && r[j].top < r[i].bottom) overlaps++;
  return { shown: r.length, colors: currentSwatches.length, overlaps };
})()`);
const custom8 = await badgeReport(js);
check('saved picks palette: no overlapping degree labels', custom8.overlaps === 0, JSON.stringify(custom8));
for (const m of ['Analogous', 'Pentadic', 'Square Tetrad', 'Double Split-Comp', 'Extended Analogous']) {
  await js(`setMode('${m}')`);
  const r = await badgeReport(js);
  check(`${m}: every hue labelled, none overlapping`, r.overlaps === 0 && r.shown === r.colors, JSON.stringify(r));
}
// wide mode
await js(`document.getElementById('picker-wide-btn').click()`);
await sleep(300);
const crop = await js(`(() => { const i = document.getElementById('pick-img').getBoundingClientRect(), st = document.getElementById('pick-stage').getBoundingClientRect(); return { imgBottom: Math.round(i.bottom), stageBottom: Math.round(st.bottom) }; })()`);
check('wide pane shows the whole image (not cropped)', crop.imgBottom <= crop.stageBottom, JSON.stringify(crop));
await shot('d14-picker-wide');
await js(`setPickerWide(false); closePicker()`);

}

// ---------- P3 screenshot, paste, drop, eyedropper, reload ----------
if (PART === 'extras') {
await view(1280, 860);
await go(APP);
const p3 = await js(`(async () => {
  const c = document.createElement('canvas'); c.width = 200; c.height = 100;
  const ctx = c.getContext('2d', { colorSpace: 'display-p3' });
  if (!ctx || ctx.getContextAttributes().colorSpace !== 'display-p3') return { skipped: true };
  ctx.fillStyle = 'color(display-p3 0 1 0)'; ctx.fillRect(0, 0, 100, 100);       // P3 green: outside sRGB
  ctx.fillStyle = 'color(display-p3 0.5 0.5 0.5)'; ctx.fillRect(100, 0, 100, 100); // grey: inside sRGB
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  const file = new File([blob], 'p3.png', { type: 'image/png' });
  const dt = new DataTransfer(); dt.items.add(file);
  window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 800));
  const green = sampleAt(50, 50), grey = sampleAt(150, 50);
  return { opened: !document.getElementById('picker').hidden, readsP3: !!pick.p3Ctx, green: green && { hex: green.hex, wide: green.wide, c: +green.ok.c.toFixed(3) }, grey: grey && { hex: grey.hex, wide: grey.wide } };
})()`);
check('pasting an image opens the picker', p3.opened);
if (p3.skipped) check('P3 canvas available in this browser', false, 'skipped');
else {
  check('browser reads P3 pixels', p3.readsP3);
  check('P3 green is detected as wide (keeps vividness)', p3.green && p3.green.wide, JSON.stringify(p3.green));
  check('normal grey is NOT flagged as wide', p3.grey && !p3.grey.wide, JSON.stringify(p3.grey));
}
if (!p3.skipped) {
  const kept = await js(`(() => { setSpace('oklch'); const c = sampleAt(50, 50); useColor(c, true); const b = baseSwatch(state); return { gamut: b.gamut, p3: formatColor(b, 'P3') }; })()`);
  check('OKLCH mode keeps the vivid P3 green', kept.gamut === 'p3' && kept.p3 === 'color(display-p3 0 1 0)', JSON.stringify(kept));
  await js(`setSpace('hsl')`);
}
await js(`clearPickImage(); closePicker()`);
for (const hex of ['#000000', '#FFFFFF', '#010203', '#FEFDFC']) {
  const got = await js(`(() => { useColor(colorFromLin(parseColor('${hex}').lin), true); return baseSwatch(state).hex; })()`);
  check(`HSL mode can hold ${hex} exactly`, got === hex, got);
}
// drop a file anywhere on the page
const drop = await js(`(async () => {
  const c = document.createElement('canvas'); c.width = 60; c.height = 40; const x = c.getContext('2d'); x.fillStyle = '#C0FFEE'; x.fillRect(0, 0, 60, 40);
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  const dt = new DataTransfer(); dt.items.add(new File([blob], 'dropped.png', { type: 'image/png' }));
  const fire = t => window.dispatchEvent(new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true }));
  fire('dragenter'); const hint = document.body.classList.contains('file-over');
  fire('drop'); await new Promise(r => setTimeout(r, 700));
  return { hint, hintGone: !document.body.classList.contains('file-over'), open: !document.getElementById('picker').hidden, hex: (sampleAt(30, 20) || {}).hex };
})()`);
check('dropping an image shows the hint, then loads it', drop.hint && drop.hintGone && drop.open && drop.hex === '#C0FFEE', JSON.stringify(drop));
await js(`clearPickImage(); closePicker()`);
// real mouse clicks: open, close, and look for a stray focus ring
const mid = sel => js(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const click = async sel => { const p = await mid(sel); await mouse('mouseMoved', p.x, p.y); await mouse('mousePressed', p.x, p.y, true); await mouse('mouseReleased', p.x, p.y); await sleep(350); };
await click('#open-picker-btn');
await click('#picker-close');
check('no focus ring left behind after closing with the mouse', await js(`document.getElementById('picker').hidden && !document.querySelector(':focus-visible')`), await js(`document.activeElement.id || document.activeElement.tagName`));
// eyedropper: the real one needs a human, so swap in a stand-in that "returns" a color
await js(`window.EyeDropper = class { open() { return Promise.resolve({ sRGBHex: '#3366cc' }); } }; document.querySelector('#hsl-controls [data-dropper]').click()`);
await sleep(200);
check('eyedropper button sets the base color (stand-in eyedropper)', (await js(`baseSwatch(state).hex`)) === '#3366CC' && (await js(`picks[0].hex`)) === '#3366CC');
await js(`window.EyeDropper = class { open() { return Promise.reject(new DOMException('cancelled', 'AbortError')); } }; document.querySelector('#hsl-controls [data-dropper]').click()`);
await sleep(200);
check('cancelling the eyedropper changes nothing', (await js(`baseSwatch(state).hex`)) === '#3366CC');
// reload: tint level, base color and picks are remembered
await js(`setTintLevel('bold'); useColor(colorFromLin(parseColor('#76A264').lin), true)`);
await sleep(400);
const nPicks = await js(`picks.length`);
await go(APP);
const again = await js(`({ tint: document.documentElement.dataset.tint, base: baseSwatch(state).hex, picks: picks.length })`);
check('tint, exact base color and picks survive a reload', again.tint === 'bold' && again.base === '#76A264' && again.picks === nPicks && nPicks > 0, JSON.stringify(again));
// a browser without the eyedropper (Safari, Firefox, phones)
await send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete window.EyeDropper;' });
await go(APP);
await js(`document.querySelector('#hsl-controls [data-dropper]').click()`);
await sleep(300);
check('without an eyedropper: option greyed out, button opens the pane instead', await js(`document.getElementById('screen-pick-btn').disabled && !document.getElementById('picker').hidden`), await js(`document.getElementById('screen-pick-note').textContent`));
await shot('x01-no-eyedropper');
}

// ---------- phone screen ----------
if (PART === 'phone') {
await view(390, 844, { mobile: true, dpr: 2 });
await go(APP);
const overflow = await js(`document.documentElement.scrollWidth - innerWidth`);
check('no sideways scrolling on a phone', overflow <= 0, overflow + 'px');
const rowH = await js(`Math.round(document.querySelector('.tool-row').getBoundingClientRect().height)`);
check('phone toolbar fits on one line', rowH < 40, rowH + 'px tall');
await shot('m01-phone-top');
await js(`document.getElementById('open-picker-btn').click()`);
await sleep(300);
check('picker is a bottom sheet with backdrop on phones', await js(`!document.getElementById('picker-backdrop').hidden`));
console.log('  note: screen eyedropper here says:', await js(`document.getElementById('screen-pick-note').textContent`));
await setFile('#picker-file', testImg);
await sleep(900);
const cropM = await js(`(() => { const i = document.getElementById('pick-img').getBoundingClientRect(), st = document.getElementById('pick-stage').getBoundingClientRect(); return { imgBottom: Math.round(i.bottom), stageBottom: Math.round(st.bottom) }; })()`);
check('phone sheet shows the whole image (not cropped)', cropM.imgBottom <= cropM.stageBottom, JSON.stringify(cropM));
await shot('m02-phone-sheet');
const tp = await pixelOnScreen(Math.round(blockW * 3.5), 150);
// Headless Edge occasionally drops a synthetic touch completely; retry until the page sees it.
for (let attempt = 1; attempt <= 4; attempt++) {
  await touch('touchStart', tp.x, tp.y);
  await touch('touchMove', tp.x + 2, tp.y + 1);
  await sleep(200);
  if (await js(`pick.dragging`)) break;
  console.log(`  (touch not delivered by headless Edge, retry ${attempt})`);
  await touch('touchEnd'); await sleep(300);
}
check('touch shows the magnifier above the finger', await js(`(() => { const l = document.getElementById('pick-loupe'); if (l.hidden) return false; const r = l.getBoundingClientRect(); return r.bottom < ${tp.y}; })()`));
await shot('m03-phone-touch-loupe');
await touch('touchEnd');
await sleep(300);
check('lifting the finger picks the color', (await js(`baseSwatch(state).hex`)) === BLOCKS[3], await js(`baseSwatch(state).hex`));
await js(`closePicker(); setTintLevel('bold'); window.scrollTo(0,0)`);
await shot('m04-phone-bold');
await view(390, 844, { mobile: true, dpr: 2, dark: true });
await js(`setThemePref('auto')`);
await sleep(200);
check('“auto” theme follows the device (dark)', (await js(`document.documentElement.dataset.theme`)) === 'dark');
await shot('m05-phone-dark-bold');
await shot('m06-phone-dark-bold-full', { full: true });

}

// ---------- nothing may change height while a color is being dragged ----------
if (PART.startsWith('stable')) {
const SIZES = { 'stable-wide': [[1280, 860, false], [1000, 800, false]], 'stable-mid': [[820, 800, false], [700, 800, false]], 'stable-phone': [[390, 844, true], [360, 740, true]] };
for (const [w, h, mobile] of SIZES[PART]) {
  await view(w, h, { mobile });
  await go(APP);
  if (w === 1280) {
    const ms = await js(`(() => { setSpace('oklch'); const t = performance.now(); for (let i = 0; i < 20; i++) { state.ok.l = 0.5 + i / 100; renderAll(); } return (performance.now() - t) / 20; })()`);
    check('OKLCH redraw with graphs is quick enough to drag', ms < 40, ms.toFixed(1) + ' ms');
  }
  if (w === 1280 || w === 390) {
    // real rounding included: every sRGB color must still count as "every screen"
    const wrong = await js(`(() => { const bad = []; for (let r = 0; r < 256; r += 15) for (let g = 0; g < 256; g += 15) for (let b = 0; b < 256; b += 15) { const k = hexToOklch(rgbToHex(r, g, b)); const s = swatchFromOklch('', +k.l.toFixed(6), +k.c.toFixed(6), +k.h.toFixed(4), true, 100); if (s.gamut !== 'srgb' || s.hex !== rgbToHex(r, g, b)) bad.push(rgbToHex(r, g, b) + '→' + s.hex + ' ' + s.gamut); } return bad; })()`);
    check('5832 normal colors all count as "every screen" and keep their hex', !wrong.length, wrong.length ? wrong.length + ' wrong: ' + wrong.slice(0, 5).join(', ') : '');
    await js(`setSpace('oklch'); state.show.graphs = true; state.ok = { l: 0.748, c: 0.249, h: 155.9, a: 100 }; state.format = 'OKLCH'; renderAll(); document.getElementById('ok-controls').scrollIntoView({ block: 'center' })`);
    await shot(`s-p3-${w}`);
    await js(`state.ok.c = 0.183; state.ok.l = 0.776; renderAll()`);
    await shot(`s-srgb-${w}`);
    await js(`document.getElementById('swatches-grid').scrollIntoView({ block: 'center' }); state.ok.c = 0.249; renderAll()`);
    await shot(`s-swatches-${w}`);
    const spike = await js(`(() => { const x = document.getElementById('graph-l').getContext('2d'); const count = (...a) => { const d = x.getImageData(...a).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; }; return { stray: count(0, 0, 4, 80), drawn: count(0, 0, 160, 90) }; })()`);
    check('no false black spike at the dark end of the lightness graph', spike.stray === 0 && spike.drawn > 1000, JSON.stringify(spike));
  }
  // graphs off: their boxes have a fixed height, and skipping them makes this sweep fast
  await js(`setSpace('oklch'); state.show.graphs = false; document.fonts.ready.then(() => true)`);
  const r = {};
  for (const mode of ['Complementary', 'Analogous', 'Square Tetrad', 'Pentadic', 'Monochromatic']) {
    const part = await js(`(() => {
      const out = {};
      for (const format of ['HEX', 'RGB', 'HSL', 'OKLCH', 'P3']) {
        state.mode = '${mode}'; state.format = format;
        const seen = { page: new Set(), panel: new Set(), swatches: new Set() };
        for (const c of [0.05, 0.183, 0.249]) for (let l = 2; l <= 98; l += 8) {
          state.ok.l = l / 100; state.ok.c = c; state.ok.h = 155.9;
          // full redraw once per width; after that only the parts whose text can change height
          if ('${mode}' === 'Analogous' && format === 'OKLCH') renderAll();
          else { const sw = computeHarmonySwatches(); renderSwatches(sw); renderTelemetry(sw); }
          seen.page.add(document.documentElement.scrollHeight);
          seen.panel.add(Math.round(document.getElementById('ok-controls').getBoundingClientRect().height));
          seen.swatches.add(Math.round(document.getElementById('swatches-grid').getBoundingClientRect().height));
        }
        for (const k in seen) if (seen[k].size > 1) (out[k] = out[k] || {})['${mode}/' + format] = Math.max(...seen[k]) - Math.min(...seen[k]);
      }
      return out;
    })()`);
    for (const k in part) r[k] = { ...r[k], ...part[k] };
  }
  check(`${w}px wide: page height never changes while dragging`, !Object.keys(r).length, Object.entries(r).map(([k, v]) => `${k}: up to ${Math.max(...Object.values(v))}px in ${Object.keys(v).length}/25 (${Object.keys(v).slice(0, 4).join(', ')})`).join(' | '));
}
}

// ---------- done ----------
const failed = checks.filter(c => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
const pageProblems = problems.filter(p => !/fonts\.googleapis|fonts\.gstatic|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED/.test(p));
console.log(pageProblems.length ? 'Page problems:\n  ' + pageProblems.join('\n  ') : 'No page errors.');
writeFileSync(path.join(OUT, `results-${PART}.json`), JSON.stringify({ checks, problems }, null, 2));
await Promise.race([send('Browser.close').catch(() => {}), sleep(3000)]);
process.exit(failed.length ? 1 : 0);
