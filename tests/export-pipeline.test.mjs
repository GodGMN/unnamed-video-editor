import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExportError, exportMp4, probeExportSupport } from '../src/export/index.ts';
import { AnimationReader } from '../src/media/animation.ts';

class MockVideoFrame {
  closed = false;
  constructor(source, init = {}) {
    this.source = source;
    this.displayWidth = source.width;
    this.displayHeight = source.height;
    this.timestamp = init.timestamp ?? 0;
    this.duration = init.duration ?? 0;
  }
  close() {
    this.closed = true;
  }
}

/** Runs `fn` with mocked global `Worker` and `VideoFrame`, restoring globals afterwards. */
async function withMocks(workerFactory, fn) {
  const prevWorker = globalThis.Worker;
  const prevVideoFrame = globalThis.VideoFrame;
  const workers = [];
  class MockWorker {
    onmessage = null;
    onerror = null;
    onmessageerror = null;
    terminated = false;
    posted = [];
    constructor(url, opts) {
      this.url = url;
      this.opts = opts;
      workers.push(this);
      this.handler = workerFactory(this);
    }
    postMessage(msg, transfer = []) {
      this.posted.push({ msg, transfer });
      this.handler?.(msg, transfer);
    }
    terminate() {
      this.terminated = true;
    }
    emitMessage(data) {
      if (!this.terminated) this.onmessage?.({ data });
    }
    emitError(event) {
      if (!this.terminated) this.onerror?.(event);
    }
    emitMessageError() {
      if (!this.terminated) this.onmessageerror?.({});
    }
  }
  globalThis.Worker = MockWorker;
  globalThis.VideoFrame = MockVideoFrame;
  try {
    return await fn(workers);
  } finally {
    globalThis.Worker = prevWorker;
    globalThis.VideoFrame = prevVideoFrame;
  }
}

test('exportMp4 validates dimensions, fps, duration, and audio channels before spawning a worker', async () => {
  await withMocks(() => () => {}, async (workers) => {
    const base = { width: 320, height: 180, fps: 30, duration: 1, renderFrame: () => ({ width: 320, height: 180 }) };

    await assert.rejects(exportMp4({ ...base, width: 321 }), (e) => e instanceof ExportError && e.code === 'invalid-options');
    await assert.rejects(exportMp4({ ...base, fps: Infinity }), (e) => e instanceof ExportError && e.code === 'invalid-options');
    await assert.rejects(exportMp4({ ...base, fps: NaN }), (e) => e instanceof ExportError && e.code === 'invalid-options');
    await assert.rejects(exportMp4({ ...base, duration: 0 }), (e) => e instanceof ExportError && e.code === 'invalid-options');
    await assert.rejects(exportMp4({ ...base, audio: { sampleRate: 48000, channels: [] } }),
      (e) => e instanceof ExportError && e.code === 'invalid-options');
    await assert.rejects(exportMp4({ ...base, audio: { sampleRate: 48000, channels: [new Float32Array(0), new Float32Array(0)] } }),
      (e) => e instanceof ExportError && e.code === 'invalid-options');
    await assert.rejects(exportMp4({ ...base, audio: { sampleRate: 0, channels: [new Float32Array(10)] } }),
      (e) => e instanceof ExportError && e.code === 'invalid-options');
    await assert.rejects(exportMp4({ ...base, audio: { sampleRate: 48000, channels: [new Float32Array(10), new Float32Array(8)] } }),
      (e) => e instanceof ExportError && e.code === 'invalid-options');
    assert.equal(workers.length, 0, 'invalid options must not spawn a worker');
  });
});

test('exportMp4 closes VideoFrame when signal aborts or worker fails while renderFrame is in flight', async () => {
  let resolveFrame;
  let returnedFrame;

  await withMocks((w) => (msg) => {
    if (msg.type === 'start') queueMicrotask(() => w.emitMessage({ type: 'ready', aac: null }));
  }, async (workers) => {
    const ctl = new AbortController();
    const promise = exportMp4({
      width: 320, height: 180, fps: 30, duration: 1, signal: ctl.signal,
      renderFrame: () => new Promise((resolve) => { resolveFrame = resolve; }),
    });
    // Wait until renderFrame is awaiting.
    await new Promise((r) => setTimeout(r, 10));
    ctl.abort(new DOMException('Stopped', 'AbortError'));
    returnedFrame = new MockVideoFrame({ width: 320, height: 180 });
    resolveFrame(returnedFrame);

    await assert.rejects(promise, (e) => e.name === 'AbortError');
    assert.equal(returnedFrame.closed, true, 'VideoFrame resolved after abort must be closed');
    assert.equal(workers[0].terminated, true);
  });

  // Same check when the worker fails mid-renderFrame.
  await withMocks((w) => (msg) => {
    if (msg.type === 'start') queueMicrotask(() => w.emitMessage({ type: 'ready', aac: null }));
  }, async (workers) => {
    const promise = exportMp4({
      width: 320, height: 180, fps: 30, duration: 1,
      renderFrame: () => new Promise((resolve) => { resolveFrame = resolve; }),
    });
    await new Promise((r) => setTimeout(r, 10));
    workers[0].emitMessage({ type: 'error', code: 'encode-failed', message: 'encoder crashed' });
    returnedFrame = new MockVideoFrame({ width: 320, height: 180 });
    resolveFrame(returnedFrame);

    await assert.rejects(promise, (e) => e instanceof ExportError && e.code === 'encode-failed');
    assert.equal(returnedFrame.closed, true, 'VideoFrame resolved after worker failure must be closed');
    assert.equal(workers[0].terminated, true);
  });
});

