import { openEditor, ensureSource } from './browser-helpers.mjs';
// Start Vite, then run with PLAYWRIGHT_MODULE and TEST_URL. REPORT_ONLY=1 prints the measurements without asserting.
// Dragging the playhead plays short pieces of the sound under it, at the preview volume, unless turned off.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const dir = mkdtempSync(join(tmpdir(), 'editor-scrub-audio-'));
const file = join(dir, 'tone.mp4');
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-t', '20', '-c:v', 'libx264', '-g', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', file]);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.showOpenFilePicker = undefined;
    // Every piece of sound put on the audio clock, the level it was given, and what actually comes out.
    window.pieces = [];
    window.levels = [];
    window.taps = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
      window.pieces.push({ wall: performance.now(), offset, duration });
      return start.call(this, when, offset, duration);
    };
    const ramp = AudioParam.prototype.linearRampToValueAtTime;
    AudioParam.prototype.linearRampToValueAtTime = function (value, time) { if (value > 0) window.levels.push(value); return ramp.call(this, value, time); };
    const createGain = AudioContext.prototype.createGain;
    AudioContext.prototype.createGain = function () {
      const gain = createGain.call(this), analyser = this.createAnalyser();
      gain.connect(analyser); window.taps.push(analyser); return gain;
    };
    window.loudness = () => {
      const samples = new Float32Array(2048);
      return Math.max(0, ...window.taps.map((analyser) => { analyser.getFloatTimeDomainData(samples); return Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length); }));
    };
  });
  await page.goto(process.env.TEST_URL ?? 'http://127.0.0.1:5213');
  await openEditor(page);
  await page.locator('input[aria-label="Import media files"]').setInputFiles(file);
  await page.locator('.media-item').filter({ hasText: 'tone.mp4' }).waitFor();
  await page.evaluate(async () => {
    const { loadProject, saveProject } = await import('/src/editor/storage.ts');
    const { placeMedia, splitClip, settle } = await import('/src/editor/model.ts');
    let p;
    for (let i = 0; i < 300; i++) {
      p = await loadProject();
      if (p && Object.values(p.media).some((m) => m.name === 'tone.mp4' && !m.importing)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const m = Object.values(p.media).find((m) => m.name === 'tone.mp4');
    const main = p.tracks.find((t) => t.kind === 'video' && t.magnetic) ?? p.tracks.find((t) => t.kind === 'video');
    for (const t of p.tracks) t.clips = [];
    p = placeMedia(p, m.id, main.id, 0, 'cut-0');
    p = splitClip(p, 'cut-0', 10, 'cut-1');
    await saveProject(settle(p));
  });
  await page.reload();
  await openEditor(page);
  await ensureSource(page, 'tone.mp4', file);
  await page.getByRole('button', { name: 'Go to start', exact: true }).click();
  await page.waitForTimeout(800);

  const ruler = await page.locator('.ruler').boundingBox();
  const y = ruler.y + 8;
  // Drags the playhead from `from` seconds for `moves` moves of `step` px (30 px a second), and reports what sounded.
  const drag = async (from, moves = 40, step = 6) => {
    await page.evaluate(() => { window.pieces.length = 0; window.levels.length = 0; });
    const x = ruler.x + from * 30;
    await page.mouse.move(x, y);
    await page.mouse.down();
    const afterPress = await page.evaluate(() => window.pieces.length);
    let loud = 0;
    for (let i = 1; i <= moves; i++) {
      await page.mouse.move(x + i * step, y);
      await page.waitForTimeout(16);
      if (await page.evaluate(() => window.loudness()) > 0.005) loud++;
    }
    await page.mouse.up();
    await page.waitForTimeout(400);
    return page.evaluate(({ afterPress, loud, moves }) => ({
      moves, pieces: window.pieces.length, piecesOnPress: afterPress, loudSamples: loud,
      pieceMs: window.pieces.length ? Math.round(1000 * Math.max(...window.pieces.map((p) => p.duration))) : 0,
      level: window.levels.length ? Math.round(100 * Math.max(...window.levels)) / 100 : 0,
      loudAfter: window.loudness() > 0.005,
    }), { afterPress, loud, moves });
  };

  const on = await drag(1);
  const fast = await drag(2, 30, 15);
  await page.getByRole('slider', { name: 'Preview volume' }).fill('35');
  const quiet = await drag(3);
  await page.getByRole('slider', { name: 'Preview volume' }).fill('70');
  await page.getByRole('button', { name: 'Mute preview', exact: true }).click();
  const muted = await drag(4);
  await page.getByRole('button', { name: 'Unmute preview', exact: true }).click();
  // A click on the ruler is not a drag.
  await page.evaluate(() => { window.pieces.length = 0; });
  await page.locator('.ruler').click({ position: { x: 5 * 30, y: 8 } });
  await page.waitForTimeout(300);
  const click = await page.evaluate(() => window.pieces.length);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const toggle = page.getByRole('group', { name: 'Sound while dragging the playhead', exact: true });
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await toggle.getByRole('button', { name: 'Off', exact: true }).click();
  await page.keyboard.press('Escape');
  const off = await drag(6);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('settings')).scrubAudio);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await toggle.getByRole('button', { name: 'On', exact: true }).click();
  await page.keyboard.press('Escape');
  const back = await drag(7);

  // Playing still sounds, and a drag while playing pauses without a scrub piece.
  await page.getByRole('button', { name: 'Play (Space)', exact: true }).click();
  await page.waitForFunction(() => window.loudness() > 0.005, null, { timeout: 15000 });
  await page.getByRole('button', { name: 'Pause (Space)', exact: true }).click();

  const report = { on, fast, quiet, muted, click, off, stored, back };
  console.log(JSON.stringify(report, null, 2));
  if (!process.env.REPORT_ONLY) {
    assert.ok(on.pieces >= 5, 'a drag plays pieces of the sound under the playhead');
    assert.ok(on.loudSamples >= on.moves / 4, 'the pieces are audible during the drag');
    assert.equal(on.piecesOnPress, 0, 'pressing the ruler plays nothing until the pointer moves');
    assert.ok(on.pieceMs > 40 && on.pieceMs <= 100, `each piece is short (${on.pieceMs} ms)`);
    assert.equal(on.loudAfter, false, 'the sound stops when the drag does');
    assert.ok(fast.pieces >= 3, 'a fast drag still sounds');
    assert.equal(on.level, 0.7, 'pieces play at the preview volume');
    assert.equal(quiet.level, 0.35, 'pieces follow the preview volume');
    assert.equal(muted.pieces, 0, 'a muted preview scrubs silently');
    assert.equal(click, 0, 'a click on the ruler plays nothing');
    assert.equal(off.pieces, 0, 'the setting turns scrub sound off');
    assert.equal(stored, false, 'the setting is saved');
    assert.ok(back.pieces >= 5, 'the setting turns scrub sound back on');
    assert.deepEqual(errors, []);
    console.log('PASS');
  }
} finally { await browser.close(); }
