import { t as translate } from '../i18n/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Editor, PlayRange } from '../editor/useProject';
import { PlaybackEngine } from './engine';
import { useSettings } from '../settings';
import { PROXY_CHANGE } from '../media/proxy';

/** `width`×`height` is the canvas size; decoders follow it. */
export function usePlayback(editor: Editor, volume: number, transparent: boolean, { width, height }: { width: number; height: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<PlaybackEngine | null>(null);
  const [playing, setPlaying] = useState(false);
  const [status, setStatus] = useState('');
  const { scrubAudio, proxies } = useSettings();
  const current = useRef({ editor, playing, volume, transparent, scrubAudio });
  current.current = { editor, playing, volume, transparent, scrubAudio };

  useEffect(() => {
    const instance = new PlaybackEngine(canvas.current!, setStatus);
    engine.current = instance;
    return () => { instance.dispose(); engine.current = null; };
  }, []);

  useEffect(() => { engine.current?.useProxies(proxies); }, [proxies]);
  useEffect(() => {
    const changed = (event: Event) => engine.current?.proxyChanged((event as CustomEvent<string>).detail);
    window.addEventListener(PROXY_CHANGE, changed);
    return () => window.removeEventListener(PROXY_CHANGE, changed);
  }, []);

  const sized = useRef(`${width}×${height}`);
  useEffect(() => {
    if (sized.current === `${width}×${height}`) return;
    sized.current = `${width}×${height}`;
    engine.current?.resize();
  }, [width, height]);

  const { playhead } = editor;
  const position = useRef(playhead.get());
  const clock = useRef({ time: position.current, started: performance.now() });
  const interval = useRef<PlayRange | null>(null);
  /** Whether the clock is moving: playing, and not waiting for a clip to have something to play. */
  const running = useRef(false);

  // A seek reaches the engine straight from the event that made it, without waiting for a render.
  useEffect(() => playhead.onSeek((time, live) => {
    const { editor, playing, volume, transparent, scrubAudio } = current.current;
    if (playing && interval.current) { interval.current = null; setPlaying(false); }
    position.current = time;
    clock.current = { time, started: performance.now() };
    // The next tick starts the clock again once the new position has something to play.
    running.current = false;
    // A drag plays the sound it passes over. A playing preview pauses on the seek first, so it stays silent.
    engine.current?.update({ project: editor.project, time, playing: false, volume, transparent, scrub: live && scrubAudio && !playing });
  }), [playhead]);

  useEffect(() => {
    if (!playing) position.current = playhead.get();
    engine.current?.update({ project: editor.project, time: position.current, playing: playing && running.current, volume, transparent });
  }, [editor.project, playhead, playing, volume, transparent]);

  // A source previewing from the Media panel takes over the player and its Space key.
  const { setPlaying: share } = editor;
  useEffect(() => { share(playing); }, [playing, share]);
  useEffect(() => () => share(false), [share]);

  const source = editor.ui.source;
  useEffect(() => { if (source) { interval.current = null; setPlaying(false); } }, [source]);

  const intervalRequest = editor.intervalPlaybackRequest;
  useEffect(() => {
    if (!intervalRequest) return;
    let cancelled = false;
    const play = async () => {
      try {
        await engine.current?.resumeAudio();
        if (cancelled) return;
        interval.current = intervalRequest;
        position.current = intervalRequest.start;
        clock.current = { time: intervalRequest.start, started: performance.now() };
        setPlaying(true);
      } catch (error) { if (!cancelled) setStatus(error instanceof Error ? error.message : translate('audioCouldNotStart')); }
    };
    void play();
    return () => { cancelled = true; };
  }, [intervalRequest]);

  useEffect(() => {
    if (!playing) return;
    clock.current = { time: position.current, started: performance.now() };
    let frame = 0;
    const tick = (now: number) => {
      const { editor, volume, transparent } = current.current;
      const range = interval.current ?? editor.range;
      // A seek while playing waits for its frame: the playhead holds and the sound pauses meanwhile.
      if (engine.current?.waiting()) {
        running.current = false;
        clock.current = { time: position.current, started: now };
        engine.current.update({ project: editor.project, time: position.current, playing: false, volume, transparent });
        frame = requestAnimationFrame(tick);
        return;
      }
      // The clock starts from the frame the wait ended on, so nothing plays during the wait.
      if (!running.current) { running.current = true; clock.current = { time: position.current, started: now }; }
      const next = Math.max(range.start, Math.min(range.end, clock.current.time + (now - clock.current.started) / 1000));
      position.current = next;
      engine.current?.update({ project: editor.project, time: next, playing: next < range.end, volume, transparent });
      editor.advancePlayhead(next, next >= range.end);
      if (next >= range.end) { interval.current = null; setPlaying(false); }
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(frame); running.current = false; };
  }, [playing]);

  const toggle = useCallback(async () => {
    const { editor, playing } = current.current;
    interval.current = null;
    if (playing) { editor.advancePlayhead(position.current, true); setPlaying(false); return; }
    try {
      await engine.current?.resumeAudio();
      if (editor.playhead.get() >= editor.range.end) editor.setPlayhead(editor.range.start);
      setPlaying(true);
    } catch (error) { setStatus(error instanceof Error ? error.message : translate('audioCouldNotStart')); }
  }, []);

  useEffect(() => {
    if (source) return;
    const key = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (document.querySelector('[aria-modal=true]') || event.code !== 'Space' || event.repeat || target.closest('input, textarea, select, button, [contenteditable=true]')) return;
      event.preventDefault(); void toggle();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [source, toggle]);

  const seek = (time: number) => {
    interval.current = null;
    setPlaying(false);
    editor.setPlayhead(time);
  };
  const sample = useCallback((clipId: string, x: number, y: number) => engine.current?.sample(clipId, x, y) ?? null, []);
  return { canvas, playing, status, toggle, seek, sample };
}