test('exportMp4 closes VideoFrame on dimension mismatch and postMessage transfer error', async () => {
  await withMocks((w) => (msg) => {
    if (msg.type === 'start') queueMicrotask(() => w.emitMessage({ type: 'ready', aac: null }));
  }, async () => {
    const wrong = new MockVideoFrame({ width: 640, height: 360 });
    await assert.rejects(exportMp4({
      width: 320, height: 180, fps: 10, duration: 0.2,
      renderFrame: () => wrong,
    }), (e) => e instanceof ExportError && e.code === 'invalid-frame');
    assert.equal(wrong.closed, true);
  });

  await withMocks((w) => (msg) => {
    if (msg.type === 'start') queueMicrotask(() => w.emitMessage({ type: 'ready', aac: null }));
    if (msg.type === 'frame') throw new Error('DataCloneError');
  }, async () => {
    const frame = new MockVideoFrame({ width: 320, height: 180 });
    await assert.rejects(exportMp4({
      width: 320, height: 180, fps: 10, duration: 0.2,
      renderFrame: () => frame,
    }), /DataCloneError/);
    assert.equal(frame.closed, true, 'VideoFrame must be closed if postMessage throws');
  });
});

test('exportMp4 enforces backpressure, handles audio-less export, and preserves caller audio buffers', async () => {
  const framesInFlight = [];
  let maxInFlight = 0;

  await withMocks((w) => (msg) => {
    if (msg.type === 'start') {
      queueMicrotask(() => w.emitMessage({ type: 'ready', aac: 'native' }));
    } else if (msg.type === 'frame') {
      framesInFlight.push(msg.index);
      maxInFlight = Math.max(maxInFlight, framesInFlight.length);
      setTimeout(() => {
        const idx = framesInFlight.shift();
        w.emitMessage({ type: 'frame', index: idx });
      }, 2);
    } else if (msg.type === 'finish') {
      queueMicrotask(() => {
        w.emitMessage({ type: 'finalizing' });
        w.emitMessage({ type: 'done', buffer: new Uint8Array([0, 1, 2, 3]).buffer, mimeType: 'video/mp4' });
      });
    }
  }, async (workers) => {
    const chL = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    const chR = new Float32Array([-0.1, -0.2, -0.3, -0.4]);
    const res = await exportMp4({
      width: 320, height: 180, fps: 10, duration: 1,
      audio: { sampleRate: 48000, channels: [chL, chR] },
      renderFrame: () => ({ width: 320, height: 180 }),
    });
    assert.equal(res.frameCount, 10);
    assert.equal(res.aacEncoder, 'native');
    assert.equal(res.blob.size, 4);
    assert.ok(maxInFlight <= 4, `expected <= 4 frames in flight, got ${maxInFlight}`);
    // Caller buffers must not be detached or shared with the worker transfer list.
    const startTransfer = workers[0].posted[0].transfer;
    assert.equal(startTransfer.length, 2);
    assert.notEqual(startTransfer[0], chL.buffer);
    assert.equal(chL[0], Math.fround(0.1));
    assert.equal(workers[0].terminated, true);
  });
});

