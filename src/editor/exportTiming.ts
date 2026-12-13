import {
  audioTracks,
  clipEnd,
  findVideoClip,
  overlapAfter,
  partnersOf,
  toSource,
  videoTracks,
} from './model';
import type { AudioClip, MediaClip, Project } from './model';
import { audioGain } from '../playback/compositor';

/**
 * First non-negative frame index `i` whose presentation time `i / fps` falls at or after `start`.
 * Unlike `Math.ceil(start * fps)`, this never skips a frame when `start = i / fps` rounds slightly
 * above `i` after multiplying back by `fps` (e.g. `(31 / 30) * 30 > 31`).
 */
export function firstFrameIndex(start: number, fps: number): number {
  let i = Math.max(0, Math.floor(start * fps));
  while (i > 0 && (i - 1) / fps >= start) i--;
  while (i / fps < start) i++;
  return i;
}

/**
 * Source timestamps for every output frame `i / fps` covered by `clip` (`clip.start <= i / fps < clipEnd(clip)`).
 * Clamps timestamps to `minSourceTime` so tracks whose first decodable frame starts after 0 s (common in
 * VFR phone footage, edit lists, or open-GOP streams) hold their first frame instead of yielding null.
 */
export function* clipFrameTimestamps(
  clip: MediaClip,
  fps: number,
  minSourceTime = 0,
): Generator<number, void, unknown> {
  const end = clipEnd(clip);
  for (let i = firstFrameIndex(clip.start, fps); i / fps < end; i++) {
    yield Math.max(minSourceTime, toSource(clip, i / fps));
  }
}

/** Whether `audioGain(p, clip, t)` can vary across `[clip.start, clipEnd(clip))`. */
export function hasDynamicAudioGain(p: Project, clip: AudioClip): boolean {
  if (clip.fadeIn > 0 || clip.fadeOut > 0) return true;
  if (!clip.linked) {
    const track = audioTracks(p).find((t) => t.clips.some((c) => c.id === clip.id));
    if (!track) return false;
    return track.clips.some((other) =>
      other.id !== clip.id && Math.min(clipEnd(clip), clipEnd(other)) - Math.max(clip.start, other.start) > 1e-6);
  }
  const partner = partnersOf(p, clip).map((c) => findVideoClip(p, c.id)).find((c) => !!c);
  if (!partner) return false;
  const track = videoTracks(p).find((t) => t.clips.some((c) => c.id === partner.id));
  if (!track) return false;
  const i = track.clips.findIndex((c) => c.id === partner.id);
  const prev = track.clips[i - 1];
  const next = track.clips[i + 1];
  if (prev && (prev.transitionOut?.type === 'crossfade' || prev.transitionOut?.type === 'fade') && overlapAfter(prev, partner) > 0) {
    return true;
  }
  if (next && (partner.transitionOut?.type === 'crossfade' || partner.transitionOut?.type === 'fade') && overlapAfter(partner, next) > 0) {
    return true;
  }
  return false;
}

/** 1 ms control points for Web Audio's `setValueCurveAtTime`, keeping every query inside `[start, end)`. */
export function buildGainCurve(p: Project, clip: AudioClip, start: number, end: number, sampleRate: number): Float32Array<ArrayBuffer> {
  const span = end - start;
  const count = Math.max(2, Math.ceil(span * 1000) + 1);
  const maxTime = Math.max(start, end - 1 / sampleRate);
  const curve = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const t = Math.min(maxTime, start + (i / (count - 1)) * span);
    curve[i] = audioGain(p, clip, t);
  }
  return curve;
}

/**
 * Exact end time of `setValueCurveAtTime(curve, start, span)`.
 * Scheduling a subsequent `setValueAtTime` at `end` can throw `NotSupportedError` when IEEE-754
 * evaluates `start + (end - start) > end` (e.g. `0.7 + (1.8 - 0.7) > 1.8`).
 */
export const audioCurveEnd = (start: number, span: number) => start + span;

/** Safe sample slice coordinates for copying a decoded audio chunk into a clip's joined buffer. */
export function computeChunkCopy(
  sourceStart: number,
  sourceEnd: number,
  timestamp: number,
  bufferDuration: number,
  bufferLength: number,
  joinedLength: number,
  sampleRate: number,
): { offset: number; skip: number; samples: number } | null {
  const from = Math.max(sourceStart, timestamp);
  const to = Math.min(sourceEnd, timestamp + bufferDuration);
  if (to <= from) return null;
  const offset = Math.round((from - sourceStart) * sampleRate);
  const skip = Math.round((from - timestamp) * sampleRate);
  if (offset < 0 || offset >= joinedLength || skip < 0 || skip >= bufferLength) return null;
  const samples = Math.min(Math.round((to - from) * sampleRate), bufferLength - skip, joinedLength - offset);
  return samples > 0 ? { offset, skip, samples } : null;
}
