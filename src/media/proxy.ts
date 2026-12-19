import { useSyncExternalStore } from 'react';
import type { Media } from '../editor/model';
import { readMediaFile } from './files';
import { PART_SIZE } from './links';
import { proxyBytes, wantsProxy } from './proxySpec';
import type { ProxyReply } from './proxySpec';

/**
 * Preview copies of large sources: 720p with key frames close together, so the preview decodes and
 * seeks them quickly. Export always reads the original. They live in their own database, keyed by
 * media id, and are made again when missing.
 */
export const PROXY_BUDGET = 4 * 1024 ** 3;
/** Fired on `window` with the media id as `detail` when a proxy appears or goes. */
export const PROXY_CHANGE = 'media-proxy-change';

interface Stored { parts: number; size: number; used: number; fingerprint?: string }

const partKey = (id: string, i: number) => `${id}/part/${String(i).padStart(6, '0')}`;
const partRange = (id: string) => IDBKeyRange.bound(`${id}/part/`, `${id}/part/￿`);

let db: Promise<IDBDatabase> | undefined;
function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  db ??= new Promise((resolve, reject) => {
    const open = indexedDB.open('editor-media-proxies', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('meta'); open.result.createObjectStore('parts'); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => { db = undefined; reject(open.error); };
  });
  return db.then((database) => new Promise<T>((resolve, reject) => {
    const tx = database.transaction(['meta', 'parts'], mode);
    const request = run(tx.objectStore('meta'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Proxy storage failed'));
  }));
}
const parts = (meta: IDBObjectStore) => meta.transaction.objectStore('parts');
const changed = (id: string) => window.dispatchEvent(new CustomEvent(PROXY_CHANGE, { detail: id }));

const session = new Map<string, File>();

/** `id`'s proxy, or null when it has none. */
export async function readProxy(id: string): Promise<File | null> {
  const cached = session.get(id);
  if (cached) return cached;
  let stored: Stored | undefined;
  const blobs = await transaction<Blob[]>('readwrite', (meta) => {
    const get = meta.get(id);
    get.onsuccess = () => { stored = get.result; if (stored) meta.put({ ...stored, used: Date.now() } satisfies Stored, id); };
    return parts(meta).getAll(partRange(id));
  });
  if (!stored || blobs.length !== stored.parts) return null;
  const file = new File(blobs, `${id}.proxy.mp4`, { type: 'video/mp4' });
  session.set(id, file);
  return file;
}

async function entries(): Promise<{ id: string; stored: Stored }[]> {
  let keys: IDBValidKey[] = [];
  const values = await transaction<Stored[]>('readonly', (meta) => {
    const all = meta.getAllKeys();
    all.onsuccess = () => { keys = all.result; };
    return meta.getAll();
  });
  return values.map((stored, i) => ({ id: String(keys[i]), stored }));
}

export async function proxyStorageBytes(): Promise<number> {
  return (await entries()).reduce((n, e) => n + e.stored.size, 0);
}

export async function removeProxy(id: string) {
  cancel(id);
  const had = session.delete(id);
  const stored = await transaction<Stored | undefined>('readwrite', (meta) => {
    const get = meta.get(id);
    get.onsuccess = () => { meta.delete(id); parts(meta).delete(partRange(id)); };
    return get;
  });
  if (had || stored) changed(id);
}

export async function clearProxies() {
  const ids = (await entries()).map((e) => e.id);
  await transaction('readwrite', (meta) => { parts(meta).clear(); return meta.clear(); });
  session.clear();
  ids.forEach(changed);
}

async function writeProxy(id: string, blob: Blob, fingerprint?: string) {
  // The least recently used proxies make room: they are made again when their project next opens.
  const others = (await entries()).filter((e) => e.id !== id).sort((a, b) => a.stored.used - b.stored.used);
  let size = others.reduce((n, e) => n + e.stored.size, blob.size);
  for (const other of others) {
    if (size <= PROXY_BUDGET) break;
    await removeProxy(other.id);
    size -= other.stored.size;
  }
  const count = Math.ceil(blob.size / PART_SIZE);
  await transaction('readwrite', (meta) => parts(meta).delete(partRange(id)));
  try {
    for (let i = 0; i < count; i++) await transaction('readwrite', (meta) => parts(meta).put(blob.slice(i * PART_SIZE, (i + 1) * PART_SIZE), partKey(id, i)));
    await transaction('readwrite', (meta) => meta.put({ parts: count, size: blob.size, used: Date.now(), fingerprint } satisfies Stored, id));
  } catch (error) {
    await transaction('readwrite', (meta) => parts(meta).delete(partRange(id))).catch(() => undefined);
    throw error;
  }
  session.delete(id);
  changed(id);
}

// Proxies are made one at a time, in the background.
const progress = new Map<string, number>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** How far `id`'s proxy is, from 0 to 1, or null when none is being made or waiting. */
export const useProxyProgress = (id: string) => useSyncExternalStore(subscribe, () => progress.get(id) ?? null);

const waiting = new Map<string, Media>();
/** The proxy being made. `stop` ends it without a result. */
let running: { id: string; stop: () => void } | null = null;
let busy = false;
const runningId = () => running?.id;
/** Sources that could not get a proxy this session, so they are not tried on every project change. */
const gaveUp = new Set<string>();

function cancel(id: string) {
  waiting.delete(id);
  if (runningId() === id) running!.stop();
  if (progress.delete(id)) emit();
}

/** Whether the browser has room for a proxy of `bytes` on top of what it already stores. */
async function fits(bytes: number) {
  try {
    const { quota, usage } = await navigator.storage.estimate();
    return quota === undefined || usage === undefined || quota - usage > bytes * 1.5;
  } catch { return true; }
}

/** The proxy's bytes, or null when this browser can't make one or it was stopped. */
function convert(id: string, file: File): Promise<ArrayBuffer | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./proxy.worker.ts', import.meta.url), { type: 'module', name: 'proxy' });
    const end = () => { worker.terminate(); running = null; };
    running = { id, stop: () => { end(); resolve(null); } };
    worker.onmessage = ({ data }: MessageEvent<ProxyReply>) => {
      if (data.type === 'progress') { progress.set(id, data.fraction); emit(); return; }
      end();
      if (data.type === 'done') resolve(data.buffer);
      else if (data.type === 'skipped') { gaveUp.add(id); resolve(null); }
      else reject(new Error(data.message));
    };
    worker.onerror = (event) => { end(); reject(new Error(event.message)); };
    worker.postMessage(file);
  });
}

