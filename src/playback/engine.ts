import { t as translate } from '../i18n/core';
import { SPEED_PREVIEW_AUDIO_MAX, clipEnd, clipSpeed, findVideoClip, toSource } from '../editor/model';
import type { AudioClip, MediaClip, Project } from '../editor/model';
import { readMediaFile } from '../media/files';
import { imageSize, sampleColor } from './chromaKey';
import { audioGain, renderFrame, sourcePoint } from './compositor';
import { imageType } from '../media/animation';
import { Sources } from './sources';
import { PROXY_SHORT_SIDE, wantsProxy } from '../media/proxySpec';
import { Voice } from './voice';
import { AnimatedFrame, FrameCache, StillFrame } from './frameCache';
import type { Frames } from './frameCache';

interface Entry {
  mediaId: string; audio: boolean; used: number; frames: Frames | null; voice: Voice | null; disposed: boolean;
  /** Whether it holds its file's shared demuxer. */
  shared: boolean;
  /** Whether that demuxer is the source's preview copy rather than the source. */
  proxy: boolean;
}
/** `transparent` leaves uncovered and keyed-out pixels clear, so the stage's transparency grid shows through. */
interface Request {
  project: Project; time: number; playing: boolean; volume: number; transparent: boolean;
  /** The playhead is being dragged: each audio clip under it plays a short piece from there. */
  scrub?: boolean;
}
/** Why a source can't play: its file is gone, or it failed to decode. */
type Unavailable = { missing: true } | { missing: false; error: string };

function quoted(names: string[]) { return names.map((n) => `"${n}"`).join(', '); }

/** One status line naming every source that can't play right now. */
function unavailableMessage(problems: Map<string, Unavailable>, project: Project) {
  const name = (mediaId: string) => project.media[mediaId]?.name ?? translate('missingMedia');
  const missing: string[] = [];
  const errors: string[] = [];
  for (const [mediaId, problem] of problems) {
    if (problem.missing) missing.push(name(mediaId));
    else errors.push(translate('couldNotBeLoaded', { value1: name(mediaId), value2: problem.error }));
  }
  if (missing.length === 1) errors.unshift(translate('sourceFileIsMissingImportYourOwnMediaTo', { value1: quoted(missing) }));
  if (missing.length > 1) errors.unshift(translate('sourceFilesAreMissingImportYourOwnMediaTo', { value1: quoted(missing) }));
  return errors.join(' ');
}

/** Whether `next` is a cut of the same file that starts, on the timeline and in the file, where `clip` ends. */
function continues(clip: MediaClip, next: MediaClip) {
  return clip.mediaId === next.mediaId && Math.abs(clipEnd(clip) - next.start) < 1e-3 && Math.abs(clip.outS - next.inS) < 1e-3;
}

/** Clips starting within this many seconds are prepared ahead of the playhead. */
const WARM_AHEAD = 2;
const WARM_LIMIT = 4;
/** Clips out from under the playhead that stay prepared. Video ones each hold a decoder and its frames. */
const IDLE_VIDEO = 3;
const IDLE_AUDIO = 6;
/** Milliseconds a paused preview keeps its picture while a clip has nothing to show yet, before drawing without it. */
const HOLD_MS = 400;

/** Preparation runs independently for each clip. Drawing never awaits a load, seek, or play promise. */
export class PlaybackEngine {
  private entries = new Map<string, Entry>();
  private unavailable = new Map<string, Unavailable>();
  private context: AudioContext | null = null;
  private latest: Request | null = null;
  private disposed = false;
  private serial = 0;
  private redraw = 0;
  private sources = new Sources();
  private painted = false;
  /** When the paused preview began keeping its picture for a clip still loading, or 0. */
  private holding = 0;
  private holdTimer = 0;
  private proxies = true;
  constructor(private canvas: HTMLCanvasElement, private status: (message: string) => void) {}

  async resumeAudio() {
    this.context ??= new AudioContext();
    await this.context.resume();
  }

