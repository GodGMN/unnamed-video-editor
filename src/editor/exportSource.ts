import { t as translate, getLocale } from '../i18n/core';
import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from 'mediabunny';
import type { ExportSource } from '../components/ExportDialog';
import { GAIN_MIN_DB, audioTracks, clipEnd, clipSpeed, dbToGain, toSource, videoTracks } from './model';
import type { Project, TimelineLayout } from './model';
import { audioCurveEnd, buildGainCurve, computeChunkCopy, hasDynamicAudioGain } from './exportTiming';
import { readMediaFile } from '../media/files';
import { AnimationReader, imageType, openAnimation } from '../media/animation';
import { renderFrame } from '../playback/compositor';
import { bufferStretch, stretches } from '../playback/stretch';
import type { RenderReply, RenderRequest } from './renderProtocol';
import type { ExportTrace } from '../export/trace';

export function exportSource(project: Project, layout: TimelineLayout): ExportSource {
  return {
    duration: layout.end,
    fps: project.output.fps,
    output: project.output,
    async prepare(width, height, sampleRate, signal, trace) {
      const p = structuredClone(project);
      const ids = new Set([
        ...videoTracks(p).filter((t) => !t.hidden).flatMap((t) => t.clips.map((c) => c.mediaId)),
        ...audioTracks(p).filter((t) => !t.muted).flatMap((t) => t.clips.filter((c) => !c.muted && c.gainDb > GAIN_MIN_DB).map((c) => c.mediaId)),
      ]);
      const importing = [...ids].find((id) => p.media[id]?.importing);
      if (importing) throw new Error(translate('stillImportingExportOnceItFinishes', { value1: p.media[importing].name }));
      const files: Record<string, File> = {};
      for (const [i, id] of [...ids].entries()) {
        signal.throwIfAborted();
        trace.step(translate('exportStepReadingFiles'), p.media[id]?.name ?? id, `${i + 1} / ${ids.size}`);
        const file = await readMediaFile(id);
        if (!file) throw new Error(translate('sourceFileIsMissingImportItBeforeExporting', { value1: p.media[id]?.name ?? id }));
        files[id] = file;
      }
      // Composite on the main thread so text uses the same loaded fonts as preview.
      trace.step(translate('exportStepLoadingFonts'));
      await document.fonts.load('700 72px Figtree');
      signal.throwIfAborted();
      const stills = new Map<string, ImageBitmap>();
      // One reader per clip, so overlapping clips of the same animation don't fight over its frame.
      const animations = new Map<string, AnimationReader>();
      const worker = new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module' });
      let pending: { resolve: (reply: RenderReply) => void; reject: (error: unknown) => void } | null = null;
      let workerError: Error | null = null;
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        worker.terminate();
        stills.forEach((image) => image.close());
        stills.clear();
        animations.forEach((reader) => reader.dispose());
        animations.clear();
        pending?.reject(signal.aborted ? signal.reason : new DOMException(translate('exportStopped2'), 'AbortError'));
        pending = null;
        signal.removeEventListener('abort', dispose);
      };
      signal.addEventListener('abort', dispose, { once: true });
      worker.onmessage = ({ data }: MessageEvent<RenderReply>) => {
        if (!pending) {
          if (data.type === 'frame') data.frames.forEach((f) => f.image.close());
          return;
        }
        const current = pending;
        pending = null;
        if (data.type === 'error') current.reject(new Error(data.message));
        else current.resolve(data);
      };
      const failWorker = (error: Error) => {
        workerError ??= error;
        const current = pending;
        pending = null;
        current?.reject(workerError);
      };
      worker.onerror = (e) => failWorker(new Error(e.message || translate('videoDecoderFailed')));
      worker.onmessageerror = () => failWorker(new Error(translate('videoDecoderFailed')));
      const request = (message: RenderRequest) => new Promise<RenderReply>((resolve, reject) => {
        signal.throwIfAborted();
        if (disposed) { reject(new DOMException(translate('exportStopped2'), 'AbortError')); return; }
        if (workerError) { reject(workerError); return; }
        pending = { resolve, reject };
        worker.postMessage({ ...message, locale: getLocale() });
      });
      try {
        trace.step(translate('exportStepStartingRenderer'));
        await request({ type: 'init', project: p, files });
        trace.step(translate('exportStepDecodingImages'));
        for (const track of videoTracks(p)) for (const clip of track.clips) {
          const media = p.media[clip.mediaId];
          if (track.hidden || !media?.animation) continue;
          const animation = await openAnimation(files[clip.mediaId], imageType(media.container));
          if (!animation) throw new Error(translate('cannotDecodeTheAnimationInThisBrowser', { value1: media.name }));
          if (signal.aborted) { animation.decoder.close(); signal.throwIfAborted(); }
          animations.set(clip.id, new AnimationReader(animation));
        }
        for (const id of ids) {
          if (!p.media[id]?.still || p.media[id].animation) continue;
          const image = await createImageBitmap(files[id]).catch(() => { throw new Error(translate('cannotDecodeTheImage', { value1: p.media[id].name })); });
          if (signal.aborted) { image.close(); signal.throwIfAborted(); }
          stills.set(id, image);
        }
        const audio = await mixdown(p, layout.end, files, sampleRate, signal, trace);
        trace.end();
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d')!;
        return {
          audio,
          async renderFrame({ time }) {
            const reply = await request({ type: 'frame', time });
            if (reply.type !== 'frame') throw new Error(translate('unexpectedDecoderReply'));
            try {
              signal.throwIfAborted();
              const images = new Map<string, CanvasImageSource>(reply.frames.map((f) => [f.clipId, f.image]));
              for (const [id, reader] of animations) {
                const clip = videoTracks(p).flatMap((t) => t.clips).find((c) => c.id === id)!;
                if (time >= clip.start && time < clipEnd(clip)) images.set(id, await reader.at(toSource(clip, time)));
              }
              renderFrame(p, time, ctx, (clip) => images.get(clip.id) ?? stills.get(clip.mediaId) ?? null);
              return canvas;
            } finally { reply.frames.forEach((f) => f.image.close()); }
          },
          dispose,
        };
      } catch (error) { dispose(); throw error; }
    },
  };
}