async function next() {
  if (busy) return;
  const [id, media] = waiting.entries().next().value ?? [];
  if (!id || !media) return;
  busy = true;
  waiting.delete(id);
  try {
    const file = await readMediaFile(id);
    // Without its source the proxy waits for a later session, when the file may be back.
    if (!file) return;
    if (!await fits(proxyBytes(media))) { gaveUp.add(id); return; }
    const buffer = await convert(id, file);
    if (buffer) await writeProxy(id, new Blob([buffer], { type: 'video/mp4' }), media.fingerprint);
  } catch (error) {
    gaveUp.add(id);
    console.warn('Could not make a preview proxy', error);
  } finally {
    busy = false;
    if (progress.delete(id)) emit();
    void next();
  }
}

/**
 * Brings the proxies in line with `media`: makes the ones that are missing, drops the ones whose
 * source changed, and with `enabled` off stops making any.
 */
export async function syncProxies(media: Media[], enabled: boolean) {
  if (!enabled) { for (const id of [...waiting.keys(), runningId()]) if (id) cancel(id); return; }
  const stored = new Map((await entries()).map((e) => [e.id, e.stored]));
  for (const m of media) {
    const have = stored.get(m.id);
    if (have && have.fingerprint !== m.fingerprint) { await removeProxy(m.id); stored.delete(m.id); }
    if (!wantsProxy(m) || stored.has(m.id) || gaveUp.has(m.id) || waiting.has(m.id) || runningId() === m.id) continue;
    waiting.set(m.id, m);
    progress.set(m.id, 0);
  }
  emit();
  void next();
}
