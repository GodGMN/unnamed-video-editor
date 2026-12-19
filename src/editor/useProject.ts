import { autoKeyframePatch } from './keyframes';
import { amend, createHistory, record, travel } from './history';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { newId, acceptsMedia, dropMedia, freeAudioTrack, placeMedia, linkClips, addTextClip, deleteClips, duplicateClip, splitClip, DEFAULT_TRANSITION, clipEnd, clipKind, findClip, findMediaClip, findVideoClip, layoutTimeline, moveClip, patchClip, patchTrack, removeMedia, removeTrack, setAspect, setClipSpeed, settle, trimClipEdge, videoTracks } from './model';
import type { Aspect, AudioClip, ClipSelection, EditorUi, Media, MenuState, Project, Selection, TextClip, Tool, Transition, VideoClip } from './model';
import { removeMediaFiles } from '../media/files';
import { SEED_SELECTION } from './seed';
import { createProject, listProjects, saveProject, selectProject } from './storage';
import { t as translate } from '../i18n/core';
import { reportError } from '../toast/store';
import { Playhead } from './playhead';

const SAVE_DELAY_MS = 250;
/** Milliseconds between copies of a moving playhead into `ui.playhead`, each of which re-renders the editor. */
const PLAYHEAD_COPY_MS = 100;

const initialUi: EditorUi = {
  sel: { kind: 'clip', id: SEED_SELECTION },
  picked: [{ kind: 'clip', id: SEED_SELECTION }],
  focusClip: SEED_SELECTION,
  lockClip: null,
  source: null,
  tool: 'select',
  menu: null,
  scrub: 7.6,
  playhead: 12.4,
  keyPick: null,
};

/** The trim scrubber shows media, so only video and audio clips take the focus. */
const focusOf = (sel: Selection | null, focusClip: string | null) => (sel?.kind === 'clip' || sel?.kind === 'audio' ? sel.id : focusClip);

/** Drops references to clips that aren't in the project (e.g. after loading a saved one). */
function reconcileUi(p: Project, ui: EditorUi): EditorUi {
  const first = videoTracks(p).flatMap((t) => t.clips)[0]?.id ?? null;
  const focusClip = findMediaClip(p, ui.focusClip) ? ui.focusClip : first;
  const s = ui.sel;
  const sel: Selection | null = !s ? null : findClip(p, s.id) ? s : focusClip ? { kind: 'clip', id: focusClip } : null;
  const picked = ui.picked.filter((x) => findClip(p, x.id));
  if (!picked.length && sel && sel.kind !== 'trans') picked.push(sel);
  const lockClip = findClip(p, ui.lockClip) ? ui.lockClip : null;
  const source = ui.source && p.media[ui.source] ? ui.source : null;
  const keyPick = findVideoClip(p, ui.keyPick) ? ui.keyPick : null;
  return { ...ui, sel, picked, focusClip, lockClip, source, keyPick, menu: null };
}

export type SaveState = { status: 'saved' | 'saving' | 'failed' };

/** Media whose import was cut off by a reload never finished linking its file, so it goes, clips and all. */
function dropUnfinished(p: Project): Project {
  for (const m of Object.values(p.media)) {
    if (!m.importing) continue;
    p = removeMedia(p, m.id);
    removeMediaFiles(m.id).catch(() => undefined);
  }
  return p;
}

/**
 * Saves the project as it changes. A draft (a new, blank project) isn't stored until its first
 * edit, so leaving one untouched doesn't add an empty project to the library.
 */
