import { t as translate } from '../i18n/core';
import { AudioBufferSink } from 'mediabunny';
import type { Input, WrappedAudioBuffer } from 'mediabunny';
import { clipSpeed } from '../editor/model';
import type { AudioClip } from '../editor/model';
import { liveStretch, pitchCorrection, stretches } from './stretch';
import type { StretchNode } from './stretch';

/** Seconds of sound queued on the audio clock ahead of the playhead while playing. */
const AHEAD = 1;
/** Seconds decoded past a paused playhead, so play starts with sound already in hand. */
const PREROLL = 0.5;
/** Decoded packets are joined into pieces about this long: fewer nodes to schedule and fewer seams. */
const PIECE = 0.2;
/** Seconds the sound may stray from the playhead before it is scheduled again from there. */
const RESYNC = 0.08;
/** Seconds of sound kept behind the playhead, so a small step back needs no new decode. */
const KEEP = 0.25;
/** Milliseconds between decoder restarts while a paused playhead is dragged around. */
const RESTART_GAP = 80;

/** Joins consecutive decoded buffers into one. */
function join(parts: WrappedAudioBuffer[]): WrappedAudioBuffer {
  if (parts.length === 1) return parts[0];
  const { numberOfChannels, sampleRate } = parts[0].buffer;
  const length = parts.reduce((n, p) => n + p.buffer.length, 0);
  const buffer = new AudioBuffer({ numberOfChannels, sampleRate, length });
  for (let channel = 0; channel < numberOfChannels; channel++) {
    const data = buffer.getChannelData(channel);
    let offset = 0;
    for (const part of parts) { data.set(part.buffer.getChannelData(channel), offset); offset += part.buffer.length; }
  }
  return { buffer, timestamp: parts[0].timestamp, duration: length / sampleRate };
}

/**
 * The sound of one audio clip. It decodes a short stretch around the playhead and, while playing,
 * queues it on the audio clock, so starting and seeking need no media element to load or seek.
 * Times are in source seconds unless they say otherwise.
 */
export class Voice {
  private sink: Promise<AudioBufferSink>;
  /** Decoded sound from `from` to `decodedTo`, in order. */
  private pieces: WrappedAudioBuffer[] = [];
  private from = 0;
  private decodedTo = 0;
  /** The decoder runs until it reaches this. */
  private want = 0;
  private started = false;
  private ended = false;
  private generation = 0;
  private wake: (() => void) | null = null;
  private restarted = -Infinity;
  private timer = 0;
  private pending = 0;
  private nodes = new Set<AudioBufferSourceNode>();
  private queued = new Set<WrappedAudioBuffer>();
  /** While playing: source time `source` sounds at audio-clock time `context`. */
  private anchor: { context: number; source: number } | null = null;
  private gain: GainNode | null = null;
  /** Pitch-corrects the clip while it plays at a changed speed; loads on first use. */
  private stretch: StretchNode | 'loading' | 'failed' | null = null;
  /** Seconds the stretcher delays the sound by. */
  private latency = 0;
  /** The correction the stretcher applies, or null while the sound goes straight to `gain`. */
  private semitones: number | null = null;
  private speed = 1;
  private until = Infinity;
  private disposed = false;

  /** `refresh` asks for another `sync` once something it waited on has loaded. */
  constructor(input: Input, private refresh: () => void, private failed: (error: unknown) => void) {
    this.sink = input.getPrimaryAudioTrack().then(async (track) => {
      if (!track || !await track.canDecode()) throw new Error(translate('thisFileCouldNotBeDecoded'));
      return new AudioBufferSink(track);
    });
    // The decoder loop reports a failure; avoid an unhandled rejection before it first runs.
    void this.sink.catch(() => undefined);
  }

  /**
   * Follows the playhead at source time `time`. Paused, it only keeps sound decoded there. Playing,
   * it keeps the audio clock fed at `level`. Without a `context` nothing can sound yet.
   */
  sync(context: AudioContext | null, clip: AudioClip, time: number, playing: boolean, level: number) {
    if (this.disposed) return;
    const speed = clipSpeed(clip);
    if (speed !== this.speed) { this.speed = speed; this.silence(); }
    this.until = clip.outS;
    this.want = Math.min(this.until, time + (playing ? AHEAD : PREROLL) * speed);
    // A decoder already heading for this position catches up faster than a new one would.
    if (!this.started || time < this.from - 1e-3 || (!this.ended && time > this.decodedTo + speed)) {
      this.silence();
      this.seek(time, playing);
    }
    this.wake?.();
    while (this.pieces.length > 1 && this.pieces[0].timestamp + this.pieces[0].duration < time - KEEP * speed) {
      this.queued.delete(this.pieces.shift()!);
      this.from = this.pieces[0].timestamp;
    }
    if (!context) return;
    if (!this.gain) {
      this.gain = context.createGain();
      this.gain.gain.value = 0;
      this.gain.connect(context.destination);
    }
    this.route(context, clip, speed);
    this.gain.gain.setTargetAtTime(level, context.currentTime, 0.01);
    if (!playing || this.loading(clip)) { this.silence(); return; }
    const now = context.currentTime;
    if (this.anchor && Math.abs(this.anchor.context + (time - this.anchor.source) / speed - now) > RESYNC) this.silence();
    this.anchor ??= { context: now, source: time };
    for (const piece of this.pieces) if (!this.queued.has(piece)) this.queue(context, piece);
  }

