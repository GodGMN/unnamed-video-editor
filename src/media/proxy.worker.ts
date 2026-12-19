import { ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Mp4OutputFormat, Output, canEncodeVideo } from 'mediabunny';
import { PROXY_BITRATE, PROXY_KEY_INTERVAL, PROXY_SHORT_SIDE } from './proxySpec';
import type { ProxyReply } from './proxySpec';

const reply = (message: ProxyReply, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(message, transfer);

/** Makes the preview copy of one source: smaller, with key frames close together, and no sound. */
self.onmessage = async ({ data: file }: MessageEvent<File>) => {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) { reply({ type: 'skipped' }); return; }
    const scale = PROXY_SHORT_SIDE / Math.min(track.displayWidth, track.displayHeight);
    const even = (n: number) => Math.max(2, Math.round(n * scale / 2) * 2);
    const width = even(track.displayWidth), height = even(track.displayHeight);
    if (!await canEncodeVideo('avc', { width, height, bitrate: PROXY_BITRATE })) { reply({ type: 'skipped' }); return; }
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    const conversion = await Conversion.init({
      input, output,
      video: { width, height, fit: 'fill', codec: 'avc', bitrate: PROXY_BITRATE, keyFrameInterval: PROXY_KEY_INTERVAL, forceTranscode: true },
      audio: { discard: true },
    });
    if (!conversion.isValid) { reply({ type: 'skipped' }); return; }
    conversion.onProgress = (fraction) => reply({ type: 'progress', fraction });
    await conversion.execute();
    const buffer = output.target.buffer!;
    reply({ type: 'done', buffer }, [buffer]);
  } catch (error) {
    reply({ type: 'failed', message: error instanceof Error ? error.message : String(error) });
  } finally { input.dispose(); }
};
