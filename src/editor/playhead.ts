import { useSyncExternalStore } from 'react';

/**
 * The timeline playhead, in sequence seconds. It moves on every pointer move of a scrub and every
 * frame of playback, so it lives outside React state: the preview and the playhead line follow it
 * directly, and the rest of the editor gets a copy in `ui.playhead` a few times a second.
 */
export class Playhead {
  private listeners = new Set<() => void>();
  private seekers = new Set<(time: number, live: boolean) => void>();
  constructor(private time: number) {}

  get = () => this.time;
  /** Runs `listener` whenever the playhead moves. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  /** Runs `listener` when something other than playback moves the playhead. */
  onSeek(listener: (time: number, live: boolean) => void) {
    this.seekers.add(listener);
    return () => { this.seekers.delete(listener); };
  }
  /** The user or an edit moved the playhead. `live` is one move of a drag still in progress. */
  seek(time: number, live = false) {
    this.time = time;
    for (const listener of [...this.seekers]) listener(time, live);
    for (const listener of [...this.listeners]) listener();
  }
  /** Playback carried the playhead forward. */
  advance(time: number) {
    this.time = time;
    for (const listener of [...this.listeners]) listener();
  }
}

/** The playhead's position, re-rendering the caller every time it moves. Only for small components. */
export const usePlayheadTime = (playhead: Playhead) => useSyncExternalStore(playhead.subscribe, playhead.get);