  /** Whether playback at `time` would sound right away, or has nothing to wait for. */
  ready(time: number, clip: AudioClip) {
    if (this.loading(clip)) return false;
    return this.started && time >= this.from - 1e-3 && (time < this.decodedTo || this.ended || time >= this.until);
  }

  /** Stops the sound; what is decoded stays for the next start. */
  stop() { this.silence(); }

  private loading(clip: AudioClip) { return stretches(clip) && (this.stretch === null || this.stretch === 'loading'); }

  /** Restarts the decoder at `time`: at once when playing, otherwise no more often than `RESTART_GAP`. */
  private seek(time: number, immediate: boolean) {
    this.pending = time;
    const wait = immediate ? 0 : RESTART_GAP - (performance.now() - this.restarted);
    if (wait <= 0) { clearTimeout(this.timer); this.timer = 0; this.restart(time); }
    else if (!this.timer) this.timer = window.setTimeout(() => { this.timer = 0; if (!this.disposed) this.restart(this.pending); }, wait);
  }

  private restart(time: number) {
    this.generation++;
    this.silence();
    this.pieces = [];
    this.from = this.decodedTo = time;
    this.started = true;
    this.ended = false;
    this.restarted = performance.now();
    this.wake?.();
    void this.decode(this.generation, time);
  }

  private async decode(generation: number, from: number) {
    const live = () => !this.disposed && generation === this.generation;
    try {
      const sink = await this.sink;
      if (!live()) return;
      const iterator = sink.buffers(from);
      try {
        let parts: WrappedAudioBuffer[] = [];
        const flush = () => {
          if (!parts.length) return;
          const piece = join(parts);
          parts = [];
          this.pieces.push(piece);
          this.decodedTo = piece.timestamp + piece.duration;
        };
        // Once it has enough it rests until a whole piece is missing, so pieces stay whole while playing.
        let filling = true;
        while (live()) {
          if (this.decodedTo >= this.want) filling = false;
          // The clip's last stretch is shorter than a piece and still has to be decoded: playback waits for it.
          else if (this.decodedTo < this.want - PIECE * this.speed || this.want >= this.until) filling = true;
          if (!filling) {
            await new Promise<void>((resolve) => { this.wake = resolve; });
            continue;
          }
          const result = await iterator.next();
          if (!live()) break;
          if (result.done) { flush(); this.ended = true; break; }
          const next = result.value, last = parts.at(-1);
          // A gap or a change of format starts a new piece.
          if (last && (Math.abs(last.timestamp + last.duration - next.timestamp) > 1e-3
            || last.buffer.sampleRate !== next.buffer.sampleRate || last.buffer.numberOfChannels !== next.buffer.numberOfChannels)) flush();
          parts.push(next);
          const end = next.timestamp + next.duration;
          if (end - parts[0].timestamp >= PIECE || end >= this.want) flush();
        }
      } finally { void iterator.return().catch(() => undefined); }
    } catch (error) {
      if (live()) { this.ended = true; this.failed(error); }
    }
  }

  /** Puts one decoded piece on the audio clock, skipping whatever part of it is already past. */
  private queue(context: AudioContext, piece: WrappedAudioBuffer) {
    this.queued.add(piece);
    const now = context.currentTime;
    // The stretcher's sound comes out late, so its input runs that far ahead.
    let when = this.anchor!.context + (piece.timestamp - this.anchor!.source) / this.speed - (this.semitones === null ? 0 : this.latency);
    let offset = 0;
    if (when < now) { offset = (now - when) * this.speed; when = now; }
    const length = Math.min(piece.duration, this.until - piece.timestamp) - offset;
    if (length <= 0) return;
    const node = context.createBufferSource();
    node.buffer = piece.buffer;
    node.playbackRate.value = this.speed;
    node.connect(this.semitones !== null ? this.stretch as StretchNode : this.gain!);
    node.onended = () => { node.disconnect(); this.nodes.delete(node); };
    node.start(when, offset, length);
    this.nodes.add(node);
  }

  /**
   * Plays at the clip's speed, which shifts the pitch. Keeping pitch, the sound goes through the
   * stretcher, which shifts it back. The clip stays silent for the moment the stretcher takes to load.
   */
  private route(context: AudioContext, clip: AudioClip, speed: number) {
    const wanted = stretches(clip);
    if (wanted && !this.stretch) {
      this.stretch = 'loading';
      void liveStretch(context).then(async (node) => {
        this.latency = await node.latency();
        if (this.disposed) return;
        node.connect(this.gain!);
        this.stretch = node;
        this.refresh();
      }, () => { this.stretch = 'failed'; if (!this.disposed) this.refresh(); });
    }
    const node = wanted && this.stretch && typeof this.stretch !== 'string' ? this.stretch : null;
    const semitones = node ? pitchCorrection(speed) : null;
    if (semitones === this.semitones) return;
    this.silence();
    if (node) void node.schedule({ output: context.currentTime, active: true, semitones: semitones! });
    this.semitones = semitones;
  }

  /** Takes everything off the audio clock. The next playing `sync` queues it again from the playhead. */
  private silence() {
    for (const node of this.nodes) { node.onended = null; node.stop(); node.disconnect(); }
    this.nodes.clear();
    this.queued.clear();
    this.anchor = null;
  }

  dispose() {
    this.disposed = true;
    this.generation++;
    clearTimeout(this.timer);
    this.silence();
    this.wake?.();
    this.pieces = [];
    this.gain?.disconnect();
    if (this.stretch && typeof this.stretch !== 'string') this.stretch.disconnect();
  }
}
