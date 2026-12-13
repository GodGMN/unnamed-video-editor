import { t as translate } from '../i18n/core';
import type { SourceInfo } from './probe';

export interface ConvertOptions {
  /** Target short-side length in pixels; `null` keeps the source size. Never upscales. */
  shortSide: number | null;
  /** Target frame rate; `null` keeps the source rate. Never raises it. */
  fps: number | null;
}

export interface ConvertProgress {
  stage: 'load' | 'convert' | 'save';
  /** Seconds of source media converted so far. */
  mediaTime: number;
  /** Media seconds converted per wall-clock second. */
  speed: number;
}

export interface OutputSpec { width: number; height: number; fps: number }

export class OutOfMemoryError extends Error {
  /** Media time reached before the converter ran out of memory. */
  readonly at: number;
  constructor(at: number) {
    super(translate('theConverterRanOutOfMemory'));
    this.at = at;
  }
}

const even = (n: number) => Math.max(2, Math.round((Number.isFinite(n) ? n : 2) / 2) * 2);

export function outputSpec(src: SourceInfo, opts: ConvertOptions): OutputSpec {
  const short = Math.min(src.width, src.height);
  const scale = opts.shortSide && opts.shortSide < short ? opts.shortSide / short : 1;
  const validSrcFps = Number.isFinite(src.fps) && src.fps > 0 ? src.fps : 0;
  const validOptFps = opts.fps !== null && Number.isFinite(opts.fps) && opts.fps > 0 ? opts.fps : null;
  return {
    width: even(src.width * scale),
    height: even(src.height * scale),
    fps: validOptFps && (!validSrcFps || validOptFps < validSrcFps) ? validOptFps : validSrcFps,
  };
}

