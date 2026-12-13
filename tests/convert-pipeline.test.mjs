import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OutOfMemoryError,
  buildFfmpegArgs,
  isOutOfMemoryError,
  outputSpec,
  parseTime,
  runConversion,
  safeInputName,
} from '../src/convert/convert.ts';
import { progressPercent } from '../src/convert/job.ts';

const hevc4k = {
  container: 'MOV',
  videoCodec: 'HEVC Main 10',
  width: 3840,
  height: 2160,
  fps: 59.94,
  duration: 120,
  hasAudio: true,
  decodable: false,
};

test('outputSpec downscales by short side, keeps even dimensions, and never upscales or raises fps', () => {
  assert.deepEqual(outputSpec(hevc4k, { shortSide: 1080, fps: 30 }), { width: 1920, height: 1080, fps: 30 });
  assert.deepEqual(outputSpec(hevc4k, { shortSide: 720, fps: 30 }), { width: 1280, height: 720, fps: 30 });
  assert.deepEqual(outputSpec(hevc4k, { shortSide: null, fps: null }), { width: 3840, height: 2160, fps: 59.94 });

  // Vertical iPhone HEVC 4K: short side is width (2160).
  const portrait = { ...hevc4k, width: 2160, height: 3840 };
  assert.deepEqual(outputSpec(portrait, { shortSide: 720, fps: 30 }), { width: 720, height: 1280, fps: 30 });

  // Smaller source must not upscale or boost fps.
  const small = { ...hevc4k, width: 640, height: 360, fps: 24 };
  assert.deepEqual(outputSpec(small, { shortSide: 1080, fps: 30 }), { width: 640, height: 360, fps: 24 });

  // Odd dimensions get rounded to even for H.264 yuv420p.
  const odd = { ...hevc4k, width: 1919, height: 1079, fps: 30 };
  assert.deepEqual(outputSpec(odd, { shortSide: null, fps: null }), { width: 1920, height: 1080, fps: 30 });
});

test('buildFfmpegArgs handles VFR/NaN fps, odd dimensions, setsar=1, and optional audio tracks', () => {
  const scaled = buildFfmpegArgs('/in/clip.mov', hevc4k, { shortSide: 720, fps: 30 });
  assert.ok(scaled.includes('-map'));
  assert.ok(scaled.includes('0:a:0?'), 'audio stream must be optional so video-only clips convert cleanly');
  assert.ok(scaled.includes('yuv420p'), '10-bit HEVC must convert to 8-bit yuv420p');
  assert.ok(scaled.includes('+faststart'));
  const vfIdx = scaled.indexOf('-vf');
  assert.notEqual(vfIdx, -1);
  assert.equal(scaled[vfIdx + 1], 'scale=1280:720:flags=bicubic,setsar=1,fps=30');

  // Regression: VFR/corrupt container with NaN or 0 fps must never emit fps=NaN or fps=0.
  const badFps = { ...hevc4k, width: 1920, height: 1080, fps: NaN };
  const badArgs = buildFfmpegArgs('/in/vfr.mkv', badFps, { shortSide: null, fps: null });
  assert.equal(badArgs.includes('-vf'), false, `unexpected -vf in ${badArgs.join(' ')}`);

  // When source fps is unknown (0) and user wants match-project fps=30, emit fps=30 cleanly.
  const zeroFps = { ...hevc4k, width: 1920, height: 1080, fps: 0 };
  const matchArgs = buildFfmpegArgs('/in/vfr.mkv', zeroFps, { shortSide: null, fps: 30 });
  assert.equal(matchArgs[matchArgs.indexOf('-vf') + 1], 'fps=30');
});

