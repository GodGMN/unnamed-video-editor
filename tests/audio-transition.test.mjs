import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUDIO_CLIP_DEFAULTS, VIDEO_CLIP_DEFAULTS } from '../src/editor/model.ts';
import { audioGain } from '../src/playback/compositor.ts';

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

// Two video clips crossfading over [9.5, 10], each with its own audio clip.
function project({ linked, audioB = 10 }) {
  const v = (id, start, link) => ({ ...VIDEO_CLIP_DEFAULTS, id, start, mediaId: 'm', inS: 0, outS: 10, linkId: link, linked });
  const a = (id, start, link) => ({ ...AUDIO_CLIP_DEFAULTS, id, start, mediaId: 'm', inS: 0, outS: 10, linkId: link, linked });
  return { name: 'Test', media: {}, output: { width: 1920, height: 1080, fps: 30 }, tracks: [
    { kind: 'video', id: 'V1', name: 'V1', label: '', hidden: false, magnetic: false, clips: [
      { ...v('v1', 0, 'L1'), transitionOut: { type: 'crossfade', duration: 0.5 } }, v('v2', 9.5, 'L2')] },
    { kind: 'audio', id: 'A1', name: 'A1', label: '', muted: false, magnetic: false, clips: [a('a1', 0, 'L1'), a('a2', audioB, 'L2')] },
  ] };
}
const gain = (p, id, t) => audioGain(p, p.tracks[1].clips.find((c) => c.id === id), t);

test('linked audio follows its video crossfade', () => {
  const p = project({ linked: true });
  assert.ok(gain(p, 'a1', 9.75) < 0.9);
});

test('unlinked audio ignores its video crossfade', () => {
  const p = project({ linked: false });
  close(gain(p, 'a1', 9.75), 1);
  close(gain(p, 'a1', 9.99), 1);
  close(gain(p, 'a2', 10.1), 1);
});

test('unlinked audio crossfades only where the audio clips overlap', () => {
  const p = project({ linked: false, audioB: 9 });
  close(gain(p, 'a1', 8.5), 1);
  close(gain(p, 'a1', 9.5) ** 2 + gain(p, 'a2', 9.5) ** 2, 1);
  assert.ok(gain(p, 'a1', 9.9) < 0.2 && gain(p, 'a2', 9.1) < 0.2);
  close(gain(p, 'a2', 10.5), 1);
});
