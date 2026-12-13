import { t as translate, setLocale } from '../i18n/core';
import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input, VideoSampleSink } from 'mediabunny';
import type { VideoSample } from 'mediabunny';
import { clipEnd, videoTracks } from './model';
import type { Project } from './model';
import { clipFrameTimestamps } from './exportTiming';
import type { RenderReply, RenderRequest } from './renderProtocol';

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<RenderRequest & { locale?: string }>) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: RenderReply, transfer?: Transferable[]): void;
};
let project: Project | null = null;
let files: Record<string, File> = {};
const inputs = new Map<string, Input>();
const streams = new Map<string, AsyncGenerator<VideoSample | null, void, unknown>>();
let scratch: OffscreenCanvas | null = null;
let scratchCtx: OffscreenCanvasRenderingContext2D | null = null;
let queue = Promise.resolve();

async function closeClip(id: string) {
  const stream = streams.get(id);
  streams.delete(id);
  const input = inputs.get(id);
  inputs.delete(id);
  await stream?.return().catch(() => {});
  input?.dispose();
}

async function closeAll() {
  const ids = new Set([...streams.keys(), ...inputs.keys()]);
  for (const id of ids) await closeClip(id);
  scratch = null;
  scratchCtx = null;
}

function drawToBitmap(sample: VideoSample): ImageBitmap {
  const w = sample.displayWidth, h = sample.displayHeight;
  if (!scratch || scratch.width !== w || scratch.height !== h) {
    scratch = new OffscreenCanvas(w, h);
    scratchCtx = scratch.getContext('2d');
  }
  if (!scratchCtx) throw new Error(translate('videoDecoderFailed'));
  scratchCtx.clearRect(0, 0, w, h);
  sample.draw(scratchCtx, 0, 0);
  return scratch.transferToImageBitmap();
}

async function frame(time: number) {
  if (!project) throw new Error(translate('videoDecoderFailed'));
  const frames: { clipId: string; image: ImageBitmap }[] = [];
  try {
    for (const track of videoTracks(project)) {
      if (track.hidden) continue;
      for (const clip of track.clips) {
        // Stills are decoded once on the main thread.
        if (time < clip.start || time >= clipEnd(clip) || project.media[clip.mediaId]?.still) continue;
        let stream = streams.get(clip.id);
        if (!stream) {
          const input = new Input({ source: new BlobSource(files[clip.mediaId]), formats: ALL_FORMATS });
          inputs.set(clip.id, input);
          const video = await input.getPrimaryVideoTrack();
          if (!video || !await video.canDecode()) {
            throw new Error(translate('cannotDecodeVideoFromConvertItToMP4First', { value1: project.media[clip.mediaId]?.name }));
          }
          const firstTimestamp = await video.getFirstTimestamp();
          const firstKey = await new EncodedPacketSink(video).getFirstKeyPacket({ metadataOnly: true });
          const minSourceTime = Math.max(firstTimestamp, firstKey?.timestamp ?? firstTimestamp);
          stream = new VideoSampleSink(video).samplesAtTimestamps(
            clipFrameTimestamps(clip, project.output.fps, minSourceTime),
          );
          streams.set(clip.id, stream);
        }
        const { value: sample } = await stream.next();
        if (!sample) throw new Error(translate('noVideoFrameAtSFor', { value1: time.toFixed(3), value2: project.media[clip.mediaId]?.name }));
        try {
          frames.push({ clipId: clip.id, image: drawToBitmap(sample) });
        } finally { sample.close(); }
      }
    }
    for (const id of [...inputs.keys()]) {
      const clip = videoTracks(project).flatMap((t) => t.clips).find((c) => c.id === id);
      if (!clip || time >= clipEnd(clip)) await closeClip(id);
    }
    scope.postMessage({ type: 'frame', frames }, frames.map((f) => f.image));
  } catch (error) {
    frames.forEach((f) => f.image.close());
    await closeAll();
    throw error;
  }
}

scope.onmessage = ({ data }) => {
  if (data.locale) setLocale(data.locale);
  queue = queue.then(async () => {
    if (data.type === 'init') {
      await closeAll();
      project = data.project; files = data.files;
      scope.postMessage({ type: 'ready' });
    } else await frame(data.time);
  }).catch((error: unknown) => {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  });
};

scope.onmessageerror = () => {
  scope.postMessage({ type: 'error', message: translate('videoDecoderFailed') });
};
