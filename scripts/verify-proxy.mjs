import { openEditor, ensureSource } from './browser-helpers.mjs';
// Start Vite, then run with PLAYWRIGHT_MODULE and TEST_URL. REPORT_ONLY=1 prints the measurements without asserting.
// A source above 1080p gets a 720p preview copy after import; the preview decodes that, and shows the same frames.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const dir = mkdtempSync(join(tmpdir(), 'editor-proxy-'));
const file = join(dir, 'uhd.mp4'), small = join(dir, 'hd.mp4');
const SECONDS = 12;
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=30,hue=h=40*t', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-t', String(SECONDS), '-c:v', 'libx264', '-preset', 'veryfast', '-g', '120', '-b:v', '30M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', file]);
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', small]);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => { window.showOpenFilePicker = undefined; });
  await page.goto(process.env.TEST_URL ?? 'http://127.0.0.1:5213');
  await openEditor(page);
  const began = Date.now();
  await page.locator('input[aria-label="Import media files"]').setInputFiles([file, small]);
  await page.locator('.media-item').filter({ hasText: 'uhd.mp4' }).waitFor();
  await page.evaluate(async () => {
    const { loadProject, saveProject } = await import('/src/editor/storage.ts');
    const { placeMedia, settle } = await import('/src/editor/model.ts');
    let p;
    for (let i = 0; i < 600; i++) {
      p = await loadProject();
      if (p && Object.values(p.media).length === 2 && Object.values(p.media).every((m) => !m.importing)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const m = Object.values(p.media).find((m) => m.name === 'uhd.mp4');
    const main = p.tracks.find((t) => t.kind === 'video' && t.magnetic) ?? p.tracks.find((t) => t.kind === 'video');
    for (const t of p.tracks) t.clips = [];
    await saveProject(settle(placeMedia(p, m.id, main.id, 0, 'uhd')));
  });
  const imported = Date.now();
  // The copy is made in the background; the media item says how far it is.
  const sawProgress = await page.locator('.media-item').filter({ hasText: 'uhd.mp4' }).getByText(/^Preview copy \d+/).waitFor({ timeout: 60000 }).then(() => true, () => false);
  const stored = () => page.evaluate(async () => {
    const url = performance.getEntriesByType('resource').map((r) => r.name).filter((u) => new URL(u).pathname === '/src/media/proxy.ts').at(-1);
    return (await import(url)).proxyStorageBytes();
  });
  for (let i = 0; await stored() === 0; i++) {
    if (i > 600) throw new Error('no preview copy after five minutes');
    await page.waitForTimeout(500);
  }
  const made = { seconds: (Date.now() - imported) / 1000, megabytes: await stored() / 1e6 };
  made.megabytesPerMinute = +(made.megabytes * 60 / SECONDS).toFixed(1);
  made.megabytes = +made.megabytes.toFixed(1);
  made.speed = +(SECONDS / made.seconds).toFixed(2);

  await page.reload();
  await openEditor(page);
  await ensureSource(page, 'uhd.mp4', file);
  await page.evaluate(async () => {
    const engineUrl = performance.getEntriesByType('resource').map((r) => r.name).filter((url) => new URL(url).pathname === '/src/playback/engine.ts').at(-1);
    const { PlaybackEngine } = await import(engineUrl);
    const update = PlaybackEngine.prototype.update;
    PlaybackEngine.prototype.update = function (request) { window.engine = this; window.lastTime = request.time; return update.call(this, request); };
  });
  const pps = 30;
  // Clicks the ruler at `seconds` and waits for that exact frame; returns how long it took and a small copy of the picture.
  const seek = async (seconds) => {
    const start = await page.evaluate(() => performance.now());
    await page.locator('.ruler').click({ position: { x: seconds * pps, y: 8 } });
    return page.evaluate(async ({ seconds, start }) => {
      const frames = () => window.engine?.entries.get('uhd')?.frames;
      while (!(frames()?.exact?.(seconds) && Math.abs(window.lastTime - seconds) < 0.02)) {
        if (performance.now() - start > 20000) throw new Error(`no frame at ${seconds}`);
        await new Promise((r) => setTimeout(r, 4));
      }
      const ms = performance.now() - start;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const small = new OffscreenCanvas(160, 90), ctx = small.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(document.querySelector('canvas[aria-label="Timeline preview"]'), 0, 0, 160, 90);
      const shown = Math.max(...frames().frames.map((f) => f.timestamp).filter((t) => t <= seconds + 0.001));
      return { ms, pixels: [...ctx.getImageData(0, 0, 160, 90).data], shown, proxy: window.engine.entries.get('uhd').proxy, width: frames().frames[0]?.canvas.width };
    }, { seconds, start });
  };
  const times = [3.5, 9.1, 1.3, 7.7, 5.9, 10.3, 2.9, 6.5];
  const run = async () => { const out = []; for (const t of times) out.push(await seek(t)); return out; };
  await seek(0.5);
  const withProxy = await run();
  // Drag across the clip and see how far the picture trails.
  const lagOf = async () => {
    await page.evaluate(async () => {
      const url = performance.getEntriesByType('resource').map((r) => r.name).filter((u) => new URL(u).pathname === '/src/playback/frameCache.ts').at(-1);
      const { FrameCache } = await import(url);
      if (!window.shownFrames) {
        const frame = FrameCache.prototype.frame;
        FrameCache.prototype.frame = function (time, playing) {
          const canvas = frame.call(this, time, playing);
          const shown = canvas && [...this.frames, this.held, this.shown].find((f) => f?.canvas === canvas);
          window.shownFrames.push({ time, shown: shown ? shown.timestamp : null });
          return canvas;
        };
      }
      window.shownFrames = [];
    });
    const ruler = await page.locator('.ruler').boundingBox();
    await page.mouse.move(ruler.x + 15, ruler.y + 8);
    await page.mouse.down();
    const lags = [];
    for (let i = 1; i <= 28; i++) {
      await page.mouse.move(ruler.x + 15 + i * 12, ruler.y + 8);
      await page.waitForTimeout(16);
      lags.push(await page.evaluate(() => { const last = window.shownFrames.at(-1); return last && last.shown !== null ? last.time - last.shown : null; }));
    }
    await page.mouse.up();
    const seen = lags.filter((l) => l !== null);
    return { mean: +(seen.reduce((a, b) => a + b, 0) / seen.length).toFixed(2), max: +Math.max(...seen).toFixed(2) };
  };
  const lagProxy = await lagOf();

  // Turn proxies off in Settings: the same positions now decode the original.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const toggle = page.getByRole('group', { name: 'Preview copies of sources above 1080p', exact: true });
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await toggle.getByRole('button', { name: 'Off', exact: true }).click();
  await page.keyboard.press('Escape');
  await seek(0.5);
  const withOriginal = await run();
  const lagOriginal = await lagOf();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await toggle.getByRole('button', { name: 'On', exact: true }).click();
  // Storage shows the copies and clears them; the preview then falls back to the original.
  await page.getByRole('tab', { name: 'Storage', exact: true }).click();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace('.png', '-storage.png') });
  await page.getByRole('button', { name: 'Clear preview copies', exact: true }).click();
  await page.getByText('Preview copies cleared.', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  const cleared = await stored();
  const afterClear = await seek(4.5);

  const diff = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
  const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  const report = {
    made, sawProgress,
    proxy: { used: withProxy.every((s) => s.proxy), frameWidth: withProxy[0].width, seekMs: Math.round(median(withProxy.map((s) => s.ms))), worstSeekMs: Math.round(Math.max(...withProxy.map((s) => s.ms))), dragLag: lagProxy },
    original: { used: withOriginal.every((s) => !s.proxy), seekMs: Math.round(median(withOriginal.map((s) => s.ms))), worstSeekMs: Math.round(Math.max(...withOriginal.map((s) => s.ms))), dragLag: lagOriginal },
    // Same position on both files, against neighbouring positions of one file.
    frameTimeDifference: +Math.max(...times.map((_, i) => Math.abs(withProxy[i].shown - withOriginal[i].shown))).toFixed(4),
    sameFrameDifference: +Math.max(...times.map((_, i) => diff(withProxy[i].pixels, withOriginal[i].pixels))).toFixed(1),
    otherFrameDifference: +Math.min(...times.slice(1).map((_, i) => diff(withOriginal[i].pixels, withOriginal[i + 1].pixels))).toFixed(1),
    clearedBytes: cleared, originalAfterClear: !afterClear.proxy,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!process.env.REPORT_ONLY) {
    assert.ok(sawProgress, 'the media item shows the copy being made');
    assert.ok(made.megabytes > 1, 'a preview copy is stored for the 4K source only');
    assert.ok(report.proxy.used, 'the preview decodes the copy');
    assert.ok(report.original.used, 'with proxies off the preview decodes the original');
    assert.ok(report.frameTimeDifference < 0.001, 'the copy keeps the timestamps of the original');
    assert.ok(report.sameFrameDifference < report.otherFrameDifference / 2, `the copy shows the same frame as the original at every position (${report.sameFrameDifference} against ${report.otherFrameDifference})`);
    assert.ok(report.proxy.seekMs < report.original.seekMs, 'a seek reaches its frame sooner on the copy');
    assert.equal(report.clearedBytes, 0, 'Storage clears the copies');
    assert.ok(report.originalAfterClear, 'without a copy the preview decodes the original');
    assert.deepEqual(errors, []);
    console.log('PASS');
  }
} finally { await browser.close(); }
