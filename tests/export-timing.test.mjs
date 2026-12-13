import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_CLIP_DEFAULTS,
  VIDEO_CLIP_DEFAULTS,
  clipEnd,
  toSource,
} from '../src/editor/model.ts';
import {
  audioCurveEnd,
  buildGainCurve,
  clipFrameTimestamps,
  computeChunkCopy,
  firstFrameIndex,
  hasDynamicAudioGain,
} from '../src/editor/exportTiming.ts';
import { audioGain } from '../src/playback/compositor.ts';

const media = {
  id: 'm1', name: 'clip.mp4', container: 'MP4', duration: 60, size: 1000, bitrate: 1000,
  video: { codec: 'avc1', width: 1920, height: 1080, fps: 30 },
  audio: { codec: 'mp4a.40.2', sampleRate: 48000, channels: 2 },
  decodable: true, tone: '#333', seed: 1,
};

function makeProject(videoClips, audioClips, fps = 30) {
  return {
    name: 'Test',
    output: { width: 1920, height: 1080, fps },
    media: { [media.id]: media },
    tracks: [
      { kind: 'video', id: 'V1', name: 'V1', label: '', hidden: false, magnetic: false, clips: videoClips },
      { kind: 'audio', id: 'A1', name: 'A1', label: '', muted: false, clips: audioClips },
    ],
  };
}

test('firstFrameIndex and clipFrameTimestamps match frame loop 1-to-1 across fractional frame boundaries', () => {
  // Specifically covers IEEE-754 traps like (31 / 30) * 30 = 31.000000000000004 where Math.ceil skipped frame 31.
  for (const fps of [24, 25, 29.97, 30, 60]) {
    for (let startIdx = 0; startIdx <= 120; startIdx++) {
      const start = startIdx / fps;
      const clip = { ...VIDEO_CLIP_DEFAULTS, id: 'v', mediaId: 'm1', start, inS: 1.5, outS: 2.5, linkId: null, linked: false };
      assert.equal(firstFrameIndex(start, fps), startIdx, `fps=${fps} startIdx=${startIdx}`);

      const expectedTimes = [];
      for (let i = 0; i < 400; i++) {
        const t = i / fps;
        if (t >= clip.start && t < clipEnd(clip)) expectedTimes.push(toSource(clip, t));
      }
      const actualTimes = [...clipFrameTimestamps(clip, fps, 0)];
      assert.deepEqual(actualTimes, expectedTimes, `mismatch for fps=${fps} startIdx=${startIdx}`);
    }
  }
});

test('clipFrameTimestamps respects trimmed in/out, playback speed, and negative start', () => {
  const fast = { ...VIDEO_CLIP_DEFAULTS, id: 'v1', mediaId: 'm1', start: 0.5, inS: 2.0, outS: 4.0, speed: 2, linkId: null, linked: false };
  const times = [...clipFrameTimestamps(fast, 10, 0)];
  // Clip lasts (4 - 2) / 2 = 1.0 s -> 10 frames from t=0.5 to t=1.4 -> source 2.0, 2.2, ..., 3.8.
  assert.equal(times.length, 10);
  assert.ok(Math.abs(times[0] - 2.0) < 1e-9);
  assert.ok(Math.abs(times[9] - 3.8) < 1e-9);

  const negativeStart = { ...VIDEO_CLIP_DEFAULTS, id: 'v2', mediaId: 'm1', start: -0.2, inS: 0, outS: 0.5, speed: 1, linkId: null, linked: false };
  const negTimes = [...clipFrameTimestamps(negativeStart, 10, 0)];
  // Frame loop starts at index 0 (t=0, source=0.2) and ends before t=0.3 -> frames 0, 1, 2.
  assert.equal(negTimes.length, 3);
  assert.ok(Math.abs(negTimes[0] - 0.2) < 1e-9);
  assert.ok(Math.abs(negTimes[2] - 0.4) < 1e-9);
});

test('clipFrameTimestamps clamps timestamps before a VFR or open-GOP track first decodable frame', () => {
  const clip = { ...VIDEO_CLIP_DEFAULTS, id: 'v1', mediaId: 'm1', start: 0, inS: 0, outS: 0.2, speed: 1, linkId: null, linked: false };
  const minSourceTime = 0.067; // e.g. iPhone VFR / open-GOP stream whose first keyframe starts at 67 ms.
  const times = [...clipFrameTimestamps(clip, 30, minSourceTime)];
  assert.equal(times.length, 6);
  assert.equal(times[0], minSourceTime);
  assert.equal(times[1], minSourceTime);
  assert.equal(times[2], minSourceTime);
  assert.ok(Math.abs(times[3] - 0.1) < 1e-9);
});

test('audioCurveEnd never falls before start + span under IEEE-754 rounding', () => {
  // Regression for start=0.7, end=1.8 where 0.7 + (1.8 - 0.7) === 1.8000000000000003 > 1.8,
  // causing AudioParam.setValueAtTime(0, end) to throw NotSupportedError after setValueCurveAtTime.
  for (let a = 0; a < 40; a++) {
    for (let b = a + 1; b < 80; b++) {
      const start = a * 0.1;
      const end = b * 0.1;
      const span = end - start;
      const curveEnd = audioCurveEnd(start, span);
      assert.ok(curveEnd >= start + span, `start=${start} end=${end} curveEnd=${curveEnd}`);
      assert.ok(Math.abs(curveEnd - end) < 1e-12);
    }
  }
});