  update(request: Request) {
    // The engine repeats its latest request when a clip finishes loading. A piece of sound plays once.
    const scrub = !!request.scrub && !request.playing && request.volume > 0;
    this.latest = request.scrub ? { ...request, scrub: false } : request;
    // A drag is a user gesture, so the audio context may start here as it does on play.
    if (scrub) { this.context ??= new AudioContext(); if (this.context.state === 'suspended') void this.context.resume().catch(() => undefined); }
    const { project, time, playing } = request;
    const under: { clip: MediaClip; audio: boolean }[] = [];
    const upcoming: { clip: MediaClip; audio: boolean }[] = [];
    for (const track of project.tracks) {
      if (track.kind === 'text' || (track.kind === 'video' ? track.hidden : track.muted)) continue;
      for (const clip of track.clips) {
        // Its file isn't stored yet, so it plays as a gap until the import finishes.
        if (project.media[clip.mediaId]?.importing) continue;
        if (time >= clip.start && time < clipEnd(clip)) under.push({ clip, audio: track.kind === 'audio' });
        else if (clip.start > time && clip.start <= time + WARM_AHEAD) upcoming.push({ clip, audio: track.kind === 'audio' });
      }
    }
    const active = new Set(under.map(({ clip }) => clip.id));
    for (const { clip, audio } of under) {
      if (!audio && !this.entries.has(clip.id)) this.inherit(clip, active);
      this.prepare(clip, audio, time, playing, scrub);
    }
    // Keep the next clips warm, without opening every decoder on a long timeline.
    // A cut continuing the clip under the playhead needs none: it takes over that clip's decoder.
    const decoded = (clip: MediaClip) => { const media = project.media[clip.mediaId]; return !!media && !media.still && !media.animation; };
    const continued = (next: MediaClip) => decoded(next) && under.some(({ clip, audio }) => !audio && this.entries.has(clip.id) && continues(clip, next));
    for (let i = upcoming.length - 1; i >= 0; i--) if (!upcoming[i].audio && continued(upcoming[i].clip)) upcoming.splice(i, 1);
    upcoming.sort((a, b) => a.clip.start - b.clip.start);
    const warm = new Set<string>();
    for (const { clip, audio } of upcoming.slice(0, WARM_LIMIT)) {
      warm.add(clip.id);
      this.prepare(clip, audio, clip.start, false);
    }
    for (const [id, entry] of this.entries) {
      if (!active.has(id) && !warm.has(id)) entry.voice?.stop();
      if (!project.media[entry.mediaId]) { this.release(id); this.sources.forget(entry.mediaId); }
    }
    // Active clips are pinned. A few inactive ones stay, upcoming clips before old ones.
    const idle = [...this.entries].filter(([id]) => !active.has(id))
      .sort(([a, x], [b, y]) => Number(warm.has(b)) - Number(warm.has(a)) || y.used - x.used);
    for (const [id] of idle.filter(([, e]) => !e.audio).slice(IDLE_VIDEO)) this.release(id);
    for (const [id] of idle.filter(([, e]) => e.audio).slice(IDLE_AUDIO)) this.release(id);
    this.draw();
  }

  /**
   * Hands `clip` the decoder of a neighbouring cut of the same file that the playhead has left.
   * It is already at the cut, so the picture carries on without opening and seeking a new one.
   */
  private inherit(clip: MediaClip, active: Set<string>) {
    for (const track of this.latest!.project.tracks) {
      if (track.kind !== 'video') continue;
      for (const other of track.clips) {
        const entry = this.entries.get(other.id);
        if (!(entry?.frames instanceof FrameCache) || active.has(other.id) || !(continues(other, clip) || continues(clip, other))) continue;
        this.entries.delete(other.id);
        this.entries.set(clip.id, entry);
        return;
      }
    }
  }

