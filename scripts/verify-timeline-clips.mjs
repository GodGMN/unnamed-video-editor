import { openEditor, ensureSource } from './browser-helpers.mjs';
// Start Vite, then run with PLAYWRIGHT_MODULE and TEST_URL.
// Clip views are memoized: a clip that did not change keeps the handlers of an older render.
// These steps act on such a clip after the project and the tool changed under it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright-core');
const dir = mkdtempSync(join(tmpdir(), 'editor-clips-'));
const file = join(dir, 'clips.mp4');
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-t', '20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', file]);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => { window.showOpenFilePicker = undefined; });
  await page.goto(process.env.TEST_URL ?? 'http://127.0.0.1:5213');
  await openEditor(page);
  await page.locator('input[aria-label="Import media files"]').setInputFiles(file);
  await page.locator('.media-item').filter({ hasText: 'clips.mp4' }).waitFor();
  // Four cuts on V1 and a free copy of the file on V2, which is not magnetic, so it stays where it is dragged.
  await page.evaluate(async () => {
    const { loadProject, saveProject } = await import('/src/editor/storage.ts');
    const { placeMedia, splitClip, settle } = await import('/src/editor/model.ts');
    let p;
    for (let i = 0; i < 300; i++) {
      p = await loadProject();
      if (p && Object.values(p.media).some((m) => m.name === 'clips.mp4' && !m.importing)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const m = Object.values(p.media).find((m) => m.name === 'clips.mp4');
    const videos = p.tracks.filter((t) => t.kind === 'video');
    const main = videos.find((t) => t.magnetic), overlay = videos.find((t) => !t.magnetic);
    for (const t of p.tracks) t.clips = [];
    p = placeMedia(p, m.id, main.id, 0, 'cut-0');
    p = splitClip(p, 'cut-0', 5, 'cut-1');
    p = splitClip(p, 'cut-1', 10, 'cut-2');
    p = splitClip(p, 'cut-2', 15, 'cut-3');
    p = placeMedia(p, m.id, overlay.id, 22, 'free');
    await saveProject(settle(p));
  });
  await page.reload();
  await openEditor(page);
  await ensureSource(page, 'clips.mp4', file);
  const project = () => page.evaluate(async () => {
    const { loadProject } = await import('/src/editor/storage.ts');
    return loadProject();
  });
  const saved = () => page.getByText('Saved', { exact: true }).waitFor();
  const clip = (p, id) => p.tracks.flatMap((t) => t.clips).find((c) => c.id === id);
  const main = page.locator('.track').filter({ has: page.locator('button.clip') }).last().locator('button.clip');
  const free = page.locator('.track').filter({ has: page.locator('button.clip') }).first().locator('button.clip');

  // Edit the first cut, then drag the free clip, which has not re-rendered since: the edit must survive the move.
  await main.nth(0).click();
  await page.getByLabel('X position', { exact: true }).fill('50');
  await page.getByLabel('X position', { exact: true }).press('Enter');
  const box = await free.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(box.x + box.width / 2 + i * 12, box.y + box.height / 2);
  await page.mouse.up();
  await saved();
  let p = await project();
  assert.equal(clip(p, 'cut-0').x, 50, 'an edit made before a drag survives the drag');
  assert.ok(clip(p, 'free').start > 25, `the dragged clip moved (start ${clip(p, 'free').start})`);

  // With the scissors out, pressing a clip must not start a move.
  const start = clip(p, 'free').start;
  await page.keyboard.press('s');
  await page.locator('.timeline.splitting').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.timeline.splitting').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: /^Split/ }).click();
  const moved = await free.boundingBox();
  await page.mouse.move(moved.x + moved.width / 2, moved.y + moved.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.press('Escape');
  await saved();
  p = await project();
  const pieces = p.tracks.flatMap((t) => t.clips).filter((c) => c.id === 'free' || (c.start > start && c.mediaId === clip(p, 'free').mediaId && p.tracks.find((t) => t.clips.includes(c)).kind === 'video' && !['cut-0', 'cut-1', 'cut-2', 'cut-3'].includes(c.id)));
  assert.equal(clip(p, 'free').start, start, 'the scissors cut a clip without moving it');
  assert.ok(pieces.length >= 2, 'the scissors cut the clip under the pointer');

  // Selection follows clicks on clips that did not change, and a linked partner is marked.
  await main.nth(2).click();
  assert.equal(await main.nth(2).getAttribute('aria-pressed'), 'true');
  assert.equal(await main.nth(0).getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('.audio-clip.partner').count(), 1, 'the linked audio clip is marked as the partner');
  await main.nth(3).click({ modifiers: ['Control'] });
  assert.equal(await page.locator('button.clip[aria-pressed="true"]').count(), 2, 'Ctrl-click adds to the selection');

  // The context menu opens for the clip under the pointer and selects it.
  await main.nth(1).click({ button: 'right' });
  await page.getByRole('menu').waitFor();
  assert.equal(await main.nth(1).getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Escape');

  // The gain line of an audio clip that has not re-rendered still edits the newest project.
  await main.nth(0).click();
  await page.getByLabel('X position', { exact: true }).fill('70');
  await page.getByLabel('X position', { exact: true }).press('Enter');
  const line = page.locator('.audio-clip .vol-line').nth(3);
  await line.focus();
  await page.keyboard.press('ArrowDown');
  await saved();
  p = await project();
  assert.equal(clip(p, 'cut-0').x, 70);
  assert.ok(p.tracks.filter((t) => t.kind === 'audio').flatMap((t) => t.clips).some((c) => c.gainDb === -1), 'the gain line changed its clip');
  assert.deepEqual(errors, []);
  console.log('PASS');
} finally { await browser.close(); }
