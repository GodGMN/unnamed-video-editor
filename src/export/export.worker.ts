import { t as translate, setLocale } from '../i18n/core';
// Encodes frames and audio posted by `exportMp4` into an in-memory MP4 (H.264 + AAC).
// Messages are handled strictly in order; see protocol.ts for the shapes.

import {
  AudioSample,
  AudioSampleSource,
  BufferTarget,
  Mp4OutputFormat,
  Output,
  Quality,
  VideoSample,
  VideoSampleSource,
  canEncodeAudio,
  canEncodeVideo,
} from 'mediabunny';
import type {
  AacEncoderKind,
  EncodeSettings,
  ExportErrorCode,
  FromWorker,
  PlanarAudio,
  SupportQuery,
  ToWorker,
} from './protocol';

// The project compiles against the DOM lib, so describe just the worker scope we use.
const scope = self as unknown as {
  postMessage(msg: FromWorker, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent<ToWorker & { locale?: string }>) => void) | null;
  onmessageerror: (() => void) | null;
};

class WorkerError extends Error {
  readonly code: ExportErrorCode;
  constructor(code: ExportErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Bounds temporary planar copies per audio push, even at very low fps or during final flush. */
const MAX_AUDIO_CHUNK_SAMPLES = 48000;

interface Job {
  settings: EncodeSettings;
  output: Output<Mp4OutputFormat, BufferTarget>;
  video: VideoSampleSource;
  audio: { source: AudioSampleSource; data: PlanarAudio | null; written: number; total: number; closed: boolean } | null;
}

let job: Job | null = null;
let failed = false;
let queue = Promise.resolve();
let wasmAacRegistered = false;

const post = (msg: FromWorker, transfer: Transferable[] = []) => scope.postMessage(msg, transfer);

async function cancelJob() {
  const current = job;
  job = null;
  if (!current) return;
  if (current.audio) current.audio.data = null;
  await current.output.cancel().catch(() => {});
}

scope.onmessage = (e) => {
  const msg = e.data;
  if (msg.locale) setLocale(msg.locale);
  if (failed) {
    if (msg.type === 'frame') msg.frame.close();
    return;
  }
  queue = queue.then(() => {
    if (failed) {
      if (msg.type === 'frame') msg.frame.close();
      return;
    }
    return handle(msg);
  }).catch((err: unknown) => {
    failed = true;
    if (msg.type === 'frame') msg.frame.close();
    const code = err instanceof WorkerError ? err.code : 'encode-failed';
    post({ type: 'error', code, message: err instanceof Error ? err.message : String(err) });
    return cancelJob();
  });
};

scope.onmessageerror = () => {
  if (failed) return;
  failed = true;
  post({ type: 'error', code: 'encode-failed', message: translate('exportWorkerCrashed') });
  void cancelJob();
};

async function handle(msg: ToWorker) {
  switch (msg.type) {
    case 'probe': return post({ type: 'probe', report: await probe(msg.query) });
    case 'start': return start(msg.settings, msg.audio);
    case 'frame': return addFrame(msg.index, msg.frame);
    case 'finish': return finish();
  }
}

async function probe({ width, height, fps, audio }: SupportQuery) {
  const webCodecs = typeof VideoEncoder !== 'undefined';
  const h264 = webCodecs && await canEncodeVideo('avc', { width, height, frameRate: fps });
  const aac = audio ? await resolveAac(audio.sampleRate, audio.numberOfChannels) : await resolveAac(48000, 2);
  return { webCodecs, h264, aac };
}

/** Prefers the browser's AAC encoder and falls back to the WASM build of FFmpeg's. */
async function resolveAac(sampleRate: number, numberOfChannels: number): Promise<AacEncoderKind | null> {
  const opts = { sampleRate, numberOfChannels };
  if (!wasmAacRegistered && await canEncodeAudio('aac', opts)) return 'native';
  if (!wasmAacRegistered) {
    const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
    registerAacEncoder();
    wasmAacRegistered = true;
  }
  return await canEncodeAudio('aac', opts) ? 'wasm' : null;
}

async function start(settings: EncodeSettings, audio: PlanarAudio | null) {
  const { width, height, fps } = settings;
  if (typeof VideoEncoder === 'undefined') {
    throw new WorkerError('unsupported-video', translate('thisBrowserHasNoWebCodecsVideoEncoder'));
  }
  const videoQuality = new Quality(settings.videoQuality);
  post({ type: 'status', status: 'video-check' });
  if (!await canEncodeVideo('avc', { width, height, frameRate: fps, quality: videoQuality })) {
    throw new WorkerError('unsupported-video', translate('thisBrowserCanTEncodeH264At', { value1: width, value2: height }));
  }

  const audioTotal = audio
    ? Math.min(audio.channels[0]?.length ?? 0, Math.round(settings.frameCount / fps * audio.sampleRate))
    : 0;
  const activeAudio = audio && audioTotal > 0 ? audio : null;

  let aac: AacEncoderKind | null = null;
  if (activeAudio) {
    post({ type: 'status', status: 'audio-encoder' });
    aac = await resolveAac(activeAudio.sampleRate, activeAudio.channels.length);
    if (!aac) {
      throw new WorkerError('unsupported-audio',
        translate('thisBrowserCanTEncodeAACAtHzWith', { value1: activeAudio.sampleRate, value2: activeAudio.channels.length }));
    }
  }

  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new BufferTarget(),
  });
  const video = new VideoSampleSource({ codec: 'avc', quality: videoQuality, keyFrameInterval: 2 });
  output.addVideoTrack(video, { frameRate: fps });