  private prepare(clip: MediaClip, audio: boolean, time: number, playing: boolean, scrub = false) {
    if (this.unavailable.has(clip.mediaId)) return;
    let entry = this.entries.get(clip.id);
    if (entry && entry.mediaId !== clip.mediaId) { this.release(clip.id); entry = undefined; }
    if (!entry) {
      entry = { mediaId: clip.mediaId, audio, used: ++this.serial, frames: null, voice: null, disposed: false, shared: false, proxy: false };
      this.entries.set(clip.id, entry);
      const created = entry;
      void this.load(created).then(() => {
        if (!created.disposed && this.latest) this.update(this.latest);
      });
    }
    entry.used = ++this.serial;
    const target = Math.max(0, toSource(clip, time));
    entry.frames?.request(target, playing, clipSpeed(clip));
    if (!entry.voice) return;
    const sound = clip as AudioClip, request = this.latest!;
    // Too fast to follow by ear: the clip previews silent.
    if (clipSpeed(sound) > SPEED_PREVIEW_AUDIO_MAX) { entry.voice.stop(); return; }
    entry.voice.sync(this.context, sound, target, playing, playing ? request.volume * audioGain(request.project, sound, request.time) : 0);
    if (scrub && this.context) entry.voice.scrub(this.context, sound, target, request.volume * audioGain(request.project, sound, request.time));
  }

  private async load(entry: Entry) {
    try {
      const media = this.latest?.project.media[entry.mediaId];
      const changed = () => this.scheduleDraw(), failed = (error: unknown) => this.fail(entry, error);
      const size = this.canvas;
      if (!entry.audio && (media?.animation || media?.still)) {
        const file = await readMediaFile(entry.mediaId);
        if (entry.disposed) return;
        if (!file) { this.unavailable.set(entry.mediaId, { missing: true }); return; }
        entry.frames = media.animation ? new AnimatedFrame(file, imageType(media.container), size, changed, failed) : new StillFrame(file, size, changed, failed);
        return;
      }
      // A proxy is 720p: a larger preview decodes the source, or it would show less than it asks for.
      const proxied = !entry.audio && this.proxies && !!media && wantsProxy(media) && Math.min(size.width, size.height) <= PROXY_SHORT_SIDE;
      let input = proxied ? await this.sources.acquire(entry.mediaId, true) : null;
      if (entry.disposed) { if (proxied) this.sources.release(entry.mediaId, true); return; }
      entry.proxy = !!input;
      entry.shared = true;
      input ??= await this.sources.acquire(entry.mediaId);
      if (entry.disposed) return;
      if (!input) { this.unavailable.set(entry.mediaId, { missing: true }); return; }
      if (entry.audio) entry.voice = new Voice(input, () => { if (this.latest) this.update(this.latest); }, failed);
      else entry.frames = new FrameCache(input, size, changed, failed);
    } catch (error) { if (!entry.disposed) this.fail(entry, error); }
  }

  private fail(entry: Entry, error: unknown) {
    entry.voice?.stop();
    this.unavailable.set(entry.mediaId, { missing: false, error: error instanceof Error ? error.message : translate('unknownError') });
    this.scheduleDraw();
  }

  /**
   * Whether a clip under the playhead has nothing to play yet, as after a seek while playing:
   * a video clip without its frame, or an audio clip without its sound decoded. The clock holds
   * still until they have, so the picture doesn't run ahead blank and the sound doesn't join late.
   */
  waiting() {
    if (!this.latest) return false;
    const { project, time } = this.latest;
    for (const track of project.tracks) {
      if (track.kind === 'text' || (track.kind === 'video' ? track.hidden : track.muted)) continue;
      for (const clip of track.clips) {
        if (time < clip.start || time >= clipEnd(clip) || project.media[clip.mediaId]?.importing || this.unavailable.has(clip.mediaId)) continue;
        const entry = this.entries.get(clip.id), target = Math.max(0, toSource(clip, time));
        if (track.kind === 'video') { if (!entry?.frames?.ready(target)) return true; }
        // Nothing sounds before the audio context starts, so there is nothing to wait for.
        else if (this.context && clipSpeed(clip) <= SPEED_PREVIEW_AUDIO_MAX && !entry?.voice?.ready(target, clip as AudioClip)) return true;
      }
    }
    return false;
  }