function usePersistentProject(id: string, initial: Project, draft: boolean) {
  const [history, setHistory] = useState(() => createHistory(initial));
  const project = history.present;
  const historyRef = useRef(history);
  historyRef.current = history;
  const hasMedia = useCallback((id: string) => {
    const h = historyRef.current;
    return [h.present, ...h.past, ...h.future].some(p => Boolean(p.media[id]));
  }, []);
  const gesture = useRef<object | null>(null);
  useEffect(() => {
    const begin = () => { gesture.current = {}; };
    const end = () => { gesture.current = null; };
    window.addEventListener('pointerdown', begin, true);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    return () => {
      window.removeEventListener('pointerdown', begin, true);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
  }, []);
  const setProject = useCallback((value: Project | ((p: Project) => Project)) => {
    const group = gesture.current;
    setHistory(h => record(h, typeof value === 'function' ? value(h.present) : value, group));
  }, []);
  const amendProject = useCallback((update: (p: Project) => Project) => setHistory(h => amend(h, update)), []);
  const undo = useCallback(() => setHistory(h => travel(h, 'undo')), []);
  const redo = useCallback(() => setHistory(h => travel(h, 'redo')), []);
  const [saveState, setSaveState] = useState<SaveState>({ status: 'saved' });
  const latest = useRef(project);
  latest.current = project;
  const stored = useRef<Promise<void> | null>(draft ? null : Promise.resolve());
  const saveRef = useRef<() => Promise<void>>(async () => {});
  const persist = useCallback(async (snapshot: Project) => {
    if (!stored.current) {
      if (snapshot === initial) return;
      stored.current = createProject(snapshot, id).then(() => selectProject(id));
      stored.current.catch(() => { stored.current = null; });
      return stored.current;
    }
    await stored.current;
    await saveProject(snapshot, id);
  }, [id, initial]);
  const save = useCallback(async () => {
    const snapshot = latest.current;
    setSaveState({ status: 'saving' });
    try {
      await persist(snapshot);
      if (snapshot === latest.current) setSaveState({ status: 'saved' });
    } catch (error) {
      setSaveState({ status: 'failed' });
      reportError(translate('couldNotSaveTheProject'), error, {
        label: translate('projectHomeRetrySave'),
        run: () => { void saveRef.current().catch(() => undefined); },
      }, 'save-project');
      throw error;
    }
  }, [persist]);
  saveRef.current = save;
  useEffect(() => {
    setSaveState({ status: 'saving' });
    const timer = setTimeout(() => { void save().catch(() => undefined); }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [project, save]);
  useEffect(() => {
    if (saveState.status === 'saved') return;
    const leave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', leave);
    return () => window.removeEventListener('beforeunload', leave);
  }, [saveState]);
  return { project, setProject, amendProject, hasMedia, undo, redo, canUndo: history.past.length > 0, canRedo: history.future.length > 0, saveState, flush: save, persist };
}

export interface PlayRange {
  start: number;
  end: number;
}

const clamp = (t: number, r: PlayRange) => Math.max(r.start, Math.min(r.end, t));

/**
 * Where the playhead may go: the whole sequence, or only the locked clip while one is
 * locked. The range ends on the clip's last frame so the preview never shows its neighbour.
 */
function playRange(p: Project, end: number, lockClip: string | null): PlayRange {
  const clip = findClip(p, lockClip)?.clip;
  if (!clip) return { start: 0, end };
  return { start: clip.start, end: Math.max(clip.start, clipEnd(clip) - 1 / p.output.fps) };
}

export function useProject(id: string, initial: Project, draft = false) {
  const start = useMemo(() => dropUnfinished(initial), [initial]);
  const [ui, setUi] = useState<EditorUi>(() => reconcileUi(start, initialUi));
  const { project, setProject, amendProject, hasMedia, undo, redo, canUndo, canRedo, saveState, flush, persist } = usePersistentProject(id, start, draft);
  const removedSources = useRef(new Set<string>());
  useEffect(() => () => {
    if (!removedSources.current.size) return;
    const candidates = [...removedSources.current];
    void flush().then(async () => {
      const entries = await listProjects();
      for (const mediaId of candidates) {
        if (!entries.some(e => Object.hasOwn(e.project.media, mediaId))) await removeMediaFiles(mediaId);
      }
    }).catch(error => console.warn('Could not remove unused media', error));
  }, [flush]);
  const [intervalPlaybackRequest, setIntervalPlaybackRequest] = useState<PlayRange | null>(null);
  /** Whether the timeline is playing; the preview owns the clock and reports it here. */
  const [playing, setPlaying] = useState(false);
  const projectRef = useRef(project);
  projectRef.current = project;
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const layout = useMemo(() => (project ? layoutTimeline(project) : null), [project]);
  const range = useMemo(() => (project && layout ? playRange(project, layout.end, ui.lockClip) : null), [project, layout, ui.lockClip]);
  const rangeRef = useRef(range);
  rangeRef.current = range;

  const playheadRef = useRef<Playhead | null>(null);
  const playhead = playheadRef.current ??= new Playhead(ui.playhead);
  const copy = useRef({ timer: 0, at: 0 });
  /** Copies the playhead into `ui.playhead`: at once, or with `soon` no more often than every `PLAYHEAD_COPY_MS`. */
  const copyPlayhead = useCallback((soon = false) => {
    const state = copy.current;
    const wait = soon ? PLAYHEAD_COPY_MS - (performance.now() - state.at) : 0;
    if (wait > 0) { state.timer ||= window.setTimeout(() => copyPlayhead(), wait); return; }
    clearTimeout(state.timer);
    state.timer = 0;
    state.at = performance.now();
    setUi((u) => (u.playhead === playhead.get() ? u : { ...u, playhead: playhead.get() }));
  }, [playhead]);
  useEffect(() => () => clearTimeout(copy.current.timer), []);

  // Pull the playhead into range when the lock changes or the locked clip is trimmed.
  useLayoutEffect(() => {
    if (!range || playhead.get() === clamp(playhead.get(), range)) return;
    playhead.seek(clamp(playhead.get(), range));
    copyPlayhead();
  }, [range, playhead, copyPlayhead]);

  const actions = useMemo(() => {
    const edit = (fn: (p: Project) => Project) => setProject((p) => (p ? settle(fn(p)) : p));
    return {
      playKeyframeInterval: (from: number, to: number) => {
        const range = rangeRef.current;
        if (!range) return;
        const start = Math.max(from, range.start), end = Math.min(to, range.end);
        if (end <= start) return;
        setUi(ui => ({ ...ui, source: null }));
        playhead.seek(start);
        copyPlayhead();
        setIntervalPlaybackRequest({ start, end });
      },
      renameProject: (name: string) => edit((p) => ({ ...p, name })),
      setAspect: (aspect: Aspect) => edit((p) => setAspect(p, aspect)),
      addMedia: (media: Media) => edit((p) => ({ ...p, media: { ...p.media, [media.id]: media } })),
      /** Removes a source and its clips; files remain until the undo session ends. */
      removeMedia: (mediaId: string) => {
        const p = projectRef.current;
        if (!p) return;
        const next = removeMedia(p, mediaId);
        removedSources.current.add(mediaId);
        setProject(next);
        setUi((u) => reconcileUi(next, u));
        // Keep source files available while history can restore the removed media.
        void persist(next).catch(error => console.warn('Could not save media removal', error));
      },
      /** Deletes the selected clips, with their linked partners. */
      deleteSelection: () => {
        const p = projectRef.current;
        const ids = uiRef.current.picked.map((x) => x.id);
        if (!p || !ids.length) return;
        const next = deleteClips(p, ids);
        setProject(next);
        setUi((u) => reconcileUi(next, { ...u, sel: null, picked: [] }));
      },
      /** Adds media still importing and places them back to back from `time`, selecting the first clip placed. */
      dropMedia: (media: Media[], trackId: string, time: number) => {
        const p = projectRef.current;
        if (!p) return;
        const { project, clipIds } = dropMedia(p, media, trackId, time);
        setProject(settle(project));
        const id = clipIds.find((x) => x !== null);
        const track = id && findClip(project, id)?.track;
        if (!id || !track) return;
        const sel: ClipSelection = { kind: clipKind(track.kind), id };
        setUi((u) => ({ ...u, source: null, sel, picked: [sel], focusClip: focusOf(sel, u.focusClip), menu: null }));
      },
      /**
       * Swaps in a finished import. Returns false when the media was deleted meanwhile, so the
       * caller can drop the files it just linked.
       */
      finishMedia: (media: Media) => {
        if (!hasMedia(media.id)) return false;
        amendProject((p) => (p.media[media.id] ? { ...p, media: { ...p.media, [media.id]: media } } : p));
        return true;
      },
      /** Takes back media whose import failed, with any clips already placed from it. */
      cancelMedia: (mediaId: string) => {
        amendProject(p => removeMedia(p, mediaId));
        setUi(u => reconcileUi(removeMedia(projectRef.current, mediaId), u));
      },
      /**
       * Adds sources to the end of the sequence, in order: video and images on the main video track,
       * audio-only sources on the first audio track. Selects the first clip placed.
       */
      appendMedia: (mediaIds: string[]) => {
        let p = projectRef.current;
        if (!p) return;
        let first: ClipSelection | null = null;
        for (const mediaId of mediaIds) {
          const media = p.media[mediaId];
          const main = videoTracks(p).find((t) => t.magnetic) ?? videoTracks(p).at(-1);
          const track = [main, ...p.tracks].find((t) => !!t && t.kind !== 'text' && acceptsMedia(t, media));
          if (!track || track.kind === 'text') continue;
          const id = newId();
          const end = Math.max(0, ...track.clips.map(clipEnd));
          p = placeMedia(p, mediaId, track.id, end, id);
          first ??= { kind: clipKind(track.kind), id };
        }
        if (!first) return;
        const sel = first;
        setProject(settle(p));
        setUi((u) => ({ ...u, source: null, sel, picked: [sel], focusClip: focusOf(sel, u.focusClip), menu: null }));
      },
      /** Adds sound sources back to back from `time`, each on an audio track that's free there, so nothing lands on other audio. */
      addAudio: (mediaIds: string[], time: number) => {
        let p = projectRef.current;
        if (!p) return;
        let first: ClipSelection | null = null;
        for (const mediaId of mediaIds) {
          const media = p.media[mediaId];
          if (!media?.audio || !media.decodable) continue;
          const free = freeAudioTrack(p, time, time + media.duration, newId());
          const id = newId();
          p = placeMedia(free.project, mediaId, free.trackId, time, id);
          first ??= { kind: 'audio', id };
          time += media.duration;
        }
        if (!first) return;
        const sel = first;
        setProject(settle(p));
        setUi((u) => ({ ...u, source: null, sel, picked: [sel], focusClip: focusOf(sel, u.focusClip), menu: null }));
      },
      placeMedia: (mediaId: string, trackId: string, time: number) => {
        const id = newId();
        edit((p) => placeMedia(p, mediaId, trackId, time, id));
        setUi((u) => ({ ...u, source: null, focusClip: id, sel: { kind: 'clip', id }, picked: [{ kind: 'clip', id }] }));
      },
      select: (sel: Selection) => setUi((u) => ({
        ...u, sel, menu: null, source: null, picked: sel.kind === 'trans' ? [] : [sel], focusClip: focusOf(sel, u.focusClip),
        keyPick: u.keyPick === sel.id ? u.keyPick : null,
      })),
      /** Ctrl-click: adds a clip to the selection, or removes it if it's already there. */
      togglePick: (clip: ClipSelection) => setUi((u) => {
        u = { ...u, source: null };
        if (!u.picked.some((x) => x.id === clip.id)) return { ...u, sel: clip, picked: [...u.picked, clip], menu: null, focusClip: focusOf(clip, u.focusClip) };
        const picked = u.picked.filter((x) => x.id !== clip.id);
        if (u.sel?.id !== clip.id) return { ...u, picked, menu: null };
        const last = picked.at(-1) ?? null;
        return { ...u, sel: last, picked, menu: null, focusClip: focusOf(last, u.focusClip) };
      }),
      /** Box selection: the picked clips become exactly `clips`, keeping the primary selection if it's among them. */
      pickClips: (clips: ClipSelection[]) => setUi((u) => {
        const kept = clips.find((x) => x.kind === u.sel?.kind && x.id === u.sel.id);
        const sel = kept ?? clips.at(-1) ?? null;
        return { ...u, source: null, sel, picked: clips, menu: null, focusClip: focusOf(sel, u.focusClip) };
      }),
      /** Moves clip `id` to `start`, `trackShift` tracks down; `others` shift by the same amount. */
      moveClip: (snapshot: Project, id: string, start: number, others: string[] = [], trackShift = 0) =>
        setProject(moveClip(snapshot, id, start, others, trackShift)),
      setTool: (tool: Tool) => setUi((u) => ({ ...u, tool })),
      setScrub: (scrub: number) => setUi((u) => ({ ...u, scrub })),
      /** Moves the playhead, e.g. on a click. `live` is for a drag in progress: the preview follows every move, the editor a few times a second. */
      setPlayhead: (time: number, live = false) => {
        playhead.seek(rangeRef.current ? clamp(time, rangeRef.current) : time, live);
        copyPlayhead(live);
      },
      /** Playback moved the playhead to `time`. `settled` when it stops there. */
      advancePlayhead: (time: number, settled = false) => {
        playhead.advance(time);
        copyPlayhead(!settled);
      },
      /** Double-click: locks the playhead to a clip's range. */
      lockTo: (id: string) => setUi((u) => ({ ...u, lockClip: id, source: null, menu: null })),
      /** Plays a Media item in the preview on its own, without touching the timeline. */
      previewSource: (mediaId: string) => setUi((u) => ({ ...u, source: mediaId, sel: null, picked: [], menu: null, keyPick: null })),
      /** Arms the preview eyedropper for video clip `id`'s key colour; null disarms it. */
      pickKey: (id: string | null) => setUi((u) => ({ ...u, keyPick: id, source: id ? null : u.source })),
      /** Puts the timeline back in the preview. */
      closeSource: () => setUi((u) => (u.source ? { ...u, source: null } : u)),
      /** Releases the locked clip so the playhead can roam the whole sequence again. */
      unlock: () => setUi((u) => ({ ...u, lockClip: null, menu: null })),
      /** Right-clicking a clip outside the selection selects just that clip. */
      openMenu: (menu: MenuState) => setUi((u) => ({
        ...u, menu, source: null, sel: { kind: menu.kind, id: menu.id }, focusClip: focusOf(menu, u.focusClip),
        picked: u.picked.some((x) => x.id === menu.id) ? u.picked : [{ kind: menu.kind, id: menu.id }],
      })),
      closeMenu: () => setUi((u) => (u.menu ? { ...u, menu: null } : u)),

      /** Moves a clip's source in/out points; linked partners follow. */
      trimClip: (id: string, patch: Partial<Pick<VideoClip | AudioClip, 'start' | 'inS' | 'outS'>>) => edit((p) => patchClip(p, id, patch)),
      updateVideoClip: (id: string, patch: Partial<VideoClip>) => {
        edit(p => {
          const clip = findVideoClip(p, id);
          return clip ? patchClip(p, id, autoKeyframePatch(clip, patch, playhead.get(), p.output.fps)) : p;
        });
      },
      updateAudioClip: (id: string, patch: Partial<AudioClip>) => edit((p) => patchClip(p, id, patch)),
      setSpeed: (id: string, speed: number) => edit((p) => setClipSpeed(p, id, speed)),
      /** Updates the transition after video clip `id`, creating it from the default cut if needed. */
      updateTransition: (id: string, patch: Partial<Transition>) => edit((p) => {
        const clip = findVideoClip(p, id);
        return clip ? patchClip<VideoClip>(p, id, { transitionOut: { ...(clip.transitionOut ?? DEFAULT_TRANSITION), ...patch } }) : p;
      }),
      /** Links a video and an audio clip so they move and trim together. */
      linkClips: (videoId: string, audioId: string) => edit((p) => linkClips(p, videoId, audioId, newId())),
      updateText: (id: string, patch: Partial<TextClip>) => edit((p) => patchClip(p, id, patch)),
      /** Cuts a clip, and its linked partners, at a sequence time. */
      splitClip: (id: string, time: number) => edit((p) => splitClip(p, id, time, newId())),
      /** Adds a text clip at `time` and selects it so it opens in the properties panel. */
      addText: (time: number) => {
        const id = newId();
        edit((p) => addTextClip(p, time, id));
        setUi((u) => ({ ...u, sel: { kind: 'text', id }, picked: [{ kind: 'text', id }], menu: null }));
      },
      /** Copies a clip, and its linked partners, and selects the copy. */
      duplicateClip: (id: string) => {
        const copyId = newId();
        const track = projectRef.current && findClip(projectRef.current, id)?.track;
        if (!track) return;
        const copy: ClipSelection = { kind: clipKind(track.kind), id: copyId };
        edit((p) => duplicateClip(p, id, copyId));
        setUi((u) => ({ ...u, sel: copy, picked: [copy], focusClip: focusOf(copy, u.focusClip), menu: null }));
      },
      /** Moves a clip's start or end edge to sequence time `time`; the other edge stays put. */
      trimEdge: (id: string, edge: 'in' | 'out', time: number) => edit((p) => trimClipEdge(p, id, edge, time)),
      /** Deletes a track and its clips, clearing any selection that pointed into it. */
      removeTrack: (id: string) => {
        const p = projectRef.current;
        if (!p) return;
        const next = removeTrack(p, id);
        if (next === p) return;
        setProject(next);
        setUi((u) => reconcileUi(next, u));
      },
      toggleTrack: (id: string) => edit((p) => {
        const t = p.tracks.find((x) => x.id === id);
        if (!t) return p;
        return t.kind === 'audio' ? patchTrack(p, id, { muted: !t.muted }) : patchTrack(p, id, { hidden: !t.hidden });
      }),
    };
  }, [persist, setProject, amendProject, hasMedia, playhead, copyPlayhead]);

  useEffect(() => { setUi(u => reconcileUi(project, u)); }, [project]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
      if (target instanceof HTMLElement && (target.closest('input, textarea, select') || target.isContentEditable)) return;
      event.preventDefault();
      if (event.shiftKey) redo(); else undo();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [undo, redo]);

  if (!project || !layout || !range) return null;
  return { project, intervalPlaybackRequest, playing, setPlaying, ui, playhead, layout, range, saveState, flush, undo, redo, canUndo, canRedo, ...actions };
}

export type Editor = NonNullable<ReturnType<typeof useProject>>;

/**
 * Pointer-capture drag: returns handlers for a draggable element. `onMove` receives the
 * pointer delta from where the drag started.
 */
export function useDrag() {
  const start = useCallback((e: ReactPointerEvent<HTMLElement>, onMove: (dx: number, dy: number) => void, onEnd?: () => void) => {
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const id = e.pointerId;
    el.setPointerCapture(id);
    // Listening on window keeps the drag alive if the element remounts, e.g. a clip moving to another track.
    const move = (ev: PointerEvent) => { if (ev.pointerId === id) onMove(ev.clientX - x0, ev.clientY - y0); };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      onEnd?.();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }, []);
  return start;
}