test('hasDynamicAudioGain detects fades, linked transitions, and unlinked overlaps accurately', () => {
  const plainV = { ...VIDEO_CLIP_DEFAULTS, id: 'v1', mediaId: 'm1', start: 0, inS: 0, outS: 5, linkId: 'l1', linked: true };
  const plainA = { ...AUDIO_CLIP_DEFAULTS, id: 'a1', mediaId: 'm1', start: 0, inS: 0, outS: 5, linkId: 'l1', linked: true };
  assert.equal(hasDynamicAudioGain(makeProject([plainV], [plainA]), plainA), false);

  const fadedA = { ...plainA, fadeIn: 0.5 };
  assert.equal(hasDynamicAudioGain(makeProject([plainV], [fadedA]), fadedA), true);

  const v1 = { ...plainV, transitionOut: { type: 'crossfade', duration: 1 } };
  const v2 = { ...VIDEO_CLIP_DEFAULTS, id: 'v2', mediaId: 'm1', start: 4, inS: 0, outS: 5, linkId: 'l2', linked: true };
  const a2 = { ...AUDIO_CLIP_DEFAULTS, id: 'a2', mediaId: 'm1', start: 4, inS: 0, outS: 5, linkId: 'l2', linked: true };
  const crossfadeProj = makeProject([v1, v2], [plainA, a2]);
  assert.equal(hasDynamicAudioGain(crossfadeProj, plainA), true);
  assert.equal(hasDynamicAudioGain(crossfadeProj, a2), true);

  const unlinked1 = { ...AUDIO_CLIP_DEFAULTS, id: 'u1', mediaId: 'm1', start: 0, inS: 0, outS: 3, linkId: null, linked: false };
  const unlinked2 = { ...AUDIO_CLIP_DEFAULTS, id: 'u2', mediaId: 'm1', start: 2.5, inS: 0, outS: 3, linkId: null, linked: false };
  const overlapProj = makeProject([], [unlinked1, unlinked2]);
  assert.equal(hasDynamicAudioGain(overlapProj, unlinked1), true);
  assert.equal(hasDynamicAudioGain(overlapProj, unlinked2), true);

  const nonOverlapping = { ...unlinked2, start: 3 };
  assert.equal(hasDynamicAudioGain(makeProject([], [unlinked1, nonOverlapping]), unlinked1), false);
});

test('buildGainCurve tracks crossfade envelopes and handles sub-sample clips safely', () => {
  const v1 = { ...VIDEO_CLIP_DEFAULTS, id: 'v1', mediaId: 'm1', start: 0, inS: 0, outS: 2, linkId: 'l1', linked: true, transitionOut: { type: 'crossfade', duration: 1 } };
  const v2 = { ...VIDEO_CLIP_DEFAULTS, id: 'v2', mediaId: 'm1', start: 1, inS: 0, outS: 2, linkId: 'l2', linked: true };
  const a1 = { ...AUDIO_CLIP_DEFAULTS, id: 'a1', mediaId: 'm1', start: 0, inS: 0, outS: 2, linkId: 'l1', linked: true };
  const a2 = { ...AUDIO_CLIP_DEFAULTS, id: 'a2', mediaId: 'm1', start: 1, inS: 0, outS: 2, linkId: 'l2', linked: true };
  const p = makeProject([v1, v2], [a1, a2]);

  const c1 = buildGainCurve(p, a1, 0, 2, 48000);
  const c2 = buildGainCurve(p, a2, 1, 3, 48000);
  // At t = 1.5 (midpoint of crossfade), equal-power gains satisfy g1^2 + g2^2 ~= 1.
  const mid1 = c1[Math.round(1.5 * 1000)];
  const mid2 = c2[Math.round(0.5 * 1000)];
  assert.ok(Math.abs(mid1 ** 2 + mid2 ** 2 - 1) < 1e-3);
  assert.ok(Math.abs(mid1 - audioGain(p, a1, 1.5)) < 1e-3);

  // Ultra-short clip shorter than 1 sample at 48 kHz must still evaluate inside [start, end), not at 0.
  const tiny = { ...AUDIO_CLIP_DEFAULTS, id: 'tiny', mediaId: 'm1', start: 1, inS: 0, outS: 0.00001, linkId: null, linked: false };
  const tinyCurve = buildGainCurve(makeProject([], [tiny]), tiny, 1, 1.00001, 48000);
  assert.equal(tinyCurve.length, 2);
  assert.ok(tinyCurve[0] > 0.99 && tinyCurve[1] > 0.99);
});

test('computeChunkCopy clamps slices safely and skips out-of-bounds tail chunks', () => {
  const rate = 48000;
  // Chunk starting before sourceStart and straddling into the trimmed clip.
  const first = computeChunkCopy(5.0, 8.0, 4.992, 1024 / rate, 1024, 3 * rate, rate);
  assert.deepEqual(first, { offset: 0, skip: 384, samples: 640 });

  // Chunk whose start rounds right onto joinedLength must return null rather than causing IndexSizeError.
  const tail = computeChunkCopy(0, 1.0, 1.0 - 0.000001, 1024 / rate, 1024, rate, rate);
  assert.equal(tail, null);

  // Chunk completely outside [sourceStart, sourceEnd].
  assert.equal(computeChunkCopy(5.0, 8.0, 8.1, 1024 / rate, 1024, 3 * rate, rate), null);
});