async function mixdown(p: Project, duration: number, files: Record<string, File>, sampleRate: number, signal: AbortSignal, trace: ExportTrace) {
  const clips = audioTracks(p).filter((t) => !t.muted).flatMap((t) => t.clips)
    .filter((c) => !c.muted && c.gainDb > GAIN_MIN_DB && clipEnd(c) > 0 && c.start < duration);
  if (!clips.length || duration <= 0) return null;
  const ctx = new OfflineAudioContext(2, Math.max(1, Math.ceil(duration * sampleRate)), sampleRate);
  for (const clip of clips) {
    signal.throwIfAborted();
    const start = Math.max(0, clip.start), end = Math.min(duration, clipEnd(clip));
    const span = end - start;
    if (span <= 0) continue;
    const name = p.media[clip.mediaId]?.name ?? clip.mediaId;
    trace.step(translate('exportStepDecodingAudio'), name);
    const input = new Input({ source: new BlobSource(files[clip.mediaId]), formats: ALL_FORMATS });
    try {
      const track = await input.getPrimaryAudioTrack();
      if (!track || !await track.canDecode()) throw new Error(translate('cannotDecodeAudioFromConvertItToMP4First', { value1: p.media[clip.mediaId]?.name }));
      const sourceStart = toSource(clip, start), sourceEnd = toSource(clip, end);
      if (sourceEnd <= sourceStart) continue;
      const length = `${Math.round(sourceEnd - sourceStart)} s`;
      trace.progress(`0 / ${length}`);
      // Copy the decoded chunks into one buffer per clip: a source node per chunk (thousands for a long clip)
      // makes the offline render crawl, since it visits every scheduled node on each 128-sample block.
      let joined: AudioBuffer | null = null;
      for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(sourceStart, sourceEnd)) {
        signal.throwIfAborted();
        const to = Math.min(sourceEnd, timestamp + buffer.duration);
        trace.progress(`${Math.round(Math.max(0, to - sourceStart))} / ${length}`);
        const rate = joined?.sampleRate ?? buffer.sampleRate;
        joined ??= new AudioBuffer({ length: Math.max(1, Math.ceil((sourceEnd - sourceStart) * rate)), numberOfChannels: buffer.numberOfChannels, sampleRate: rate });
        const copy = computeChunkCopy(sourceStart, sourceEnd, timestamp, buffer.duration, buffer.length, joined.length, rate);
        if (!copy) continue;
        for (let ch = 0; ch < joined.numberOfChannels; ch++) {
          const data = buffer.getChannelData(Math.min(ch, buffer.numberOfChannels - 1));
          joined.copyToChannel(data.subarray(copy.skip, copy.skip + copy.samples), ch, copy.offset);
        }
      }
      if (!joined) continue;
      const gain = ctx.createGain();
      const dynamic = hasDynamicAudioGain(p, clip);
      if (dynamic) {
        // Web Audio interpolates gain values between these 1 ms control points.
        gain.gain.setValueCurveAtTime(buildGainCurve(p, clip, start, end, sampleRate), start, span);
      } else {
        gain.gain.setValueAtTime(dbToGain(clip.gainDb), start);
      }
      gain.connect(ctx.destination);
      if (stretches(clip)) {
        const node = await bufferStretch(ctx);
        signal.throwIfAborted();
        const resampledInput = await resampled(joined, sampleRate, signal);
        signal.throwIfAborted();
        await node.addBuffers(Array.from({ length: resampledInput.numberOfChannels }, (_, ch) => resampledInput.getChannelData(ch)));
        // The buffer holds just this clip's audio, so the node reads silence before and after it.
        await node.schedule({ output: start, active: true, input: 0, rate: clipSpeed(clip) });
        // Its analysis window still rings briefly past both ends; keep that out of the neighbours.
        if (start > 0) gain.gain.setValueAtTime(0, 0);
        gain.gain.setValueAtTime(0, dynamic ? audioCurveEnd(start, span) : end);
        node.connect(gain);
      } else {
        const source = ctx.createBufferSource();
        // Without keep pitch, the changed rate shifts pitch like tape.
        source.buffer = joined; source.playbackRate.value = clipSpeed(clip); source.connect(gain);
        source.start(start, 0, sourceEnd - sourceStart);
      }
    } finally { input.dispose(); }
  }
  signal.throwIfAborted();
  trace.step(translate('exportStepRenderingMix'), '', '0%');
  watchRendering(ctx, duration, signal, (fraction) => trace.progress(`${Math.round(fraction * 100)}%`));
  const result = await abortable(ctx.startRendering(), signal);
  signal.throwIfAborted();
  return result;
}