test('parseTime, safeInputName, isOutOfMemoryError, and progressPercent handle edge inputs', () => {
  assert.equal(parseTime('frame=120 fps=30 time=00:01:02.50 bitrate=1234kbits/s'), 62.5);
  assert.equal(parseTime('frame=0 time=-00:00:00.01'), null);
  assert.equal(parseTime('frame=0 time=N/A'), null);

  assert.equal(safeInputName('IMG_1234.MOV'), 'IMG_1234.MOV');
  assert.equal(safeInputName('nested/dir\\clip.mov'), 'nested_dir_clip.mov');
  assert.equal(safeInputName('..'), 'input');

  assert.equal(isOutOfMemoryError(new Error('RuntimeError: memory access out of bounds')), true);
  assert.equal(isOutOfMemoryError(new Error('exit 1'), 'Cannot allocate memory'), true);
  assert.equal(isOutOfMemoryError(new Error('Invalid data found')), false);

  assert.equal(progressPercent({ stage: 'load', mediaTime: 0, speed: 0 }, 10), 0);
  assert.equal(progressPercent({ stage: 'save', mediaTime: 10, speed: 1 }, 10), 100);
  assert.equal(progressPercent({ stage: 'convert', mediaTime: 5, speed: 1 }, 0), 0);
  assert.equal(progressPercent({ stage: 'convert', mediaTime: 5, speed: 1 }, NaN), 0);
  assert.equal(progressPercent({ stage: 'convert', mediaTime: 15, speed: 1 }, 10), 100);
});

function createMockFFmpeg(overrides = {}) {
  const listeners = new Set();
  const state = { terminated: 0, mountedName: null, execArgs: null, loadCalled: false };
  const ffmpeg = {
    async load(_cfg, opts) {
      state.loadCalled = true;
      if (overrides.load) return overrides.load(opts);
    },
    on(event, cb) { if (event === 'log') listeners.add(cb); },
    off(event, cb) { if (event === 'log') listeners.delete(cb); },
    async createDir() {},
    async mount(_fs, { files }) { state.mountedName = files[0].name; },
    async exec(args, _timeout, opts) {
      state.execArgs = args;
      if (overrides.exec) return overrides.exec(args, opts, (message) => listeners.forEach((cb) => cb({ message })));
      listeners.forEach((cb) => cb({ message: 'frame=30 time=00:00:01.00' }));
      return 0;
    },
    async readFile(path, enc, opts) {
      if (overrides.readFile) return overrides.readFile(path, enc, opts);
      return new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
    },
    terminate() {
      state.terminated++;
      overrides.onTerminate?.();
    },
  };
  return { ffmpeg, state, listeners, load: async () => ({ ffmpeg, WORKERFS: 'WORKERFS', coreURL: '/core.js', wasmURL: '/core.wasm' }) };
}

test('runConversion succeeds, emits monotonic finite progress, sanitizes filenames, and terminates worker', async () => {
  const mock = createMockFFmpeg();
  const events = [];
  const file = new File([new Uint8Array([1, 2, 3])], 'a/b.mov', { type: 'video/quicktime' });
  const blob = await runConversion(file, { ...hevc4k, duration: 2 }, { shortSide: 720, fps: 30 }, (p) => events.push(p), new AbortController().signal, mock.load);

  assert.equal(blob.type, 'video/mp4');
  assert.equal(blob.size, 8);
  assert.equal(mock.state.mountedName, 'a_b.mov');
  assert.ok(mock.state.execArgs.includes('/in/a_b.mov'));
  assert.equal(mock.state.terminated, 1);
  assert.equal(mock.listeners.size, 0, 'log listener must be detached in finally');
  assert.deepEqual(events.map((e) => e.stage), ['load', 'convert', 'convert', 'save']);
  assert.ok(events.every((e) => Number.isFinite(e.speed) && e.speed >= 0));
});

test('runConversion aborts cleanly before load, during WASM load, during exec, and during readFile', async () => {
  // 1. Pre-aborted signal must not load ffmpeg at all.
  const preCtl = new AbortController();
  preCtl.abort(new DOMException('Pre-aborted', 'AbortError'));
  const preMock = createMockFFmpeg();
  await assert.rejects(
    runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, () => {}, preCtl.signal, preMock.load),
    (e) => e.name === 'AbortError',
  );
  assert.equal(preMock.state.loadCalled, false);

  // 2. Abort while ffmpeg.load() is running must terminate the worker immediately and reject with AbortError.
  const loadCtl = new AbortController();
  let rejectLoad;
  const loadMock = createMockFFmpeg({
    load: () => new Promise((_, reject) => { rejectLoad = reject; }),
    onTerminate: () => rejectLoad?.(new Error('called FFmpeg.terminate()')),
  });
  const loadPromise = runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, () => {}, loadCtl.signal, loadMock.load);
  await new Promise((r) => setTimeout(r, 10));
  loadCtl.abort(new DOMException('Cancelled load', 'AbortError'));
  await assert.rejects(loadPromise, (e) => e.name === 'AbortError');
  assert.ok(loadMock.state.terminated >= 1);

  // 3. Abort during readFile('/out.mp4') must reject with AbortError (not ERROR_TERMINATED).
  const readCtl = new AbortController();
  let rejectRead;
  const readMock = createMockFFmpeg({
    readFile: () => new Promise((_, reject) => { rejectRead = reject; }),
    onTerminate: () => rejectRead?.(new Error('called FFmpeg.terminate()')),
  });
  const readPromise = runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, () => {}, readCtl.signal, readMock.load);
  await new Promise((r) => setTimeout(r, 10));
  readCtl.abort(new DOMException('Cancelled save', 'AbortError'));
  await assert.rejects(readPromise, (e) => e.name === 'AbortError');
  assert.ok(readMock.state.terminated >= 1);
});