  /** Whether a video clip under the playhead has no picture at all to draw yet. */
  private blank(project: Project, time: number) {
    for (const track of project.tracks) {
      if (track.kind !== 'video' || track.hidden) continue;
      for (const clip of track.clips) {
        const media = project.media[clip.mediaId];
        if (time < clip.start || time >= clipEnd(clip) || !media?.video || media.importing || this.unavailable.has(clip.mediaId)) continue;
        const frames = this.entries.get(clip.id)?.frames, target = Math.max(0, toSource(clip, time));
        if (!frames || (!frames.frame(target, false) && !frames.ready(target))) return true;
      }
    }
    return false;
  }

  /** Turns preview copies of large sources on or off. Decoders reopen on the other file. */
  useProxies(on: boolean) {
    if (on === this.proxies) return;
    this.proxies = on;
    this.resize();
  }

  /** `mediaId`'s preview copy was made or removed: its clips reopen on whichever file there is now. */
  proxyChanged(mediaId: string) {
    for (const [id, entry] of this.entries) if (entry.mediaId === mediaId && entry.frames) this.release(id);
    this.sources.forgetProxy(mediaId);
    if (this.latest) this.update(this.latest);
  }

  /** The canvas changed size: decoders reopen at the new resolution. */
  resize() {
    for (const [id, entry] of this.entries) if (entry.frames) this.release(id);
    this.painted = false;
    if (this.latest) this.update(this.latest);
  }

  private scheduleDraw() {
    if (this.disposed || this.redraw) return;
    this.redraw = requestAnimationFrame(() => { this.redraw = 0; this.draw(); });
  }
  private draw() {
    if (this.disposed || !this.latest) return;
    const { project, time, playing, transparent } = this.latest;
    // Paused, a clip that is still loading would draw as a hole. Keep the last picture a moment instead.
    clearTimeout(this.holdTimer);
    if (!playing && this.painted && this.blank(project, time)) {
      this.holding ||= performance.now();
      const left = HOLD_MS - (performance.now() - this.holding);
      if (left > 0) { this.holdTimer = window.setTimeout(() => this.scheduleDraw(), left); return; }
    } else this.holding = 0;
    this.painted = true;
    const ctx = this.canvas.getContext('2d');
    if (ctx) renderFrame(project, time, ctx, (clip, sourceTime) => this.entries.get(clip.id)?.frames?.frame(sourceTime, playing) ?? null, transparent ? null : '#000');
    const problems = new Map<string, Unavailable>();
    for (const track of project.tracks) {
      if (track.kind === 'text' || (track.kind === 'video' ? track.hidden : track.muted)) continue;
      for (const clip of track.clips) {
        const problem = this.unavailable.get(clip.mediaId);
        if (problem && time >= clip.start && time < clipEnd(clip)) problems.set(clip.mediaId, problem);
      }
    }
    this.status(unavailableMessage(problems, project));
  }
  /**
   * The unkeyed colour of video clip `clipId` under output pixel (`x`, `y`) in the frame on
   * screen, or null when the clip isn't there or its frame hasn't decoded yet.
   */
  sample(clipId: string, x: number, y: number): string | null {
    if (!this.latest) return null;
    const { project, time, playing } = this.latest;
    const clip = findVideoClip(project, clipId);
    const video = clip && project.media[clip.mediaId]?.video;
    if (!clip || !video || time < clip.start || time >= clipEnd(clip)) return null;
    const point = sourcePoint(project, clip, x, y, time);
    const frame = point && this.entries.get(clipId)?.frames?.frame(toSource(clip, time), playing);
    if (!point || !frame) return null;
    // Preview frames are decoded smaller than the source.
    const size = imageSize(frame);
    return sampleColor(frame, point.x * size.width / video.width, point.y * size.height / video.height);
  }
  private release(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.disposed = true;
    entry.frames?.dispose();
    entry.voice?.dispose();
    if (entry.shared) this.sources.release(entry.mediaId, entry.proxy);
    this.entries.delete(id);
  }
  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.redraw);
    clearTimeout(this.holdTimer);
    for (const id of this.entries.keys()) this.release(id);
    this.sources.dispose();
    void this.context?.close();
  }
}
