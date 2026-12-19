import { openEditor, ensureSource } from './browser-helpers.mjs';
// Start Vite, then run with PLAYWRIGHT_MODULE and TEST_URL. REPORT_ONLY=1 prints the measurements without asserting.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const dir = mkdtempSync(join(tmpdir(), 'editor-scrub-'));
const file = join(dir, 'scrub.mp4');
// A tone that is silent from 8 s to 10 s and from 10.5 s to 12 s: the beep at 10 s shows where the sound is.
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-af', "volume='if(lt(t,8)+between(t,10,10.5)+gt(t,12),1,0)':eval=frame", '-t', '20', '-c:v', 'libx264', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', file]);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.showOpenFilePicker = undefined;
    window.testGains = [];
    const original = AudioContext.prototype.createGain;
    AudioContext.prototype.createGain = function () {
      const gain = original.call(this), analyser = this.createAnalyser();
      gain.connect(analyser); window.testGains.push({ gain, analyser }); return gain;
    };
  });
  await page.goto(process.env.TEST_URL ?? 'http://127.0.0.1:5213');
  await openEditor(page);
  await page.locator('input[aria-label="Import media files"]').setInputFiles(file);
  await page.locator('.media-item').filter({ hasText: 'scrub.mp4' }).waitFor();
  // One source cut into four clips, so the playhead crosses cuts of the same file.
  await page.evaluate(async () => {
    const { loadProject, saveProject } = await import('/src/editor/storage.ts');
    const { placeMedia, splitClip, settle } = await import('/src/editor/model.ts');
    let p;
    for (let i = 0; i < 100; i++) {
      p = await loadProject();
      if (p && Object.values(p.media).some((m) => m.name === 'scrub.mp4' && !m.importing)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const m = Object.values(p.media).find((m) => m.name === 'scrub.mp4');
    const main = p.tracks.find((t) => t.kind === 'video' && t.magnetic) ?? p.tracks.find((t) => t.kind === 'video');
    for (const t of p.tracks) t.clips = [];
    p = placeMedia(p, m.id, main.id, 0, 'cut-0');
    p = splitClip(p, 'cut-0', 5, 'cut-1');
    p = splitClip(p, 'cut-1', 10, 'cut-2');
    p = splitClip(p, 'cut-2', 15, 'cut-3');
    await saveProject(settle(p));
  });
  await page.reload();
  await openEditor(page);
  await ensureSource(page, 'scrub.mp4', file);
  await page.getByRole('button', { name: 'Go to start', exact: true }).click();
  // One small readback per sample, so sampling doesn't slow the drag down.
  const lit = () => page.evaluate(() => {
    const small = window.litCanvas ??= new OffscreenCanvas(8, 8), ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(document.querySelector('canvas[aria-label="Timeline preview"]'), 0, 0, 8, 8);
    return ctx.getImageData(0, 0, 8, 8).data.some((v, i) => i % 4 !== 3 && v > 24);
  });
  await page.waitForFunction(() => {
    const c = document.querySelector('canvas[aria-label="Timeline preview"]'), d = c.getContext('2d').getImageData(c.width / 2, c.height / 2, 1, 1).data;
    return d[0] > 24 || d[1] > 24 || d[2] > 24;
  });
  await page.evaluate(async () => {
    const engineUrl = performance.getEntriesByType('resource').map((r) => r.name).filter((url) => new URL(url).pathname === '/src/playback/engine.ts').at(-1);
    const { PlaybackEngine } = await import(engineUrl);
    const update = PlaybackEngine.prototype.update;
    window.engineUpdates = [];
    PlaybackEngine.prototype.update = function (request) {
      window.engineUpdates.push({ wall: performance.now(), time: request.time, playing: request.playing });
      return update.call(this, request);
    };
    // Which decoded frame each draw shows, and how many decoders the clips open.
    const cacheUrl = performance.getEntriesByType('resource').map((r) => r.name).filter((url) => new URL(url).pathname === '/src/playback/frameCache.ts').at(-1);
    const { FrameCache } = await import(cacheUrl);
    const { request, frame } = FrameCache.prototype;
    window.decoders = new Set();
    window.shownFrames = [];
    FrameCache.prototype.request = function (...args) { window.decoders.add(this); return request.apply(this, args); };
    FrameCache.prototype.frame = function (time, playing) {
      const canvas = frame.call(this, time, playing);
      const shown = canvas && [...this.frames, this.held, this.shown].find((f) => f?.canvas === canvas);
      window.shownFrames.push({ time, shown: shown ? shown.timestamp : null });
      return canvas;
    };
    window.transportChanges = 0;
    new MutationObserver(() => window.transportChanges++).observe(document.querySelector('.transport-bar'), { childList: true, subtree: true, characterData: true });
  });

  // Drag the playhead from 0.5 s to about 16.5 s, across three cuts.
  const ruler = await page.locator('.ruler').boundingBox();
  // STEP_PX sets how far each move goes: 6 px is 0.2 s, and under 15 px no move counts as a seek of its own.
  const step = Number(process.env.STEP_PX ?? 6);
  const pps = 30, y = ruler.y + 8, moves = 480 / step;
  await page.mouse.move(ruler.x + 15, y);
  await page.mouse.down();
  let dark = 0;
  const lags = [];
  const counted = await page.evaluate(() => ({ updates: window.engineUpdates.length, changes: window.transportChanges, decoders: window.decoders.size }));
  const began = Date.now();
  for (let i = 1; i <= moves; i++) {
    await page.mouse.move(ruler.x + 15 + i * step, y);
    await page.waitForTimeout(16);
    if (!await lit()) dark++;
    // How far the picture on screen trails the playhead. The cuts keep source time equal to timeline time.
    lags.push(await page.evaluate(() => { const last = window.shownFrames.at(-1); return last && last.shown !== null ? last.time - last.shown : null; }));
    // SHOT=path saves the editor as it looks halfway through the drag.
    if (process.env.SHOT && i === moves / 2) await page.screenshot({ path: process.env.SHOT });
  }
  const dragMs = Date.now() - began;
  const during = await page.evaluate(() => ({ updates: window.engineUpdates.length, changes: window.transportChanges, decoders: window.decoders.size, open: [...window.decoders].filter((d) => !d.disposed).length }));
  const seen = lags.filter((lag) => lag !== null);
  const round = (seconds) => Math.round(seconds * 100) / 100;
  const lag = { mean: round(seen.reduce((a, b) => a + b, 0) / seen.length), max: round(Math.max(...seen)), halfway: round(lags[moves / 2 - 1]), over1s: seen.filter((l) => l > 1).length };
  await page.mouse.up();
  const end = (15 + moves * step) / pps;
  await page.waitForFunction((text) => document.querySelector('.transport-bar').textContent.startsWith(text), `00:${end.toFixed(2)}`);
  const line = await page.locator('.playhead').evaluate((el) => parseFloat(el.style.left));
  const scrub = { moves, dragMs, darkSamples: dark, lag, decodersOpened: during.decoders - counted.decoders, decodersOpen: during.open, engineUpdates: during.updates - counted.updates, transportChanges: during.changes - counted.changes, playheadLine: line, expectedLine: end * pps };

  // Jump somewhere new and play at once: when does the sound start, measured from the moment the clock starts moving?
  const startDelay = async (seconds) => {
    await page.locator('.ruler').click({ position: { x: seconds * pps, y: 8 } });
    await page.evaluate(() => {
      window.engineUpdates.length = 0;
      window.heard = null;
      const samples = new Float32Array(2048);
      const listen = () => {
        const loud = window.testGains.some(({ analyser }) => { analyser.getFloatTimeDomainData(samples); return Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length) > 0.005; });
        if (loud) window.heard = { wall: performance.now(), time: window.engineUpdates.at(-1)?.time };
        else requestAnimationFrame(listen);
      };
      requestAnimationFrame(listen);
    });
    await page.getByRole('button', { name: 'Play (Space)', exact: true }).click();
    await page.waitForFunction(() => window.heard, null, { timeout: 15000 });
    const result = await page.evaluate((from) => {
      // Sound before the clock has moved at all counts as starting with it.
      const moved = window.engineUpdates.find((u) => u.playing && u.time > from + 0.001) ?? { wall: window.heard.wall };
      return { soundAfterClockMs: Math.round(window.heard.wall - moved.wall), heardAt: window.heard.time };
    }, seconds);
    await page.getByRole('button', { name: 'Pause (Space)', exact: true }).click();
    return result;
  };
  const start = await startDelay(2);
  // A clip nothing has prepared yet, far from the last position.
  const far = await startDelay(17);
  // From 9.5 s the tone is silent until the beep at 10 s: the sound must come in there, not earlier or later.
  const beep = await startDelay(9.5);

  // Play across the cut at 5 s: the clock must not stop for the end of the first clip's sound.
  await page.locator('.ruler').click({ position: { x: 4.4 * pps, y: 8 } });
  await page.waitForTimeout(500);
  const decodersBefore = await page.evaluate(() => { window.engineUpdates.length = 0; return window.decoders.size; });
  await page.getByRole('button', { name: 'Play (Space)', exact: true }).click();
  const crossed = await page.waitForFunction(() => window.engineUpdates.at(-1)?.time > 5.6, null, { timeout: 5000 }).then(() => true, () => false);
  await page.getByRole('button', { name: 'Pause (Space)', exact: true }).click();
  const cut = await page.evaluate((before) => {
    const moving = window.engineUpdates.filter((u) => u.playing);
    // The longest the clock stood still once it was running, and where.
    let stall = { ms: 0, at: 0 };
    for (let i = 1; i < moving.length; i++) if (moving[i].wall - moving[i - 1].wall > stall.ms) stall = { ms: Math.round(moving[i].wall - moving[i - 1].wall), at: moving[i - 1].time };
    return { reached: window.engineUpdates.at(-1)?.time, stall, decodersOpened: window.decoders.size - before, decodersOpen: [...window.decoders].filter((d) => !d.disposed).length };
  }, decodersBefore);
  cut.crossed = crossed;

  const report = { scrub, start, far, beep, cut };
  console.log(JSON.stringify(report, null, 2));
  if (!process.env.REPORT_ONLY) {
    assert.equal(scrub.darkSamples, 0, 'the preview never goes blank while scrubbing');
    assert.ok(scrub.engineUpdates >= moves * 0.9, 'the preview follows every pointer move');
    assert.ok(scrub.transportChanges <= dragMs / 100 + 2, 'the editor re-renders a few times a second, not on every move');
    assert.ok(Math.abs(scrub.playheadLine - scrub.expectedLine) < 0.5, 'the playhead line follows the pointer');
    assert.ok(start.soundAfterClockMs < 150, 'sound starts with the picture');
    assert.ok(far.soundAfterClockMs < 150, 'sound starts with the picture in a clip that was not prepared');
    assert.ok(beep.heardAt > 9.95 && beep.heardAt < 10.15, `sound is in sync with the timeline (beep heard at ${beep.heardAt})`);
    assert.ok(cut.crossed, `playback runs through a cut (stopped at ${cut.reached})`);
    assert.ok(scrub.decodersOpened <= 1, 'cuts of one file pass their decoder on while scrubbing');
    assert.equal(cut.decodersOpened, 0, 'playing into the next cut opens no decoder');
    assert.deepEqual(errors, []);
    console.log('PASS');
  }
} finally { await browser.close(); }
