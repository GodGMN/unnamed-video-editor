import { ALL_FORMATS, BlobSource, Input } from 'mediabunny';
import { readMediaFile } from '../media/files';
import { readProxy } from '../media/proxy';

/** Sources nothing is using that stay open, so a clip that comes back finds its file already parsed. */
const IDLE_LIMIT = 6;

/** Prefix of the key a source's preview copy is opened under. */
const PROXY = 'proxy:';

interface Opened { input: Promise<Input | null>; users: number; used: number }

/**
 * One open demuxer per source file, shared by every clip cut from it. Reading the file and parsing
 * its index is the slow part of preparing a clip, so cuts of one file pay for it once.
 */
export class Sources {
  private opened = new Map<string, Opened>();
  private serial = 0;

  /**
   * The file's demuxer, or null when the file is gone. With `proxy`, the demuxer of its preview
   * copy instead, or null when it has none. Every call needs a matching `release`.
   */
  acquire(mediaId: string, proxy = false): Promise<Input | null> {
    const key = proxy ? PROXY + mediaId : mediaId;
    let entry = this.opened.get(key);
    if (!entry) {
      const input = (proxy ? readProxy(mediaId) : readMediaFile(mediaId)).then((file) => file && new Input({ source: new BlobSource(file), formats: ALL_FORMATS }));
      entry = { input, users: 0, used: 0 };
      this.opened.set(key, entry);
      // A missing or unreadable file is asked for again next time, in case it came back.
      const opened = entry;
      input.then((value) => { if (!value) this.drop(key, opened); }, () => this.drop(key, opened));
    }
    entry.users++;
    entry.used = ++this.serial;
    return entry.input;
  }

  release(mediaId: string, proxy = false) {
    const entry = this.opened.get(proxy ? PROXY + mediaId : mediaId);
    if (!entry) return;
    entry.users--;
    const idle = [...this.opened].filter(([, e]) => e.users <= 0).sort(([, a], [, b]) => b.used - a.used);
    for (const [id, e] of idle.slice(IDLE_LIMIT)) this.drop(id, e);
  }

  /** Closes a source whether or not clips still hold it: its media left the project or failed. */
  forget(mediaId: string) {
    for (const key of [mediaId, PROXY + mediaId]) {
      const entry = this.opened.get(key);
      if (entry) this.drop(key, entry);
    }
  }

  /** Closes a source's preview copy: it was made, replaced or removed. */
  forgetProxy(mediaId: string) {
    const entry = this.opened.get(PROXY + mediaId);
    if (entry) this.drop(PROXY + mediaId, entry);
  }

  private drop(mediaId: string, entry: Opened) {
    if (this.opened.get(mediaId) === entry) this.opened.delete(mediaId);
    void entry.input.then((input) => input?.dispose(), () => undefined);
  }

  dispose() {
    for (const [id, entry] of [...this.opened]) this.drop(id, entry);
  }
}