/** `buffer` at `rate`, downmixed to stereo if wider so the stereo stretcher keeps centre/surround channels. */
async function resampled(buffer: AudioBuffer, rate: number, signal: AbortSignal): Promise<AudioBuffer> {
  const channels = Math.min(2, buffer.numberOfChannels);
  if (buffer.sampleRate === rate && buffer.numberOfChannels === channels) return buffer;
  const ctx = new OfflineAudioContext(channels, Math.max(1, Math.ceil(buffer.duration * rate)), rate);
  const source = ctx.createBufferSource();
  source.buffer = buffer; source.connect(ctx.destination); source.start();
  return abortable(ctx.startRendering(), signal);
}

/** Rejects with `signal.reason` immediately on abort so a cancelled offline render does not block cleanup. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** Pauses the offline render every few seconds of audio to report how far it got. */
function watchRendering(ctx: OfflineAudioContext, duration: number, signal: AbortSignal, onProgress: (fraction: number) => void) {
  // Not every browser can suspend an offline context; the step just shows no percentage there.
  if (typeof ctx.suspend !== 'function') return;
  const every = Math.max(5, duration / 50);
  for (let at = every; at < duration; at += every) {
    ctx.suspend(at).then(() => {
      if (signal.aborted) return;
      onProgress(at / duration);
      return ctx.resume();
    }).catch(() => {});
  }
}