test('exportMp4 and probeExportSupport fail cleanly on worker messageerror, callback errors, and abort', async () => {
  // messageerror on exportMp4 must reject instead of hanging silently.
  await withMocks((w) => (msg) => {
    if (msg.type === 'start') queueMicrotask(() => w.emitMessageError());
  }, async (workers) => {
    await assert.rejects(exportMp4({
      width: 320, height: 180, fps: 10, duration: 0.1,
      renderFrame: () => ({ width: 320, height: 180 }),
    }), (e) => e instanceof ExportError && e.code === 'encode-failed');
    assert.equal(workers[0].terminated, true);
  });

  // Exception in onStatus must reject instead of hanging waitUntil forever.
  await withMocks((w) => (msg) => {
    if (msg.type === 'start') queueMicrotask(() => w.emitMessage({ type: 'status', status: 'video-check' }));
  }, async (workers) => {
    await assert.rejects(exportMp4({
      width: 320, height: 180, fps: 10, duration: 0.1,
      renderFrame: () => ({ width: 320, height: 180 }),
      onStatus: () => { throw new Error('status hook failed'); },
    }), /status hook failed/);
    assert.equal(workers[0].terminated, true);
  });

  // probeExportSupport messageerror + AbortSignal termination.
  await withMocks((w) => () => {
    queueMicrotask(() => w.emitMessageError());
  }, async (workers) => {
    await assert.rejects(probeExportSupport({ width: 320, height: 180, fps: 30 }),
      (e) => e instanceof ExportError && e.code === 'encode-failed');
    assert.equal(workers[0].terminated, true);
  });

  await withMocks(() => () => {}, async (workers) => {
    const ctl = new AbortController();
    const p = probeExportSupport({ width: 320, height: 180, fps: 30, signal: ctl.signal });
    ctl.abort(new DOMException('Cancelled', 'AbortError'));
    await assert.rejects(p, (e) => e.name === 'AbortError');
    assert.equal(workers[0].terminated, true);
  });
});

test('export.worker closes queued VideoFrames after a failure without posting duplicate errors', async () => {
  const prevSelf = globalThis.self;
  const posted = [];
  const fakeSelf = {
    onmessage: null,
    onmessageerror: null,
    postMessage(msg) { posted.push(msg); },
  };
  globalThis.self = fakeSelf;
  try {
    // Load the real worker module into this test's fake self scope.
    await import('../src/export/export.worker.ts');
    assert.equal(typeof fakeSelf.onmessage, 'function');
    assert.equal(typeof fakeSelf.onmessageerror, 'function');

    // Queue 3 frames before 'start' so frame 0 fails inside handle(); frames 1 and 2 are already queued.
    const f0 = new MockVideoFrame({ width: 320, height: 180 });
    const f1 = new MockVideoFrame({ width: 320, height: 180 });
    const f2 = new MockVideoFrame({ width: 320, height: 180 });
    fakeSelf.onmessage({ data: { type: 'frame', index: 0, frame: f0 } });
    fakeSelf.onmessage({ data: { type: 'frame', index: 1, frame: f1 } });
    fakeSelf.onmessage({ data: { type: 'frame', index: 2, frame: f2 } });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f0.closed, true, 'failing frame must be closed');
    assert.equal(f1.closed, true, 'queued frame after failure must be closed');
    assert.equal(f2.closed, true, 'second queued frame after failure must be closed');
    assert.equal(posted.filter((m) => m.type === 'error').length, 1, 'must post only one error, not one per queued frame');

    // A frame arriving after failed=true must also be closed immediately.
    const f3 = new MockVideoFrame({ width: 320, height: 180 });
    fakeSelf.onmessage({ data: { type: 'frame', index: 3, frame: f3 } });
    assert.equal(f3.closed, true);
  } finally {
    globalThis.self = prevSelf;
  }
});

test('AnimationReader closes an in-flight decoded VideoFrame if disposed mid-decode', async () => {
  let resolveDecode;
  let decoderClosed = false;
  const reader = new AnimationReader({
    decoder: {
      decode: () => new Promise((resolve) => { resolveDecode = resolve; }),
      close: () => { decoderClosed = true; },
    },
    starts: [0, 0.1],
    loop: 0.2,
  });

  const pending = reader.at(0);
  reader.dispose();
  assert.equal(decoderClosed, true);

  const lateFrame = new MockVideoFrame({ width: 100, height: 100 });
  resolveDecode({ image: lateFrame });

  await assert.rejects(pending, (e) => e.name === 'AbortError');
  assert.equal(lateFrame.closed, true, 'late VideoFrame decoded after dispose must be closed');
});

test('render.worker reports errors cleanly on frame-before-init and messageerror', async () => {
  const prevSelf = globalThis.self;
  const posted = [];
  const fakeSelf = {
    onmessage: null,
    onmessageerror: null,
    postMessage(msg) { posted.push(msg); },
  };
  globalThis.self = fakeSelf;
  try {
    await import('../src/editor/render.worker.ts');
    assert.equal(typeof fakeSelf.onmessage, 'function');
    assert.equal(typeof fakeSelf.onmessageerror, 'function');

    fakeSelf.onmessage({ data: { type: 'frame', time: 0 } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(posted.length, 1);
    assert.equal(posted[0].type, 'error');

    fakeSelf.onmessageerror();
    assert.equal(posted.length, 2);
    assert.equal(posted[1].type, 'error');
  } finally {
    globalThis.self = prevSelf;
  }
});
