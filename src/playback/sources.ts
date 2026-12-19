import { ALL_FORMATS, BlobSource, Input } from 'mediabunny';
import { readMediaFile } from '../media/files';

/** Sources nothing is using that stay open, so a clip that comes back finds its file already parsed. */
const IDLE_LIMIT = 6;

interface Opened { input: Promise<Input | null>; users: number; used: number }

/**
 * One open demuxer per source file, shared by every clip cut from it. Reading the file and parsing
 * its index is the slow part of preparing a clip, so cuts of one file pay for it once.
 */
export class Sources {
  private opened = new Map<string, Opened>();
  private serial = 0;

  /** The file's demuxer, or null when the file is gone. Every call needs a matching `release`. */
  acquire(mediaId: string): Promise<Input | null> {
    let entry = this.opened.get(mediaId);
    if (!entry) {
      const input = readMediaFile(mediaId).then((file) => file && new Input({ source: new BlobSource(file), formats: ALL_FORMATS }));
      entry = { input, users: 0, used: 0 };
      this.opened.set(mediaId, entry);
      // A missing or unreadable file is asked for again next time, in case it came back.
      const opened = entry;
      input.then((value) => { if (!value) this.drop(mediaId, opened); }, () => this.drop(mediaId, opened));
    }
    entry.users++;
    entry.used = ++this.serial;
    return entry.input;
  }

  release(mediaId: string) {
    const entry = this.opened.get(mediaId);
    if (!entry) return;
    entry.users--;
    const idle = [...this.opened].filter(([, e]) => e.users <= 0).sort(([, a], [, b]) => b.used - a.used);
    for (const [id, e] of idle.slice(IDLE_LIMIT)) this.drop(id, e);
  }

  /** Closes a source whether or not clips still hold it: its media left the project or failed. */
  forget(mediaId: string) {
    const entry = this.opened.get(mediaId);
    if (entry) this.drop(mediaId, entry);
  }

  private drop(mediaId: string, entry: Opened) {
    if (this.opened.get(mediaId) === entry) this.opened.delete(mediaId);
    void entry.input.then((input) => input?.dispose(), () => undefined);
  }

  dispose() {
    for (const [id, entry] of [...this.opened]) this.drop(id, entry);
  }
}