  let audioJob: Job['audio'] = null;
  if (activeAudio) {
    const source = new AudioSampleSource({ codec: 'aac', quality: new Quality(settings.audioQuality) });
    output.addAudioTrack(source);
    // Audio past the end of the video is dropped.
    audioJob = { source, data: activeAudio, written: 0, total: audioTotal, closed: false };
  }

  post({ type: 'status', status: 'muxer' });
  await output.start();
  job = { settings, output, video, audio: audioJob };
  post({ type: 'ready', aac });
}

async function addFrame(index: number, frame: VideoFrame) {
  let sample: VideoSample | null = null;
  let fps: number;
  try {
    if (!job) throw new Error(translate('frameReceivedBeforeStart'));
    fps = job.settings.fps;
    sample = new VideoSample(frame, { timestamp: index / fps, duration: 1 / fps });
    await job.video.add(sample);
  } finally {
    sample?.close();
    frame.close();
  }
  // Keep audio in step with video so the muxer can interleave without buffering a whole track.
  await addAudioUntil((index + 1) / fps);
  post({ type: 'frame', index });
}

async function addAudioUntil(seconds: number) {
  const audio = job?.audio;
  if (!audio || !audio.data) return;
  const { data } = audio;
  const targetEnd = Math.min(audio.total, Math.round(seconds * data.sampleRate));
  while (audio.written < targetEnd) {
    const chunkEnd = Math.min(targetEnd, audio.written + MAX_AUDIO_CHUNK_SAMPLES);
    const length = chunkEnd - audio.written;
    const planes = new Float32Array(length * data.channels.length);
    data.channels.forEach((ch, i) => planes.set(ch.subarray(audio.written, chunkEnd), i * length));
    const sample = new AudioSample({
      data: planes,
      format: 'f32-planar',
      numberOfChannels: data.channels.length,
      sampleRate: data.sampleRate,
      timestamp: audio.written / data.sampleRate,
    });
    audio.written = chunkEnd;
    try {
      await audio.source.add(sample);
    } finally {
      sample.close();
    }
  }
  if (audio.written >= audio.total) {
    // Release raw PCM buffers before finalize() allocates the output MP4 buffer.
    audio.data = null;
    if (!audio.closed) {
      audio.closed = true;
      audio.source.close();
    }
  }
}

async function finish() {
  const current = job;
  if (!current) throw new Error(translate('finishReceivedBeforeStart'));
  await addAudioUntil(Infinity);
  current.video.close();
  if (current.audio) {
    current.audio.data = null;
    if (!current.audio.closed) {
      current.audio.closed = true;
      current.audio.source.close();
    }
  }
  post({ type: 'finalizing' });
  await current.output.finalize();
  const buffer = current.output.target.buffer;
  if (!buffer) throw new Error(translate('encodingFailed'));
  const mimeType = await current.output.getMimeType();
  job = null;
  post({ type: 'done', buffer, mimeType }, [buffer]);
}
