import type { Media } from '../editor/model';

/** The proxy's short side in pixels. The preview is never drawn larger from one. */
export const PROXY_SHORT_SIDE = 720;
export const PROXY_BITRATE = 4_000_000;
/** Seconds between key frames: a seek never decodes more than this much to reach its frame. */
export const PROXY_KEY_INTERVAL = 0.5;
/** Sources whose short side is larger than this get a proxy. */
const PROXY_ABOVE = 1080;
/** The whole proxy is held in memory while it is made, so longer sources go without. */
export const PROXY_MAX_BYTES = 1024 ** 3;

export type ProxyReply = { type: 'progress'; fraction: number } | { type: 'done'; buffer: ArrayBuffer } | { type: 'skipped' } | { type: 'failed'; message: string };

/** About how many bytes `media`'s proxy takes. */
export const proxyBytes = (media: Media) => media.duration * PROXY_BITRATE / 8;

/** Whether `media` is large enough to be slow to preview, and short enough to make a proxy of. */
export function wantsProxy(media: Media) {
  return !!media.video && !media.still && media.decodable && !media.importing
    && Math.min(media.video.width, media.video.height) > PROXY_ABOVE && proxyBytes(media) <= PROXY_MAX_BYTES;
}