export const parseTime = (s: string) => {
  const m = /time=(-?)(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
  return m && !m[1] ? +m[2] * 3600 + +m[3] * 60 + +m[4] : null;
};

export function safeInputName(name: string): string {
  const cleaned = name.replace(/[/\\\0]+/g, '_').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'input';
}

export function buildFfmpegArgs(inputPath: string, src: SourceInfo, opts: ConvertOptions): string[] {
  const out = outputSpec(src, opts);
  const filters: string[] = [];
  if (out.width !== src.width || out.height !== src.height) {
    filters.push(`scale=${out.width}:${out.height}:flags=bicubic,setsar=1`);
  }
  if (out.fps > 0 && out.fps !== src.fps) filters.push(`fps=${out.fps}`);
  return [
    '-hide_banner', '-nostdin', '-stats_period', '0.5',
    '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?',
    ...(filters.length ? ['-vf', filters.join(',')] : []),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart',
    '/out.mp4',
  ];
}

export function isOutOfMemoryError(error: unknown, log = ''): boolean {
  return /memory|OOM|Aborted|out of bounds|Cannot allocate|ENOMEM/i.test(String(error))
    || /out of memory|Cannot allocate|ENOMEM/i.test(log);
}

export interface FFmpegRuntime {
  load(config: { coreURL: string; wasmURL: string }, options?: { signal?: AbortSignal }): Promise<unknown>;
  on(event: 'log', callback: (e: { message: string }) => void): void;
  off?(event: 'log', callback: (e: { message: string }) => void): void;
  createDir(path: string, options?: { signal?: AbortSignal }): Promise<unknown>;
  mount(fsType: unknown, options: { files: File[] }, mountPoint: string): Promise<unknown>;
  exec(args: string[], timeout?: number, options?: { signal?: AbortSignal }): Promise<number>;
  readFile(path: string, encoding?: string, options?: { signal?: AbortSignal }): Promise<Uint8Array | string>;
  terminate(): void;
}

export interface LoadedFFmpeg {
  ffmpeg: FFmpegRuntime;
  WORKERFS: unknown;
  coreURL: string;
  wasmURL: string;
}

/**
 * Loads ffmpeg.wasm modules (single-threaded core, so no cross-origin isolation needed).
 * The wrapper, core and 32 MB wasm are only fetched when this runs, keeping them out of the main bundle.
 */
async function loadFFmpegModules(): Promise<LoadedFFmpeg> {
  const [{ FFmpeg, FFFSType }, { default: coreURL }, { default: wasmURL }] = await Promise.all([
    import('@ffmpeg/ffmpeg'),
    import('@ffmpeg/core?url'),
    import('@ffmpeg/core/wasm?url'),
  ]);
  return { ffmpeg: new FFmpeg(), WORKERFS: FFFSType.WORKERFS, coreURL, wasmURL };
}

/** Converts any file ffmpeg can read to H.264 + AAC MP4. Rejects with an AbortError when `signal` aborts. */
export async function convertToMp4(
  file: File,
  src: SourceInfo,
  opts: ConvertOptions,
  onProgress: (p: ConvertProgress) => void,
  signal: AbortSignal,
): Promise<Blob> {
  return runConversion(file, src, opts, onProgress, signal, loadFFmpegModules);
}

/** Testable conversion runner wired to a fresh FFmpeg worker instance. */
export async function runConversion(
  file: File,
  src: SourceInfo,
  opts: ConvertOptions,
  onProgress: (p: ConvertProgress) => void,
  signal: AbortSignal,
  load: () => Promise<LoadedFFmpeg>,
): Promise<Blob> {
  signal.throwIfAborted();
  onProgress({ stage: 'load', mediaTime: 0, speed: 0 });
  const { ffmpeg, WORKERFS, coreURL, wasmURL } = await load();
  const abort = () => ffmpeg.terminate();
  signal.addEventListener('abort', abort, { once: true });

  let mediaTime = 0;
  let log = '';
  let t0 = performance.now();
  const hasDuration = Number.isFinite(src.duration) && src.duration > 0;
  const speedAt = (seconds: number) => {
    const elapsed = (performance.now() - t0) / 1000;
    return elapsed > 0 && seconds > 0 ? seconds / elapsed : 0;
  };
  const onLog = ({ message }: { message: string }) => {
    log = (log + message + '\n').slice(-4000);
    if (signal.aborted) return;
    const t = parseTime(message);
    if (t === null) return;
    mediaTime = hasDuration ? Math.min(t, src.duration) : t;
    onProgress({ stage: 'convert', mediaTime, speed: speedAt(mediaTime) });
  };

  try {
    signal.throwIfAborted();
    await ffmpeg.load({ coreURL, wasmURL }, { signal });
    signal.throwIfAborted();

    t0 = performance.now();
    ffmpeg.on('log', onLog);

    const inputName = safeInputName(file.name);
    const mountFile = inputName === file.name ? file : new File([file], inputName, { type: file.type });

    // WORKERFS reads the File lazily instead of copying it into the wasm heap.
    await ffmpeg.createDir('/in', { signal });
    await ffmpeg.mount(WORKERFS, { files: [mountFile] }, '/in');
    signal.throwIfAborted();
    onProgress({ stage: 'convert', mediaTime: 0, speed: 0 });

    const code = await ffmpeg.exec(buildFfmpegArgs(`/in/${inputName}`, src, opts), -1, { signal });
    signal.throwIfAborted();
    if (/out of memory|Cannot allocate|ENOMEM/i.test(log)) throw new OutOfMemoryError(mediaTime);
    if (code !== 0) {
      const lastLine = log.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
      throw new Error(lastLine || translate('ffmpegExitedWithCode', { value1: code }));
    }

    const doneTime = hasDuration ? src.duration : mediaTime;
    onProgress({ stage: 'save', mediaTime: doneTime, speed: speedAt(doneTime) });
    const data = await ffmpeg.readFile('/out.mp4', 'binary', { signal });
    signal.throwIfAborted();
    if (typeof data === 'string' || data.byteLength === 0) {
      throw new Error(translate('unexpectedTextOutputFromFfmpeg'));
    }
    return new Blob([data as Uint8Array<ArrayBuffer>], { type: 'video/mp4' });
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    if (e instanceof OutOfMemoryError) throw e;
    throw isOutOfMemoryError(e, log) ? new OutOfMemoryError(mediaTime) : e;
  } finally {
    ffmpeg.off?.('log', onLog);
    signal.removeEventListener('abort', abort);
    // Each job gets a fresh instance; terminating frees the wasm heap (often >1 GB after a large file).
    ffmpeg.terminate();
  }
}