test('runConversion maps WASM OOM, non-zero exit codes, and empty output to clear errors and terminates on load failure', async () => {
  // Load failure must still terminate worker.
  const failLoadMock = createMockFFmpeg({ load: async () => { throw new Error('wasm compile failed'); } });
  await assert.rejects(
    runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, () => {}, new AbortController().signal, failLoadMock.load),
    /wasm compile failed/,
  );
  assert.equal(failLoadMock.state.terminated, 1);

  // OOM reported in ffmpeg logs preserves the last mediaTime reached.
  const oomMock = createMockFFmpeg({
    exec: async (_args, _t, emit) => {
      emit('frame=100 time=00:00:42.50');
      emit('Error while decoding stream: Cannot allocate memory');
      return 1;
    },
  });
  await assert.rejects(
    runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, () => {}, new AbortController().signal, oomMock.load),
    (e) => e instanceof OutOfMemoryError && e.at === 42.5,
  );

  // Non-zero exit code surfaces last non-empty log line.
  const failMock = createMockFFmpeg({
    exec: async (_args, _t, emit) => {
      emit('Invalid data found when processing input');
      emit('   ');
      return 1;
    },
  });
  await assert.rejects(
    runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, () => {}, new AbortController().signal, failMock.load),
    /Invalid data found when processing input/,
  );

  // Empty output file must be rejected instead of returning a 0-byte Blob.
  const emptyMock = createMockFFmpeg({ readFile: async () => new Uint8Array(0) });
  await assert.rejects(
    runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, () => {}, new AbortController().signal, emptyMock.load),
  );
});

test('runConversion tracks mediaTime when source duration is unknown and ignores late logs after abort', async () => {
  // Unknown duration (0) must not clamp mediaTime to 0.
  const events = [];
  const noDurMock = createMockFFmpeg({
    exec: async (_args, _t, emit) => {
      emit('frame=60 time=00:00:02.50');
      return 0;
    },
  });
  await runConversion(new File(['x'], 'vfr.mkv'), { ...hevc4k, duration: 0 }, { shortSide: null, fps: null }, (p) => events.push(p), new AbortController().signal, noDurMock.load);
  assert.equal(events.find((e) => e.stage === 'convert' && e.mediaTime > 0)?.mediaTime, 2.5);
  assert.equal(events.at(-1)?.stage, 'save');
  assert.equal(events.at(-1)?.mediaTime, 2.5);

  // Buffered log emitted after abort must not invoke onProgress.
  const ctl = new AbortController();
  const lateEvents = [];
  let emitLog;
  let rejectExec;
  const abortMock = createMockFFmpeg({
    exec: (_args, _t, emit) => {
      emitLog = emit;
      return new Promise((_, reject) => { rejectExec = reject; });
    },
    onTerminate: () => rejectExec?.(new Error('called FFmpeg.terminate()')),
  });
  const p = runConversion(new File(['x'], 'a.mov'), hevc4k, { shortSide: null, fps: null }, (e) => lateEvents.push(e), ctl.signal, abortMock.load);
  await new Promise((r) => setTimeout(r, 10));
  const countBeforeAbort = lateEvents.length;
  ctl.abort(new DOMException('Cancelled', 'AbortError'));
  emitLog?.('frame=90 time=00:00:03.00');
  await assert.rejects(p, (e) => e.name === 'AbortError');
  assert.equal(lateEvents.length, countBeforeAbort, 'late logs after abort must not emit progress');
});
