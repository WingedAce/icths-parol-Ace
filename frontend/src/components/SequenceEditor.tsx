import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";

import ParolPreview from "./ParolPreview";
import ImportedArduinoPanel from "./ImportedArduinoPanel";
import KeyframeWindow from "./KeyframeWindow";
import TransitionTiming from "./TransitionTiming";
import { ImportTransitionDialog, LabelTransitionDialog } from "./TransitionDialogs";
import {
  autoStepCount,
  beatsBetween,
  buildInbetweens,
  changedUnits,
  makeKeyFrames,
  remapFramesToBeats,
} from "../utils/audioTiming";
import { PRESETS, PRESET_GROUPS } from "../utils/transitionPresets";
import {
  MAX_CHANGE_BPM,
  MIN_CHANGE_BPM,
  changeAt,
  effectiveAnalysis,
  isValidChangeBpm,
  segmentBpmAt,
  snapFramesFrom,
  sortChanges,
} from "../utils/bpmChanges";
import { audioKeyOf, loadAudio, saveAudio } from "../lib/audioStore";
import { introAnalysisOf, introSecondsOf } from "../utils/intro";
import { stable } from "../lib/cloudSync";
import { localGet, localSet } from "../lib/localDraft";
import { exportVideo, isVideoExportSupported } from "../utils/videoExport";
import {
  getPinClipboard,
  setPinClipboard,
  type PinClipboard,
} from "../utils/pinClipboard";
import {
  getKeyframeClipboard,
  setKeyframeClipboard,
  type KeyframeClip,
} from "../utils/keyframeClipboard";
import {
  FULL_LEVEL,
  MIN_LEVEL,
  PIN_COLORS,
  analogPinSet,
  buildPinUnits,
  formatPin,
  isTricolorOn,
  levelOf,
  pinPositions,
  pruneLevels,
  setTricolorOn,
  tricolorColor,
} from "../utils/pins";
import type {
  AudioAnalysis,
  AudioSection,
  BpmChange,
  Frame,
  FrameBackup,
  ProjectNode,
  SavedTransition,
  TimingMode,
  Transition,
} from "../types";

// Two times closer than this (in seconds) count as "the same moment".
// Smaller than the 0.01s nudge, so one nudge always leaves the keyframe.
const SAME_MOMENT = 0.004;
// A keyframe this close (in seconds) to a beat counts as sitting on it.
const ON_BEAT = 0.001;
// How close a dragged keyframe may get to the keyframe next to it.
const MIN_KEY_GAP = 0.025;

const pillClass =
  "cursor-pointer rounded-full px-4 py-2 text-xs text-fg-soft transition hover:text-fg disabled:cursor-default disabled:opacity-30 disabled:hover:border-line disabled:hover:text-fg-soft bg-elevated hover:bg-line-strong";
const labelClass = "mb-3 text-xs text-fg-muted";
const linkClass =
  "cursor-pointer text-xs text-fg-muted underline underline-offset-2 hover:text-fg-soft";
const navClass = `${pillClass} inline-flex items-center gap-2`;
// Small action buttons above the pin chips (Select all / Turn all off).
const miniPillClass =
  "cursor-pointer rounded-full px-3 py-1 text-xs text-fg-soft transition hover:text-fg disabled:cursor-default disabled:opacity-30 disabled:hover:border-line disabled:hover:text-fg-soft bg-elevated hover:bg-line-strong";

// How far the timeline bar can be stretched. 1 = the whole song fits on screen;
// 8 = the bar is eight screens wide and scrolls sideways.
// Playback speeds for the preview. Slower than 1x is for checking where the
// keyframes land; 2x and 4x are for skimming through a long song quickly. The
// song and the lights change speed together.
const SPEEDS = [0.25, 0.5, 0.75, 1, 2, 4];

const ZOOM_LEVELS = [1, 2, 4, 6, 8, 12, 16, 24, 36, 50, 75, 100];

// Remembers the last result of a calculation and hands it back while every
// input is the very same object as last time.
function makeLastResult<T>() {
  let last: { deps: unknown[]; value: T } | null = null;
  return {
    get(deps: unknown[], compute: () => T): T {
      if (last && last.deps.every((d, i) => d === deps[i])) return last.value;
      const value = compute();
      last = { deps, value };
      return value;
    },
  };
}
const lastInbetweens = makeLastResult<Frame[]>();
const lastAllFrames = makeLastResult<Frame[]>();
const lastIntroAnalysis = makeLastResult<AudioAnalysis | undefined>();
const lastIntroInbetweens = makeLastResult<Frame[]>();

type SequenceEditorProps = {
  // The Group node: owns the drawing, zones and pin mappings.
  groupNode: ProjectNode;
  // The Song node: owns the audio analysis and the keyframes.
  animationNode: ProjectNode;
  onFramesChange: (frames: Frame[]) => void;
  // Saves the timing mode and/or the BPM change points on the Song node.
  onTimingChange: (timing: {
    timingMode?: TimingMode;
    bpmChanges?: BpmChange[];
  }) => void;
  // Used by the Trial tab: its animationNode is a copy with its own id, so
  // this says whose saved song file to play instead. When it is set, a file
  // loaded here is only played, never saved over the real round's song.
  audioSourceId?: string;
  // Every round (and Trial): lets the selected keyframes be labelled and saved
  // as a reusable transition. Gets the name and the picked keyframes (in time
  // order).
  onSaveTransition?: (name: string, frames: Frame[]) => void;
  // Names already in the library, so the label box can say when one repeats.
  existingTransitionNames?: string[];
  // The group's saved transitions, shared by every round (and Trial). When
  // given, an "Import keyframes" button appears.
  transitionLibrary?: SavedTransition[];
  // Preview tab only: Left / Right arrow keys jump to the previous / next
  // keyframe, same as the Back / Next buttons.
  arrowKeys?: boolean;
  // Playback only: the song, the timeline and the transport buttons work, but
  // nothing can be changed (no keyframe or tempo editing, no undo / redo).
  // Used after a Timed mode attempt ends and for the logbook.
  readOnly?: boolean;
};

// Left / Right arrow = previous / next keyframe. Left alone while typing in a
// box, using a slider or dropdown, or while a dialog is open, so those keep
// their own arrow-key behaviour. Renders nothing.
function ArrowKeyJump({ onJump }: { onJump: (direction: 1 | -1) => void }) {
  const jump = useRef(onJump);
  useEffect(() => {
    jump.current = onJump;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) {
        return;
      }
      event.preventDefault();
      jump.current(event.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return null;
}

// m:ss.t  (tenths of a second, because beats are only ~0.5s apart)
function formatTime(seconds: number) {
  const tenths = Math.round(seconds * 10);
  const minutes = Math.floor(tenths / 600);
  const secs = Math.floor((tenths % 600) / 10);
  return `${minutes}:${String(secs).padStart(2, "0")}.${tenths % 10}`;
}

// m:ss.hh  (hundredths, for keyframes placed at an exact time)
function formatTimeFine(seconds: number) {
  const hundredths = Math.round(seconds * 100);
  const minutes = Math.floor(hundredths / 6000);
  const secs = Math.floor((hundredths % 6000) / 100);
  return `${minutes}:${String(secs).padStart(2, "0")}.${String(
    hundredths % 100,
  ).padStart(2, "0")}`;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// 125 -> "125", 145.5 -> "145.5"
const fmtBpm = (n: number) => String(Math.round(n * 10) / 10);

// Index of the beat closest to a time.
function nearestIndex(beats: number[], t: number) {
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < beats.length; i++) {
    const distance = Math.abs(beats[i] - t);
    if (distance < bestDistance) {
      best = i;
      bestDistance = distance;
    }
  }
  return best;
}

// Plain drawn arrow, so it never turns into a color emoji.
// The playhead moves this editor's state about 60 times a second while a song
// plays. The dots below do not depend on it, so they are memoized: React skips
// them on every frame of playback and only draws them again when the
// keyframes, the beats or the zoom change. A long show has thousands of
// in-between dots, and redrawing them 60 times a second was what made the
// editor lag while playing.
const InbetweenDots = memo(function InbetweenDots({
  inbetweens,
  span,
}: {
  inbetweens: Frame[];
  span: number;
}) {
  return (
    <>
      {inbetweens.map((frame) => (
        <div
          key={frame.id}
          className="pointer-events-none absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fg-muted"
          style={{ left: `${(frame.time / span) * 100}%` }}
        />
      ))}
    </>
  );
});

// Manual timing: the beats as a quiet guide. Click a dot to change the tempo
// from that beat on. Only the primitives and the (stable) state setter are
// used, so it never needs to be redrawn while the playhead moves.
const BeatDots = memo(function BeatDots({
  beats,
  span,
  locked,
  openTempo,
}: {
  beats: number[];
  span: number;
  locked: boolean;
  openTempo: (popover: { anchor: "bar"; beatTime: number }) => void;
}) {
  return (
    <>
      {beats.map((beat, i) => {
        const before = i > 0 ? beat - beats[i - 1] : Infinity;
        const after = i < beats.length - 1 ? beats[i + 1] - beat : Infinity;
        const room = Math.min(before, after);
        const width = Number.isFinite(room) ? (room / span) * 100 : 2;
        return (
          <button
            key={`beat-${i}`}
            type="button"
            data-bpm-trigger=""
            title={`Beat ${i + 1} · ${formatTime(beat)} — click to set the tempo from here`}
            onClick={(event) => {
              if (locked) return;
              event.stopPropagation();
              openTempo({ anchor: "bar", beatTime: beat });
            }}
            className="group absolute top-1/2 flex h-4 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center"
            style={{ left: `${(beat / span) * 100}%`, width: `${width}%` }}
          >
            <span className="h-1 w-1 rounded-full bg-line-strong transition group-hover:scale-[2] group-hover:bg-fg-soft" />
          </button>
        );
      })}
    </>
  );
});

function Chevron({ direction }: { direction: "left" | "right" }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={direction === "left" ? "M10 3 L5 8 L10 13" : "M6 3 L11 8 L6 13"} />
    </svg>
  );
}

// Undo / redo. One snapshot is everything the Preview tab can change on the
// Song node, so a single Undo also rolls back a tempo change together with the
// keyframes it moved.
type HistorySnapshot = {
  frames: Frame[];
  timingMode?: TimingMode;
  bpmChanges?: BpmChange[];
};
// How many steps back Undo can go.
const HISTORY_LIMIT = 100;

// Plain drawn curved arrow, same style as Chevron.
function UndoRedoIcon({ direction }: { direction: "undo" | "redo" }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={direction === "redo" ? { transform: "scaleX(-1)" } : undefined}
    >
      <path d="M6 3 L2.5 6.5 L6 10" />
      <path d="M2.5 6.5 H9.5 A3.75 3.75 0 0 1 9.5 14 H6.5" />
    </svg>
  );
}

type BpmPopoverProps = {
  // Where it sits: under the timeline bar or under the control row.
  anchor: "bar" | "row";
  // "Beat 17 · 1:02.4"
  title: string;
  // BPM of the change point that is already on this beat, if there is one.
  existing?: number;
  // The tempo at this beat right now, shown as a hint.
  currentBpm: number;
  onSave: (bpm: number) => void;
  onRemove: () => void;
  onClose: () => void;
};

// Small box for typing a new BPM (or editing/removing a change point). It is
// closed from outside (Esc, a click elsewhere) by SequenceEditor.
function BpmPopover({
  anchor,
  title,
  existing,
  currentBpm,
  onSave,
  onRemove,
  onClose,
}: BpmPopoverProps) {
  const [text, setText] = useState(existing !== undefined ? String(existing) : "");
  const [error, setError] = useState("");

  return (
    <div
      data-bpm-popover=""
      className={`absolute z-30 w-64 max-w-full rounded-xl bg-surface p-4 shadow-float ${
        anchor === "bar"
          ? "left-1/2 top-full mt-2 -translate-x-1/2"
          : "left-0 top-full mt-2"
      }`}
    >
      <p className="text-xs text-fg-muted">
        {existing !== undefined ? "Tempo change at" : "Set BPM from"}
      </p>
      <p className="mt-1 font-medium text-sm text-fg">{title}</p>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          const value = Number(text);
          if (text.trim() === "" || !isValidChangeBpm(value)) {
            setError(`Enter a BPM from ${MIN_CHANGE_BPM} to ${MAX_CHANGE_BPM}.`);
            return;
          }
          onSave(value);
        }}
        className="mt-3 flex flex-wrap items-center gap-2"
      >
        <input
          type="number"
          step="any"
          autoFocus
          placeholder={`Now ${fmtBpm(currentBpm)}`}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError("");
          }}
          className="w-24 rounded-lg border bg-transparent px-3 py-1 text-center text-xs text-fg outline-none focus:border-line-hover border-transparent bg-elevated"
        />
        <button type="submit" className={miniPillClass}>
          {existing !== undefined ? "Save" : "Set"}
        </button>
        <button type="button" onClick={onClose} className={linkClass}>
          Cancel
        </button>
      </form>

      {error && <p className="mt-2 text-xs text-holly-soft">{error}</p>}

      {existing !== undefined && (
        <button
          type="button"
          onClick={onRemove}
          className={`mt-3 ${linkClass}`}
          title="Go back to the tempo this stretch had before"
        >
          Remove this change
        </button>
      )}
    </div>
  );
}

function SequenceEditor({
  groupNode,
  animationNode,
  onFramesChange: saveFrames,
  onTimingChange: saveTiming,
  audioSourceId,
  onSaveTransition,
  existingTransitionNames,
  transitionLibrary,
  arrowKeys = false,
  readOnly = false,
}: SequenceEditorProps) {
  // The playhead, in seconds. This is the source of truth for "where are we".
  const [time, setTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  // True while a temporary imported Arduino preview is on screen (it replaces
  // the normal preview visually; nothing about the project changes).
  const [importedActive, setImportedActive] = useState(false);
  // Loop button: when on, the light show and the song start over from the
  // beginning each time they reach the end, until Pause is pressed. The ref
  // lets the playback loop see a change made while it is already running.
  const [loopOn, setLoopOn] = useState(false);
  const loopRef = useRef(false);
  // The app never stores the MP3 itself, so to hear the song the user can
  // load the file here. It stays on their computer, only in this tab.
  const [audioUrl, setAudioUrl] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const clockRef = useRef({ startMs: 0, startTime: 0 });

  // The intro (Song tab, round 3). It is a separate piece in front of the
  // song: its own length, its own sound and its own clock. The song's time,
  // beats and keyframes are not shifted by it. introPos is where the playhead
  // is inside the intro (null = the playhead is on the main timeline).
  const introSecs = introSecondsOf(animationNode.intro);
  const introKey = animationNode.intro?.audioKey;
  const [introLoaded, setIntroLoaded] = useState<{
    key: string;
    url: string;
  } | null>(null);
  const introUrl =
    introKey && introLoaded?.key === introKey ? introLoaded.url : null;
  const introAudioRef = useRef<HTMLAudioElement | null>(null);
  const [introPos, setIntroPos] = useState<number | null>(
    introSecs > 0 ? 0 : null,
  );
  const introRef = useRef<number | null>(introSecs > 0 ? 0 : null);
  const introClockRef = useRef({ startMs: 0, startPos: 0 });
  const setIntro = (pos: number | null) => {
    introRef.current = pos;
    setIntroPos(pos);
  };
  // Preview speed. The ref lets the running playback loop see a change.
  const [speed, setSpeed] = useState(1);
  const speedRef = useRef(1);

  // The small BPM box: which beat it is for and where it is shown.
  const [popover, setPopover] = useState<{
    anchor: "bar" | "row";
    beatTime: number;
  } | null>(null);
  // A keyframe being dragged (Manual timing): where it is right now.
  const [drag, setDrag] = useState<{ id: string; time: number } | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  // Zoom: the bar is made wider inside a frame that scrolls sideways.
  const [zoomIndex, setZoomIndex] = useState(0);
  const zoom = ZOOM_LEVELS[zoomIndex];
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // How far along the zoomed timeline the view is (0 = start, 1 = end).
  const [viewRatio, setViewRatio] = useState(0);
  // Where to keep the view after a zoom change (see zoomTo).
  const pendingZoom = useRef<{ ratio: number; screenX: number } | null>(null);
  // "Go to beat" box.
  const [beatQuery, setBeatQuery] = useState("");
  const [beatError, setBeatError] = useState("");
  const dragRef = useRef<{
    id: string;
    startX: number;
    moved: boolean;
    lo: number;
    hi: number;
    time: number;
  } | null>(null);

  // The stored beats with the song's BPM change points applied. Everything
  // below (playhead, beat labels, in-betweens) uses this beat grid.
  const baseAnalysis = animationNode.audioAnalysis;
  const analysis = effectiveAnalysis(baseAnalysis, animationNode.bpmChanges);
  const duration = analysis?.duration ?? 0;
  // Keyframes/beats/sections are all measured from the start of the
  // analyzed clip (0 = clip start), but the stored audio file (see
  // audioStore.ts) is the ORIGINAL, untrimmed song — so every place that
  // touches the <audio> element's own currentTime needs to add/subtract
  // this offset to stay in sync with clip-relative time everywhere else.
  const clipStart = analysis?.clipStart ?? 0;

  // ---- Pin clipboard (copy pins from one keyframe, paste on another) ----
  // Kept outside the keyframes (see utils/pinClipboard.ts), so it survives
  // moving between keyframes and is never saved with the project.
  // Select keyframe mode: tapping markers on the timeline picks them to copy.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  // The keyframe whose window (keyframe, in-betweens, next keyframe and the
  // transition controls) is open. The timeline below stays mounted but hidden
  // meanwhile, so the playhead, zoom and Undo history are all still there when
  // the window is closed.
  const [windowId, setWindowId] = useState<string | null>(null);
  // "In-between mode" switch: off = tapping a keyframe only moves the
  // playhead (and dragging works as usual); on = tapping also opens its window.
  const [windowMode, setWindowMode] = useState(false);
  const [keyClip, setKeyClip] = useState<KeyframeClip[] | null>(() =>
    getKeyframeClipboard(),
  );
  const [keyNote, setKeyNote] = useState("");
  const [labelOpen, setLabelOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [pinClip, setPinClip] = useState<PinClipboard | null>(() =>
    getPinClipboard(),
  );

  // ---- Undo / redo ----
  // Every change made on this tab goes through onFramesChange /
  // onTimingChange below, which first remember what things looked like. The
  // history lives only here (nothing new is saved), so it starts fresh each
  // time the Preview tab is opened.
  const undoStack = useRef<HistorySnapshot[]>([]);
  const redoStack = useRef<HistorySnapshot[]>([]);
  // One click can change frames AND timing (a tempo change moves keyframes);
  // that must count as one step, so only the first change per tick records.
  const recordedThisTick = useRef(false);
  const [historySize, setHistorySize] = useState({ undo: 0, redo: 0 });

  const syncHistorySize = () =>
    setHistorySize({
      undo: undoStack.current.length,
      redo: redoStack.current.length,
    });

  const takeSnapshot = (): HistorySnapshot => ({
    frames: animationNode.frames ?? [],
    timingMode: animationNode.timingMode,
    bpmChanges: animationNode.bpmChanges,
  });

  const recordHistory = () => {
    if (recordedThisTick.current) return;
    recordedThisTick.current = true;
    queueMicrotask(() => {
      recordedThisTick.current = false;
    });
    undoStack.current.push(takeSnapshot());
    if (undoStack.current.length > HISTORY_LIMIT) undoStack.current.shift();
    // A new change ends the "redo" path.
    redoStack.current = [];
    syncHistorySize();
  };

  const onFramesChange = (next: Frame[]) => {
    if (readOnly) return;
    recordHistory();
    saveFrames(next);
  };

  const onTimingChange = (timing: {
    timingMode?: TimingMode;
    bpmChanges?: BpmChange[];
  }) => {
    if (readOnly) return;
    // Clicking the timing mode that is already selected changes nothing.
    if (
      "timingMode" in timing &&
      !("bpmChanges" in timing) &&
      timing.timingMode === animationNode.timingMode
    ) {
      return;
    }
    recordHistory();
    saveTiming(timing);
  };

  const restoreSnapshot = (snapshot: HistorySnapshot) => {
    saveFrames(snapshot.frames);
    saveTiming({
      timingMode: snapshot.timingMode,
      bpmChanges: snapshot.bpmChanges,
    });
    setPopover(null);
  };

  const undo = () => {
    if (readOnly) return;
    const snapshot = undoStack.current.pop();
    if (!snapshot) return;
    redoStack.current.push(takeSnapshot());
    restoreSnapshot(snapshot);
    syncHistorySize();
  };

  const redo = () => {
    if (readOnly) return;
    const snapshot = redoStack.current.pop();
    if (!snapshot) return;
    undoStack.current.push(takeSnapshot());
    restoreSnapshot(snapshot);
    syncHistorySize();
  };

  // Ctrl/Cmd+Z = undo, Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y = redo. Left alone
  // while typing in a box, so the box's own undo keeps working there.
  const historyActions = useRef({ undo, redo });
  useEffect(() => {
    historyActions.current = { undo, redo };
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "z") {
        event.preventDefault();
        if (event.shiftKey) historyActions.current.redo();
        else historyActions.current.undo();
      } else if (key === "y") {
        event.preventDefault();
        historyActions.current.redo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // The history is also kept in this browser, so Undo still works after a
  // reload or after leaving the tab. It is only used when the song's saved
  // state is exactly the state the history ended on; otherwise (something
  // changed elsewhere) it is dropped rather than risk undoing into the wrong
  // thing.
  const historyKey = `history-v1:${animationNode.id}`;
  const [historyReady, setHistoryReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void localGet<{
      current: string;
      undo: HistorySnapshot[];
      redo: HistorySnapshot[];
    }>(historyKey).then((saved) => {
      if (cancelled) return;
      if (
        saved &&
        undoStack.current.length === 0 &&
        redoStack.current.length === 0 &&
        saved.current === stable(takeSnapshot())
      ) {
        undoStack.current = saved.undo ?? [];
        redoStack.current = saved.redo ?? [];
        syncHistorySize();
      }
      setHistoryReady(true);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyKey]);

  useEffect(() => {
    if (!historyReady) return;
    void localSet(historyKey, {
      current: stable(takeSnapshot()),
      undo: undoStack.current,
      redo: redoStack.current,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    historyReady,
    historySize,
    historyKey,
    animationNode.frames,
    animationNode.timingMode,
    animationNode.bpmChanges,
  ]);

  // ---- Save as video ----
  const [videoExport, setVideoExport] = useState<{
    state: "idle" | "working" | "done" | "error";
    progress: number;
    message?: string;
  }>({ state: "idle", progress: 0 });
  const exportAbort = useRef<AbortController | null>(null);

  // Stop a running export if the user leaves the tab.
  useEffect(() => {
    return () => exportAbort.current?.abort();
  }, []);

  // Free the loaded audio file when it's replaced or this tab closes.
  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  // The song uploaded on the Song tab is kept in the browser (see
  // lib/audioStore.ts), so load it automatically and Play has sound
  // without the student picking the file again.
  const songKey = audioKeyOf(animationNode);
  useEffect(() => {
    let cancelled = false;
    loadAudio(audioSourceId ?? songKey)
      .then((blob) => {
        if (cancelled || !blob) return;
        setAudioUrl(URL.createObjectURL(blob));
      })
      .catch(() => {});
    return () => {
      cancelled = true
    };
  }, [songKey, audioSourceId]);

  // The intro's own sound file.
  useEffect(() => {
    if (!introKey) return;
    let cancelled = false;
    let url: string | null = null;
    loadAudio(introKey)
      .then((blob) => {
        if (cancelled || !blob) return;
        url = URL.createObjectURL(blob);
        setIntroLoaded({ key: introKey, url });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [introKey]);

  // The BPM box closes on Esc or a click anywhere else.
  useEffect(() => {
    if (!popover) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPopover(null);
    };
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("[data-bpm-popover], [data-bpm-trigger]")
      ) {
        return;
      }
      setPopover(null);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [popover]);

  // Playback loop: moves the playhead forward in real time. If an audio
  // file is loaded, the audio is the clock so lights and sound stay locked.
  // An intro (if the playhead is in it) runs first on its own clock, then the
  // song starts from 0.
  useEffect(() => {
    if (!isPlaying) return;

    const audio = audioUrl ? audioRef.current : null;
    const introAudio = introUrl ? introAudioRef.current : null;

    const startMain = (from: number) => {
      clockRef.current = { startMs: performance.now(), startTime: from };
      if (audio) {
        audio.currentTime = clipStart + from;
        // Slow without changing the pitch. The audio clock is in song seconds,
        // so the playhead and the keyframe times stay correct at any speed.
        audio.preservesPitch = true;
        audio.playbackRate = speedRef.current;
        audio.play().catch(() => setIsPlaying(false));
      }
    };
    const startIntro = (from: number) => {
      introClockRef.current = { startMs: performance.now(), startPos: from };
      if (audio) audio.pause();
      if (introAudio && from < introSecs) {
        introAudio.currentTime = from;
        introAudio.preservesPitch = true;
        introAudio.playbackRate = speedRef.current;
        introAudio.play().catch(() => {});
      }
    };

    if (introRef.current !== null) startIntro(introRef.current);
    else startMain(clockRef.current.startTime);

    let frameId = 0;
    const tick = () => {
      if (introRef.current !== null) {
        const { startMs, startPos } = introClockRef.current;
        const pos =
          startPos + ((performance.now() - startMs) / 1000) * speedRef.current;
        if (pos >= introSecs) {
          // The intro is over (its sound is cut off here if it was longer).
          if (introAudio) introAudio.pause();
          setIntro(null);
          setTime(0);
          startMain(0);
        } else {
          setIntroPos(pos);
        }
        frameId = requestAnimationFrame(tick);
        return;
      }

      const now = audio
        ? audio.currentTime - clipStart
        : clockRef.current.startTime +
          ((performance.now() - clockRef.current.startMs) / 1000) *
            speedRef.current;

      if (now >= duration) {
        if (loopRef.current && duration > 0) {
          // Back to the start (the intro first, if there is one): the song
          // and the lights restart together.
          setTime(0);
          if (introSecs > 0) {
            setIntro(0);
            startIntro(0);
          } else {
            clockRef.current = { startMs: performance.now(), startTime: 0 };
            if (audio) audio.currentTime = clipStart;
          }
          frameId = requestAnimationFrame(tick);
          return;
        }
        setTime(duration);
        setIsPlaying(false);
        return;
      }
      setTime(now);
      frameId = requestAnimationFrame(tick);
    };
    frameId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(frameId);
      if (audio) audio.pause();
      if (introAudio) introAudio.pause();
    };
  }, [isPlaying, audioUrl, introUrl, introSecs, duration, clipStart]);

  // After zooming, keep the same part of the song in the same place on screen.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = pendingZoom.current;
    if (!el || !anchor) return;
    pendingZoom.current = null;
    el.scrollLeft = anchor.ratio * el.scrollWidth - anchor.screenX;
  }, [zoomIndex]);

  // When zoomed in, keep the playhead on screen: it scrolls the timeline when
  // the playhead runs off the edge (playing, stepping through beats,
  // "Go to beat", jumping between keyframes ...). Moving the scroll slider by
  // hand does not trigger this, so it never fights the user.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || duration <= 0 || el.scrollWidth <= el.clientWidth + 1) return;
    const x = (time / duration) * el.scrollWidth;
    const margin = 24;
    if (x >= el.scrollLeft + margin && x <= el.scrollLeft + el.clientWidth - margin) {
      return;
    }
    // While playing, turn the page: put the playhead near the left edge so
    // there is room ahead of it. Otherwise centre it.
    el.scrollLeft = isPlaying ? x - el.clientWidth * 0.15 : x - el.clientWidth / 2;
  }, [time, duration, isPlaying, windowId]);

  if (!analysis) {
    return (
      <p className="text-center text-sm text-fg-muted">
        Upload a song on the Song tab to start building the light sequence.
      </p>
    );
  }

  const beats = analysis.beatTimes;

  if (beats.length === 0) {
    return (
      <p className="text-center text-sm text-fg-muted">
        No beats were detected in this song, so there is nothing to snap
        keyframes to.
      </p>
    );
  }

  const frames = [...(animationNode.frames ?? [])].sort(
    (a, b) => a.time - b.time,
  );

  const pins = Array.from(
    new Set((groupNode.pinMappings ?? []).map((m) => m.pin)),
  ).sort((a, b) => a - b);

  // Pins the Zone Map tab marked as analog (dimmable).
  const analogPins = analogPinSet(groupNode);

  // In-betweens are worked out from the keyframes every time, never stored.
  const tricolorGroups = groupNode.tricolorGroups ?? [];
  // What the editor shows as one button each: plain pins, and every tricolor
  // LED as a single unit (its 3 pins are always on or off together).
  const pinUnits = buildPinUnits(pins, tricolorGroups);
  const mergedGroups = pinUnits.flatMap((u) => (u.group ? [u.group] : []));
  const positions = pinPositions(groupNode.zones, groupNode.pinMappings);
  // The playhead moves this editor's state about 60 times a second while the
  // preview plays, and nothing below depends on it, so the in-betweens are
  // only worked out again when the keyframes, the beats or the design change.
  const inbetweens = lastInbetweens.get(
    [
      analysis,
      animationNode.frames,
      groupNode.pinMappings,
      groupNode.zones,
      groupNode.tricolorGroups,
    ],
    () =>
      buildInbetweens(analysis, frames, analogPins, mergedGroups, positions),
  );
  const allFrames = lastAllFrames.get([inbetweens, animationNode.frames], () =>
    [...frames, ...inbetweens].sort((a, b) => a.time - b.time),
  );

  // The intro's own keyframes (edited on the Intro view), worked out the same
  // way as the song's: keyframes plus in-betweens on the intro's beat grid.
  // Only used to light the preview while the playhead is inside the intro.
  const introKeyframes = animationNode.intro?.frames;
  const introAn = lastIntroAnalysis.get(
    [introSecs, animationNode.intro?.bpmChanges, baseAnalysis?.bpm],
    () =>
      effectiveAnalysis(
        introAnalysisOf(animationNode.intro, baseAnalysis?.bpm),
        animationNode.intro?.bpmChanges,
      ),
  );
  const introKeys = (introKeyframes ?? [])
    .filter((f) => f.time <= introSecs + 0.001)
    .sort((a, b) => a.time - b.time);
  const introAll = lastIntroInbetweens.get(
    [
      introAn,
      introKeyframes,
      groupNode.pinMappings,
      groupNode.zones,
      groupNode.tricolorGroups,
    ],
    () =>
      introAn && introKeys.length > 0
        ? [
            ...introKeys,
            ...buildInbetweens(
              introAn,
              introKeys,
              analogPins,
              mergedGroups,
              positions,
            ),
          ].sort((a, b) => a.time - b.time)
        : [],
  );
  const introFrameAt = (t: number): Frame | undefined => {
    const key = introKeys.find((f) => Math.abs(f.time - t) < SAME_MOMENT);
    if (key) return key;
    let current: Frame | undefined;
    for (const frame of introAll) {
      if (frame.time <= t + SAME_MOMENT) current = frame;
      else break;
    }
    return current;
  };

  const span = duration || 1;

  // ---- Where the playhead is ----
  const beatIndex = nearestIndex(beats, time);

  const sectionAt = (t: number): AudioSection | undefined =>
    analysis.sections.find((s) => t >= s.start && t < s.end) ??
    analysis.sections[analysis.sections.length - 1];

  const section = sectionAt(time);
  const sectionIndex = section ? analysis.sections.indexOf(section) : -1;
  const previousSection =
    sectionIndex > 0 ? analysis.sections[sectionIndex - 1] : undefined;
  // Like the Song tab: only mention the BPM when it changes.
  const showBpm =
    section !== undefined &&
    (!previousSection ||
      Math.round(previousSection.bpm) !== Math.round(section.bpm));

  // Lights hold the last keyframe's pins until the next keyframe.
  const frameAt = (t: number): Frame | undefined => {
    // A keyframe at the playhead always wins, so what you edit is what the
    // preview shows (an in-between right after it must not cover it).
    const key = frames.find((f) => Math.abs(f.time - t) < SAME_MOMENT);
    if (key) return key;
    let current: Frame | undefined;
    for (const frame of allFrames) {
      if (frame.time <= t + SAME_MOMENT) current = frame;
      else break;
    }
    return current;
  };
  const litPinsAt = (t: number): number[] => frameAt(t)?.litPins ?? [];
  const levelsAt = (t: number) => frameAt(t)?.levels;
  const colorsAt = (t: number) => frameAt(t)?.tricolors;

  const keyframeHere = frames.find(
    (f) => Math.abs(f.time - time) < SAME_MOMENT,
  );
  // During the intro the lights follow the intro's own keyframes (none yet
  // means dark). The song's keyframes take over when the song starts.
  const inIntro = introPos !== null;
  const introFrameNow = inIntro ? introFrameAt(introPos) : undefined;
  const litNow = inIntro ? (introFrameNow?.litPins ?? []) : litPinsAt(time);
  const levelsNow = inIntro ? introFrameNow?.levels : levelsAt(time);
  const colorsNow = inIntro ? introFrameNow?.tricolors : colorsAt(time);

  const inbetweenHere = keyframeHere
    ? undefined
    : inbetweens.find((f) => Math.abs(f.time - time) < SAME_MOMENT);
  const nextKeyframe = keyframeHere
    ? frames.find((f) => f.time > keyframeHere.time + SAME_MOMENT)
    : undefined;
  // Keyframe buttons: step from the keyframe we are on (if any), so none is
  // skipped when the playhead sits a hair before or after it.
  const keyFrom = keyframeHere ? keyframeHere.time : time;
  const nextKey = frames.find((f) => f.time > keyFrom + SAME_MOMENT);
  const prevKey = [...frames].reverse().find((f) => f.time < keyFrom - SAME_MOMENT);

  // ---- Timing mode and tempo changes ----
  const isManual = animationNode.timingMode === "manual";
  const changes = sortChanges(animationNode.bpmChanges);
  const segments = analysis.tempoSegments;
  // The tempo in effect at a time.
  const bpmAt = (t: number) =>
    segments ? segmentBpmAt(segments, t) : (sectionAt(t)?.bpm ?? analysis.bpm);

  // Keyframes may sit between beats (placed in Manual timing). They are still
  // shown, played and exported at their exact time.
  const isOffGrid = (t: number) =>
    Math.abs(beats[nearestIndex(beats, t)] - t) > ON_BEAT;
  const offGridCount = frames.filter((f) => isOffGrid(f.time)).length;
  // Tenths of a second are enough on the beat grid; off-beat times and Manual
  // timing show hundredths.
  const fmtKey = (t: number) =>
    isManual || isOffGrid(t) ? formatTimeFine(t) : formatTime(t);

  // "125 → 145 → 120 BPM", or the BPM here plus a count when there are many.
  const segmentLabel = !segments
    ? ""
    : segments.length <= 4
      ? `${segments.map((seg) => fmtBpm(seg.bpm)).join(" → ")} BPM`
      : `${fmtBpm(segmentBpmAt(segments, time))} BPM here · ${segments.length - 1} tempo changes`;

  // ---- Moving the playhead ----
  const seek = (t: number) => {
    const clamped = Math.min(duration, Math.max(0, t));
    if (introRef.current !== null) {
      // Leaving the intro for the main timeline. If it was playing, the song
      // takes over where the intro sound stops.
      setIntro(null);
      if (introAudioRef.current) introAudioRef.current.pause();
      if (isPlaying && audioRef.current && audioUrl) {
        audioRef.current.playbackRate = speedRef.current;
        audioRef.current.play().catch(() => {});
      }
    }
    setTime(clamped);
    clockRef.current = { startMs: performance.now(), startTime: clamped };
    if (audioRef.current && audioUrl)
      audioRef.current.currentTime = clipStart + clamped;
  };

  // Moves the playhead inside the intro (click on the intro part of the bar).
  const seekIntro = (t: number) => {
    const clamped = Math.min(introSecs, Math.max(0, t));
    if (introRef.current === null && audioRef.current) audioRef.current.pause();
    setIntro(clamped);
    setTime(0);
    clockRef.current = { startMs: performance.now(), startTime: 0 };
    introClockRef.current = { startMs: performance.now(), startPos: clamped };
    if (introAudioRef.current && introUrl) {
      introAudioRef.current.currentTime = clamped;
      if (isPlaying && clamped < introSecs) {
        introAudioRef.current.playbackRate = speedRef.current;
        introAudioRef.current.play().catch(() => {});
      }
    }
  };

  // Manual timing: fine playhead movement.
  const nudge = (delta: number) => seek(round2(time + delta));

  // The time under a pointer, measured along the timeline bar.
  const timeFromClientX = (clientX: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return time;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return ratio * duration;
  };

  const stepBeat = (direction: 1 | -1) => {
    let target = beatIndex;
    if (direction === 1) {
      target = beats[beatIndex] > time + SAME_MOMENT ? beatIndex : beatIndex + 1;
    } else {
      target = beats[beatIndex] < time - SAME_MOMENT ? beatIndex : beatIndex - 1;
    }
    target = Math.min(beats.length - 1, Math.max(0, target));
    seek(beats[target]);
  };

  // Change the preview speed, also while playing. Without a song the
  // playhead is timed by the clock, so restart that clock from here.
  const changeSpeed = (next: number) => {
    speedRef.current = next;
    setSpeed(next);
    clockRef.current = { startMs: performance.now(), startTime: time };
    introClockRef.current = {
      startMs: performance.now(),
      startPos: introRef.current ?? 0,
    };
    if (audioRef.current) audioRef.current.playbackRate = next;
    if (introAudioRef.current) introAudioRef.current.playbackRate = next;
  };

  // Zoom in or out around the playhead (or around the middle of the view if the
  // playhead is off screen).
  const zoomTo = (index: number) => {
    const next = Math.min(ZOOM_LEVELS.length - 1, Math.max(0, index));
    if (next === zoomIndex) return;
    const el = scrollRef.current;
    if (el && el.scrollWidth > 0) {
      const playheadX = (time / span) * el.scrollWidth - el.scrollLeft;
      if (playheadX >= 0 && playheadX <= el.clientWidth) {
        pendingZoom.current = { ratio: time / span, screenX: playheadX };
      } else {
        pendingZoom.current = {
          ratio: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth,
          screenX: el.clientWidth / 2,
        };
      }
    }
    setZoomIndex(next);
  };

  // "Go to beat": type a beat number (as shown in "Beat 67 of 240") and the
  // playhead jumps there. The timeline follows it when zoomed in.
  const jumpToBeat = () => {
    const text = beatQuery.trim();
    const number = Number(text);
    if (text === "" || !Number.isInteger(number) || number < 1 || number > beats.length) {
      setBeatError(`Enter a beat from 1 to ${beats.length}.`);
      return;
    }
    setBeatError("");
    seek(beats[number - 1]);
  };

  const jumpKeyframe = (direction: 1 | -1) => {
    const target = direction === 1 ? nextKey : prevKey;
    if (target) seek(target.time);
  };

  const toggleLoop = () => {
    const next = !loopRef.current;
    loopRef.current = next;
    setLoopOn(next);
  };

  const togglePlay = () => {
    setPopover(null);
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    // Paused inside the intro: carry on from there.
    if (introRef.current !== null) {
      setIsPlaying(true);
      return;
    }
    const atEnd = time >= duration - 0.05;
    seek(atEnd ? 0 : time);
    // From the very end, start over from the intro (if there is one).
    if (atEnd && introSecs > 0) setIntro(0);
    setIsPlaying(true);
  };

  // ---- Editing keyframes ----
  const sortByTime = (list: Frame[]) => [...list].sort((a, b) => a.time - b.time);

  const addKeyframe = () => {
    // Beat timing: keyframes always sit exactly on a beat. Manual timing: at
    // the exact playhead time (on the beat itself if the playhead is on one).
    const snapped =
      isManual && isOffGrid(time) ? round2(time) : beats[beatIndex];
    if (frames.some((f) => Math.abs(f.time - snapped) < SAME_MOMENT)) {
      seek(snapped);
      return;
    }
    const newFrame: Frame = {
      id: crypto.randomUUID(),
      kind: "key",
      sectionId: sectionAt(snapped)?.id,
      time: snapped,
      // Start from what is already lit, so you only change what's different.
      litPins: [...litPinsAt(snapped)],
      ...(levelsAt(snapped) ? { levels: { ...levelsAt(snapped) } } : {}),
      ...(colorsAt(snapped) ? { tricolors: { ...colorsAt(snapped) } } : {}),
    };
    onFramesChange(sortByTime([...frames, newFrame]));
    seek(snapped);
  };

  const deleteKeyframe = () => {
    if (!keyframeHere) return;
    onFramesChange(frames.filter((f) => f.id !== keyframeHere.id));
  };

  const setHerePins = (litPins: number[]) => {
    if (!keyframeHere) return;
    onFramesChange(
      frames.map((f) =>
        f.id === keyframeHere.id
          ? { ...f, litPins, levels: pruneLevels(f.levels, litPins) }
          : f,
      ),
    );
  };

  // Brightness of one analog pin, in percent.
  const setHereLevel = (pin: number, level: number) => {
    if (!keyframeHere) return;
    onFramesChange(
      frames.map((f) =>
        f.id === keyframeHere.id
          ? { ...f, levels: { ...(f.levels ?? {}), [pin]: level } }
          : f,
      ),
    );
  };

  const setTransition = (transition: Transition) => {
    if (!keyframeHere) return;
    onFramesChange(
      frames.map((f) =>
        f.id === keyframeHere.id ? { ...f, transition } : f,
      ),
    );
  };

  // Timing of the in-betweens after this keyframe (see TransitionTiming).
  const setTiming = (patch: Partial<Frame>) => {
    if (!keyframeHere) return;
    onFramesChange(
      frames.map((f) => (f.id === keyframeHere.id ? { ...f, ...patch } : f)),
    );
  };

  const togglePin = (pin: number) => {
    if (!keyframeHere) return;
    setHerePins(
      keyframeHere.litPins.includes(pin)
        ? keyframeHere.litPins.filter((p) => p !== pin)
        : [...keyframeHere.litPins, pin],
    );
  };

  // A tricolor LED is one thing: all 3 pins go on or off together.
  const toggleUnit = (unit: (typeof pinUnits)[number]) => {
    if (!keyframeHere) return;
    if (!unit.group) {
      togglePin(unit.pins[0]);
      return;
    }
    setHerePins(
      setTricolorOn(
        keyframeHere.litPins,
        unit.group,
        !isTricolorOn(unit.group, keyframeHere.litPins),
      ),
    );
  };

  // The color of a tricolor LED in this keyframe only.
  const setHereTricolor = (groupId: string, color: string) => {
    if (!keyframeHere) return;
    onFramesChange(
      frames.map((f) =>
        f.id === keyframeHere.id
          ? { ...f, tricolors: { ...(f.tricolors ?? {}), [groupId]: color } }
          : f,
      ),
    );
  };

  // Brightness of every analog pin of a unit at once (a tricolor LED dims as
  // one).
  const setHereUnitLevel = (pinsOfUnit: number[], level: number) => {
    if (!keyframeHere) return;
    onFramesChange(
      frames.map((f) =>
        f.id === keyframeHere.id
          ? {
              ...f,
              levels: {
                ...(f.levels ?? {}),
                ...Object.fromEntries(
                  pinsOfUnit
                    .filter((p) => f.litPins.includes(p))
                    .map((p) => [p, level]),
                ),
              },
            }
          : f,
      ),
    );
  };

  // ---- Copy / paste pins between keyframes ----
  // The keyframe right before the one at the playhead.
  const previousKeyframe = keyframeHere
    ? [...frames].reverse().find((f) => f.time < keyframeHere.time - SAME_MOMENT)
    : undefined;

  const copyPins = (source: Frame | undefined) => {
    if (!source) return;
    const next = { litPins: source.litPins, levels: source.levels };
    setPinClipboard(next);
    setPinClip(getPinClipboard());
  };

  // Writes copied pins onto the keyframe at the playhead. Pins that no longer
  // exist on this parol are skipped.
  const applyPins = (clip: PinClipboard | null) => {
    if (!keyframeHere || !clip) return;
    const valid = clip.litPins.filter((p) => pins.includes(p));
    const sorted = [...valid].sort((a, b) => a - b);
    const kept = pruneLevels(clip.levels, sorted);
    onFramesChange(
      frames.map((f) => {
        if (f.id !== keyframeHere.id) return f;
        const { levels: _old, ...rest } = f;
        return { ...rest, litPins: sorted, ...(kept ? { levels: kept } : {}) };
      }),
    );
  };

  // One click: take the previous keyframe's pins and put them here.
  const copyFromPrevious = () => {
    if (!previousKeyframe) return;
    copyPins(previousKeyframe);
    applyPins({ litPins: previousKeyframe.litPins, levels: previousKeyframe.levels });
  };

  // ---- Copy / paste whole keyframes ----
  const toggleSelected = (id: string) =>
    setSelectedIds((ids) =>
      ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id],
    );

  const toggleSelectMode = () => {
    setSelectMode((on) => !on);
    setSelectedIds([]);
    setKeyNote("");
  };

  // Pick every keyframe of this round (turns select mode on if it is off).
  // Pressing it again, once everything is picked, clears the selection.
  const allSelected =
    frames.length > 0 && frames.every((f) => selectedIds.includes(f.id));
  const toggleSelectAll = () => {
    setSelectMode(true);
    setKeyNote("");
    setSelectedIds(allSelected ? [] : frames.map((f) => f.id));
  };

  const copyKeyframes = () => {
    const picked = frames.filter((f) => selectedIds.includes(f.id));
    if (picked.length === 0) return;
    setKeyframeClipboard(picked);
    setKeyClip(getKeyframeClipboard());
    setKeyNote(`Copied ${picked.length} keyframe${picked.length === 1 ? "" : "s"}.`);
    setSelectMode(false);
    setSelectedIds([]);
  };

  // Delete the picked keyframes (their in-betweens go with them, since those
  // are worked out from the keyframes). Ctrl+Z brings them back.
  const deleteSelectedKeyframes = () => {
    const count = selectedIds.length;
    if (count === 0) return;
    const ok = window.confirm(
      `Delete ${count} keyframe${count === 1 ? "" : "s"}? You can undo this with Ctrl+Z or the Undo button.`,
    );
    if (!ok) return;
    onFramesChange(frames.filter((f) => !selectedIds.includes(f.id)));
    setKeyNote(`Deleted ${count} keyframe${count === 1 ? "" : "s"}.`);
    setSelectMode(false);
    setSelectedIds([]);
  };

  // Tapping a keyframe on the timeline moves the playhead there. With the
  // "In-between mode" switch on it also opens its window (and stops the
  // song if it is playing). In review / playback (read-only) it only moves
  // the playhead.
  const openKeyframeWindow = (frame: Frame) => {
    seek(frame.time);
    if (readOnly || !windowMode) return;
    setIsPlaying(false);
    setPopover(null);
    setWindowId(frame.id);
  };

  const closeKeyframeWindow = (id: string) => {
    const frame = frames.find((f) => f.id === id);
    if (frame) seek(frame.time);
    setWindowId(null);
  };

  // Switch the picked keyframes' transitions to Hold (no in-betweens). The
  // keyframes, their pins and any hand-made in-betweens stay saved, so picking
  // Manual again on a pair brings those back. Ctrl+Z undoes it.
  const removeInbetweens = () => {
    const last = frames[frames.length - 1];
    const targets = frames.filter(
      (f) =>
        selectedIds.includes(f.id) &&
        f.id !== last?.id &&
        (f.transition ?? "hold") !== "hold",
    );
    if (targets.length === 0) return;
    const ok = window.confirm(
      `Remove the in-betweens after ${targets.length} keyframe${targets.length === 1 ? "" : "s"}? The keyframes stay and each transition becomes Hold (no in-betweens). You can undo this with Ctrl+Z.`,
    );
    if (!ok) return;
    const ids = new Set(targets.map((f) => f.id));
    onFramesChange(
      frames.map((f) => (ids.has(f.id) ? { ...f, transition: "hold" as const } : f)),
    );
    setKeyNote(
      `Removed the in-betweens after ${targets.length} keyframe${targets.length === 1 ? "" : "s"}.`,
    );
    setSelectMode(false);
    setSelectedIds([]);
  };

  // The first copied keyframe goes at the playhead and the others keep the
  // same gaps. A keyframe that would land on (or too close to) one that is
  // already there, or past the end of the song, is skipped.
  const pasteKeyframes = () => {
    if (keyClip) placeClips(keyClip, "Pasted");
  };

  // Label the picked keyframes as a transition and save them. The keyframes
  // on this timeline are not touched.
  const saveAsTransition = (name: string) => {
    const picked = sortByTime(frames.filter((f) => selectedIds.includes(f.id)));
    if (picked.length === 0 || !onSaveTransition) return;
    onSaveTransition(name, picked);
    setKeyNote(`Saved “${name}” (${picked.length} keyframe${picked.length === 1 ? "" : "s"}) to your saved transitions.`);
    setLabelOpen(false);
    setSelectMode(false);
    setSelectedIds([]);
  };

  const importTransition = (transition: SavedTransition) => {
    placeClips(transition.frames, `Imported “${transition.name}”:`);
    setImportOpen(false);
  };

  const placeClips = (clips: KeyframeClip[], verb: string) => {
    if (clips.length === 0) return;
    const base = isManual ? round2(time) : beats[beatIndex];
    const added: Frame[] = [];
    let skipped = 0;
    for (const clip of clips) {
      const at = base + clip.time;
      const taken = [...frames, ...added].some(
        (f) => Math.abs(f.time - at) < MIN_KEY_GAP,
      );
      if (at > duration || taken) {
        skipped += 1;
        continue;
      }
      added.push({
        ...structuredClone(clip),
        id: crypto.randomUUID(),
        kind: "key",
        sectionId: sectionAt(at)?.id,
        time: at,
        ...(clip.manualSteps
          ? {
              manualSteps: clip.manualSteps.map((step) => ({
                ...step,
                time: step.time + base,
              })),
            }
          : {}),
      });
    }
    if (added.length > 0) onFramesChange(sortByTime([...frames, ...added]));
    setKeyNote(
      `${verb} ${added.length} keyframe${added.length === 1 ? "" : "s"}` +
        (skipped > 0 ? `, skipped ${skipped} (already a keyframe there, or past the end).` : "."),
    );
  };

  // ---- Save as video ----
  const startVideoExport = async () => {
    if (videoExport.state === "working") return;
    setIsPlaying(false);
    setPopover(null);
    const controller = new AbortController();
    exportAbort.current = controller;
    setVideoExport({ state: "working", progress: 0 });

    try {
      let audioData: ArrayBuffer | undefined;
      if (audioUrl) {
        try {
          audioData = await (await fetch(audioUrl)).arrayBuffer();
        } catch {
          audioData = undefined;
        }
      }

      const result = await exportVideo({
        node: groupNode,
        frames: allFrames,
        duration,
        clipStart,
        audioData,
        signal: controller.signal,
        onProgress: (ratio) =>
          setVideoExport({ state: "working", progress: ratio }),
      });

      const baseName = (animationNode.audioFileName ?? "parol-preview").replace(
        /\.[^.]+$/,
        "",
      );
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${baseName}.${result.extension}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      setVideoExport({
        state: "done",
        progress: 1,
        message: result.hasAudio
          ? "Saved. Check your downloads."
          : "Saved without sound (the song file wasn't available). Check your downloads.",
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        setVideoExport({ state: "idle", progress: 0 });
      } else {
        setVideoExport({
          state: "error",
          progress: 0,
          message: error instanceof Error ? error.message : "Export failed.",
        });
      }
    } finally {
      exportAbort.current = null;
    }
  };

  const cancelVideoExport = () => exportAbort.current?.abort();

  const addSectionKeyframes = () => {
    const snapped = makeKeyFrames(analysis).map((frame) => ({
      ...frame,
      time: beats[nearestIndex(beats, frame.time)],
    }));
    onFramesChange(sortByTime(snapped));
  };

  const startOver = () => {
    if (window.confirm("Reset all keyframes and start over? The song stays.")) {
      setIsPlaying(false);
      seek(0);
      onFramesChange([]);
    }
  };

  // Safety copies taken automatically whenever the keyframes were wiped
  // (see setNodeFrames). Newest first. The Trial tab's copy has none.
  const frameBackups = [...(animationNode.frameBackups ?? [])].reverse();

  const restoreBackup = (backup: FrameBackup) => {
    if (readOnly) return;
    const when = new Date(backup.savedAt).toLocaleString();
    const message =
      frames.length > 0
        ? `Replace the ${frames.length} keyframe${frames.length === 1 ? "" : "s"} you have now with the ${backup.frames.length} saved on ${when}? You can undo this.`
        : `Bring back the ${backup.frames.length} keyframes (with their transitions) saved on ${when}?`;
    if (!window.confirm(message)) return;
    setIsPlaying(false);
    seek(0);
    onFramesChange(backup.frames);
    onTimingChange({
      timingMode: backup.timingMode,
      bpmChanges: backup.bpmChanges,
    });
  };

  // Manual timing: drop a dragged keyframe at its new exact time.
  const moveKeyframe = (id: string, newTime: number) => {
    onFramesChange(
      sortByTime(
        frames.map((f) =>
          f.id === id
            ? { ...f, time: newTime, sectionId: sectionAt(newTime)?.id ?? f.sectionId }
            : f,
        ),
      ),
    );
    seek(newTime);
  };

  // ---- BPM change points ----
  const applyChanges = (nextChanges: BpmChange[], fromTime: number) => {
    if (!baseAnalysis) return;
    const nextBeats = effectiveAnalysis(baseAnalysis, nextChanges).beatTimes;
    // Beat timing: from that beat on, the keyframes follow the new beats.
    // Manual timing: no keyframe moves at all.
    if (!isManual && frames.length > 0) {
      onFramesChange(sortByTime(snapFramesFrom(frames, fromTime, nextBeats)));
    }
    onTimingChange({
      bpmChanges: nextChanges.length > 0 ? nextChanges : undefined,
    });
    setPopover(null);
  };

  const saveChange = (beatTime: number, bpm: number) =>
    applyChanges(
      sortChanges([
        ...changes.filter((c) => c !== changeAt(changes, beatTime)),
        { beatTime, bpm },
      ]),
      beatTime,
    );

  const removeChange = (beatTime: number) =>
    applyChanges(
      changes.filter((c) => c !== changeAt(changes, beatTime)),
      beatTime,
    );

  const toggleRowPopover = () => {
    if (popover?.anchor === "row") setPopover(null);
    else setPopover({ anchor: "row", beatTime: beats[beatIndex] });
  };

  const resetToBeats = () => {
    if (
      window.confirm(
        "Move every keyframe to its nearest beat? Keyframes between beats will shift.",
      )
    ) {
      onFramesChange(remapFramesToBeats(frames, beats));
    }
  };

  // The BPM box, shown under the bar or under the control row.
  const renderPopover = (anchor: "bar" | "row") => {
    if (!popover || popover.anchor !== anchor) return null;
    const index = nearestIndex(beats, popover.beatTime);
    return (
      <BpmPopover
        key={popover.beatTime}
        anchor={anchor}
        title={`Beat ${index + 1} · ${formatTime(beats[index])}`}
        existing={changeAt(changes, beats[index])?.bpm}
        currentBpm={bpmAt(beats[index])}
        onSave={(bpm) => saveChange(beats[index], bpm)}
        onRemove={() => removeChange(beats[index])}
        onClose={() => setPopover(null)}
      />
    );
  };

  // The open keyframe's window, as long as that keyframe still exists (Undo
  // can remove it).
  const windowFrame = windowId
    ? frames.find((f) => f.id === windowId && f.kind === "key")
    : undefined;

  return (
    <>
    {windowFrame && (
      <div className="relative w-full md:left-1/2 md:w-[min(64rem,calc(100vw-3rem))] md:-translate-x-1/2">
        <KeyframeWindow
          groupNode={groupNode}
          animationNode={animationNode}
          frameId={windowFrame.id}
          onFramesChange={onFramesChange}
          onSelect={setWindowId}
          onBack={closeKeyframeWindow}
        />
      </div>
    )}
    <div className={`flex flex-col gap-6 ${windowFrame ? "hidden" : ""}`}>
      {arrowKeys && !windowFrame && <ArrowKeyJump onJump={jumpKeyframe} />}

      {/* Hidden player, only used when the user loads the song file */}
      <audio ref={audioRef} src={audioUrl ?? undefined} preload="auto" />
      <audio ref={introAudioRef} src={introUrl ?? undefined} preload="auto" />

      {/* Readout */}
      {/* On a phone the time and the status line are stacked and the status
          never wraps, so the row keeps one height while the song plays and the
          preview below does not jump. */}
      <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-baseline sm:justify-between sm:gap-2">
        <p className="font-semibold tracking-tight text-3xl tabular-nums text-fg">
          {inIntro
            ? `Intro ${introPos.toFixed(1)}s`
            : isManual
              ? formatTimeFine(time)
              : formatTime(time)}
        </p>
        <p className="min-h-4 whitespace-nowrap text-xs tabular-nums text-fg-muted sm:whitespace-normal">
          {inIntro ? (
            `Intro of ${introSecs}s, then the song starts`
          ) : (
            <>
              Beat {beatIndex + 1} of {beats.length}
              {sectionIndex >= 0 && ` · Section ${sectionIndex + 1}`}
              {segments
                ? ` · ${fmtBpm(bpmAt(time))} BPM`
                : showBpm && section && ` · ${Math.round(section.bpm)} BPM`}
            </>
          )}
        </p>
      </div>

      {/* The parol, lit the way it would be at the playhead */}
      <div className={importedActive ? "hidden" : ""}>
        <ParolPreview
          node={groupNode}
          litPins={litNow}
          levels={levelsNow}
          tricolorColors={colorsNow}
          allowPinLabels
        />
      </div>

      {/* Temporary preview of an exported Arduino sketch (read-only) */}
      <ImportedArduinoPanel
        groupNode={groupNode}
        animationNode={animationNode}
        readOnly={readOnly}
        onSaveFrames={(frames) => {
          // One Undo step: the keyframes plus Manual timing (exact times).
          onFramesChange(sortByTime(frames));
          onTimingChange({ timingMode: "manual" });
        }}
        onActiveChange={setImportedActive}
      />

      {/* Timeline strip: section lines, keyframe markers, playhead */}
      <div>
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p className="text-xs text-fg-muted">
            Timeline · {frames.length} keyframe{frames.length === 1 ? "" : "s"} ·{" "}
            {inbetweens.length} in-between{inbetweens.length === 1 ? "" : "s"}
          </p>
          {segmentLabel && (
            <p className="text-xs text-fg-muted">
              {segmentLabel}
            </p>
          )}
          {!readOnly && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={undo}
              disabled={historySize.undo === 0}
              aria-label="Undo"
              title="Undo your last change (Ctrl+Z)"
              className={`${miniPillClass} inline-flex items-center gap-1.5`}
            >
              <UndoRedoIcon direction="undo" />
              Undo
            </button>
            <button
              type="button"
              onClick={redo}
              disabled={historySize.redo === 0}
              aria-label="Redo"
              title="Redo (Ctrl+Shift+Z or Ctrl+Y)"
              className={`${miniPillClass} inline-flex items-center gap-1.5`}
            >
              <UndoRedoIcon direction="redo" />
              Redo
            </button>
          </div>
          )}
          <div className="flex items-center gap-2">
            <span className="text-xs text-fg-muted">
              Zoom
            </span>
            <button
              type="button"
              onClick={() => zoomTo(zoomIndex - 1)}
              disabled={zoomIndex === 0}
              aria-label="Zoom out"
              title="Zoom out"
              className={`${miniPillClass} px-2.5`}
            >
              −
            </button>
            <span className="w-10 text-center text-xs text-fg-soft">{zoom}×</span>
            <button
              type="button"
              onClick={() => zoomTo(zoomIndex + 1)}
              disabled={zoomIndex === ZOOM_LEVELS.length - 1}
              aria-label="Zoom in"
              title="Zoom in to see how far apart the keyframes are"
              className={`${miniPillClass} px-2.5`}
            >
              +
            </button>
            {zoomIndex > 0 && (
              <button type="button" onClick={() => zoomTo(0)} className={linkClass}>
                Fit
              </button>
            )}
          </div>
        </div>
        {/* The intro (if any) is its own block, joined to the start of the
            main bar so the two read as one strip. Zoom only affects the main
            bar. */}
        <div className="flex items-stretch">
        {introSecs > 0 && (
          <div
            className="relative h-12 cursor-pointer overflow-hidden rounded-l-xl border-r border-line-strong bg-elevated"
            style={{ flex: `${introSecs * 1000} 0 0`, minWidth: "2.75rem" }}
            title={`Intro · ${introSecs}s${
              animationNode.intro?.audioFileName
                ? ` · ${animationNode.intro.audioFileName}`
                : " · no sound"
            }`}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              if (rect.width === 0) return;
              seekIntro(((event.clientX - rect.left) / rect.width) * introSecs);
            }}
          >
            <span className="pointer-events-none absolute left-1.5 top-1 text-[9px] uppercase tracking-wide text-fg-muted">
              Intro
            </span>
            {introKeys.map((f) => (
              <div
                key={f.id}
                className="pointer-events-none absolute bottom-1 h-2.5 w-1 -translate-x-1/2 rounded-full bg-pine"
                style={{ left: `${(f.time / introSecs) * 100}%` }}
              />
            ))}
            {introPos !== null && (
              <div
                className="pointer-events-none absolute inset-y-0 w-0.5 bg-fg"
                style={{ left: `${(introPos / introSecs) * 100}%` }}
              />
            )}
          </div>
        )}
        <div
          className="relative min-w-0"
          style={{ flex: introSecs > 0 ? `${duration * 1000} 1 0` : "1 1 0" }}
        >
        {/* The frame scrolls sideways when zoomed in. Its own scrollbar is
            hidden; the slider under it does the same job. */}
        <div
          ref={scrollRef}
          onScroll={(event) => {
            const el = event.currentTarget;
            const room = el.scrollWidth - el.clientWidth;
            setViewRatio(room > 0 ? el.scrollLeft / room : 0);
          }}
          className={`overflow-x-auto overflow-y-hidden bg-surface [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
            introSecs > 0 ? "rounded-r-xl" : "rounded-xl"
          }`}
        >
        <div
          ref={barRef}
          className="relative h-12 cursor-pointer"
          style={{ width: `${zoom * 100}%` }}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const ratio = Math.min(
              1,
              Math.max(0, (event.clientX - rect.left) / rect.width),
            );
            // Beat timing: land on the nearest beat. Manual timing: the exact
            // spot that was clicked.
            seek(
              isManual
                ? round2(ratio * duration)
                : beats[nearestIndex(beats, ratio * duration)],
            );
          }}
        >
          {analysis.sections.map((s, index) =>
            index === 0 ? null : (
              <div
                key={s.id}
                className="absolute inset-y-0 w-px bg-line"
                style={{ left: `${(s.start / span) * 100}%` }}
              />
            ),
          )}

          {isManual && (
            <BeatDots
              beats={beats}
              span={span}
              locked={isPlaying || readOnly}
              openTempo={setPopover}
            />
          )}

          <InbetweenDots inbetweens={inbetweens} span={span} />

          {frames.map((frame, index) => {
            // Manual timing: a keyframe can be dragged along the bar. It stays
            // between its neighbours so the order (and the transitions) never
            // change. A plain click still just moves the playhead there.
            const canDrag = isManual && !isPlaying && !selectMode && !readOnly;
            const isSelected = selectedIds.includes(frame.id);
            const shownTime = drag?.id === frame.id ? drag.time : frame.time;
            return (
              <button
                key={frame.id}
                title={fmtKey(shownTime)}
                onPointerDown={(event) => {
                  if (!canDrag) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  const previous = frames[index - 1];
                  const next = frames[index + 1];
                  dragRef.current = {
                    id: frame.id,
                    startX: event.clientX,
                    moved: false,
                    lo: previous ? previous.time + MIN_KEY_GAP : 0,
                    hi: next ? next.time - MIN_KEY_GAP : duration,
                    time: frame.time,
                  };
                }}
                onPointerMove={(event) => {
                  const d = dragRef.current;
                  if (!d || d.id !== frame.id) return;
                  if (!d.moved && Math.abs(event.clientX - d.startX) < 4) return;
                  d.moved = true;
                  d.time = Math.min(
                    d.hi,
                    Math.max(d.lo, round2(timeFromClientX(event.clientX))),
                  );
                  setDrag({ id: d.id, time: d.time });
                }}
                onPointerUp={() => {
                  const d = dragRef.current;
                  dragRef.current = null;
                  setDrag(null);
                  if (!d || d.id !== frame.id) return;
                  if (d.moved) moveKeyframe(d.id, d.time);
                  else openKeyframeWindow(frame);
                }}
                onPointerCancel={() => {
                  dragRef.current = null;
                  setDrag(null);
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  if (selectMode) {
                    toggleSelected(frame.id);
                    return;
                  }
                  if (!canDrag) openKeyframeWindow(frame);
                }}
                className={`absolute inset-y-2 w-2 -translate-x-1/2 cursor-pointer rounded-full transition ${
                  canDrag ? "touch-none" : ""
                } ${
                  isSelected
                    ? "bg-silver ring-2 ring-silver/60"
                    : frame.id === keyframeHere?.id
                      ? "bg-fg"
                      : "bg-fg-muted hover:bg-fg-soft"
                }`}
                style={{ left: `${(shownTime / span) * 100}%` }}
              />
            );
          })}

          {/* Tempo changes: a thin line and a small BPM label */}
          {changes.map((change) => (
            <div
              key={`change-line-${change.beatTime}`}
              className="pointer-events-none absolute inset-y-0 w-px bg-fg-muted"
              style={{ left: `${(change.beatTime / span) * 100}%` }}
            />
          ))}
          {changes.map((change) => (
            <button
              key={`change-${change.beatTime}`}
              type="button"
              data-bpm-trigger=""
              title={`Tempo changes to ${fmtBpm(change.bpm)} BPM at Beat ${
                nearestIndex(beats, change.beatTime) + 1
              } · ${formatTime(change.beatTime)} — click to edit or remove`}
              onClick={(event) => {
                if (isPlaying || readOnly) return;
                event.stopPropagation();
                setPopover({ anchor: "bar", beatTime: change.beatTime });
              }}
              className="absolute top-0 z-20 -translate-x-1/2 cursor-pointer rounded-b-md border border-t-0 border-line-strong bg-canvas/90 px-1 text-[9px] leading-4 text-fg-soft transition hover:border-line-hover hover:text-fg"
              style={{ left: `${(change.beatTime / span) * 100}%` }}
            >
              {fmtBpm(change.bpm)}
            </button>
          ))}

          {!inIntro && (
            <div
              className="pointer-events-none absolute inset-y-0 w-0.5 bg-fg"
              style={{ left: `${(time / span) * 100}%` }}
            />
          )}
        </div>
        </div>
        {renderPopover("bar")}
        </div>
        </div>

        {/* Zoomed in: a second slider to move along the song */}
        {zoom > 1 && (
          <div className="mt-2">
            <input
              type="range"
              min={0}
              max={1}
              step={0.001}
              value={viewRatio}
              onChange={(event) => {
                const el = scrollRef.current;
                if (!el) return;
                el.scrollLeft =
                  Number(event.target.value) * (el.scrollWidth - el.clientWidth);
              }}
              aria-label="Scroll the timeline left and right"
              title="Drag to scroll the zoomed timeline"
              className="w-full accent-pine"
            />
            <p className="mt-1 text-xs text-fg-muted">
              Zoomed {zoom}× · drag this slider (or scroll sideways) to move
              along the song
            </p>
          </div>
        )}

        {isManual ? (
          /* Manual timing: the slider moves in hundredths of a second */
          <input
            type="range"
            min={0}
            max={duration}
            step={0.01}
            value={time}
            onChange={(event) => seek(Number(event.target.value))}
            className="mt-4 w-full accent-pine"
          />
        ) : (
          /* Beat slider: moving it always lands exactly on a beat */
          <input
            type="range"
            min={0}
            max={beats.length - 1}
            step={1}
            value={beatIndex}
            onChange={(event) => seek(beats[Number(event.target.value)])}
            className="mt-4 w-full accent-pine"
          />
        )}
      </div>

      {/* Transport */}
      <div className="flex flex-wrap gap-2">
        <button
          onClick={togglePlay}
          className="cursor-pointer rounded-lg bg-fg px-6 py-2 text-xs text-canvas transition hover:bg-fg/90"
        >
          {isPlaying ? "Pause" : "Play"}
        </button>
        <button
          onClick={toggleLoop}
          aria-pressed={loopOn}
          title="Keep playing the light show and the song over and over until you press Pause"
          className={`cursor-pointer rounded-full px-5 py-2 text-xs transition ${
            loopOn
              ? "border-warn/70 bg-warn/15 text-fg-soft"
              : "text-fg-soft hover:text-fg bg-elevated hover:bg-line-strong"
          }`}
        >
          {loopOn ? "Loop: on" : "Loop"}
        </button>
        <div
          className="flex items-center gap-1 rounded-full px-2 py-1 bg-elevated hover:bg-line-strong"
          role="group"
          aria-label="Playback speed"
          title="Change the speed of the song and the lights: slower to see where the keyframes land, 2x or 4x to skim through"
        >
          <span className="px-2 text-xs text-fg-muted">
            Speed
          </span>
          {SPEEDS.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => changeSpeed(value)}
              aria-pressed={speed === value}
              className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs transition ${
                speed === value
                  ? "bg-line-strong text-fg"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {value}×
            </button>
          ))}
        </div>
        <button onClick={() => stepBeat(-1)} className={navClass}>
          <Chevron direction="left" />
          Beat
        </button>
        <button onClick={() => stepBeat(1)} className={navClass}>
          Beat
          <Chevron direction="right" />
        </button>
        <button
          onClick={() => jumpKeyframe(-1)}
          disabled={!prevKey}
          className={navClass}
        >
          <Chevron direction="left" />
          Keyframe
        </button>
        <button
          onClick={() => jumpKeyframe(1)}
          disabled={!nextKey}
          className={navClass}
        >
          Keyframe
          <Chevron direction="right" />
        </button>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            jumpToBeat();
          }}
          className="flex items-center gap-2"
        >
          <input
            type="text"
            inputMode="numeric"
            value={beatQuery}
            onChange={(event) => {
              setBeatQuery(event.target.value.replace(/\D/g, ""));
              setBeatError("");
            }}
            placeholder="Go to beat"
            aria-label="Go to beat number"
            className="w-28 rounded-lg border bg-transparent px-3 py-2 text-center text-xs text-fg outline-none placeholder:text-fg-muted focus:border-line-hover border-transparent bg-elevated"
          />
          <button type="submit" className={miniPillClass}>
            Go
          </button>
        </form>
        {beatError && <p className="w-full text-xs text-holly-soft">{beatError}</p>}
        {isManual && (
          <>
            <button
              onClick={() => nudge(-0.01)}
              title="Move the playhead back 0.01 seconds"
              className={`${miniPillClass} self-center`}
            >
              −0.01s
            </button>
            <button
              onClick={() => nudge(0.01)}
              title="Move the playhead forward 0.01 seconds"
              className={`${miniPillClass} self-center`}
            >
              +0.01s
            </button>
          </>
        )}
      </div>

      {/* Timing mode and tempo changes: the one extra row */}
      {!readOnly && (
      <div>
        <div className="relative flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Timing mode"
            className="inline-flex rounded-full border p-0.5 border-transparent bg-elevated"
          >
            {(
              [
                {
                  value: "beat",
                  label: "Beat timing",
                  hint: "New keyframes snap to the beats.",
                },
                {
                  value: "manual",
                  label: "Manual timing",
                  hint: "Place keyframes at any exact time. The dots on the bar are only a guide.",
                },
              ] as const
            ).map((option) => {
              const active = (isManual ? "manual" : "beat") === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  title={option.hint}
                  aria-pressed={active}
                  onClick={() => onTimingChange({ timingMode: option.value })}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs transition ${
                    active
                      ? "text-fg bg-line-strong"
                      : "border-transparent text-fg-muted hover:text-fg"
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            data-bpm-trigger=""
            onClick={toggleRowPopover}
            disabled={isPlaying}
            title="Change the tempo from the beat nearest the playhead onward"
            className={miniPillClass}
          >
            Set BPM
          </button>

          {offGridCount > 0 && (
            <button
              type="button"
              onClick={resetToBeats}
              title={`Move ${offGridCount} keyframe${offGridCount === 1 ? "" : "s"} that sit between beats to the nearest beat`}
              className={linkClass}
            >
              Reset to beats
            </button>
          )}

          {renderPopover("row")}
        </div>

        {isManual && (
          <p className="mt-2 text-xs text-fg-muted">
            Click the bar or nudge to pick an exact time.
          </p>
        )}
      </div>
      )}

      {/* Select keyframes to copy. In review/playback (read-only) the same
          row is kept for selecting, but the ONLY action left is "Label as
          Transition": no copy, paste or delete, and the attempt isn't changed. */}
      {(!readOnly || !!onSaveTransition) && (
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={toggleSelectMode}
          disabled={isPlaying || frames.length === 0}
          aria-pressed={selectMode}
          className="flex cursor-pointer items-center gap-2 text-xs text-fg-soft transition hover:text-fg disabled:cursor-default disabled:opacity-30"
        >
          Select keyframe
          <span
            className={`flex h-4 w-4 items-center justify-center rounded border ${
              selectMode ? "border-silver bg-silver" : "bg-line-strong"
            }`}
          >
            {selectMode && (
              <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="#000" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            )}
          </span>
        </button>
        {!readOnly && (
          <button
            type="button"
            onClick={() => setWindowMode((on) => !on)}
            aria-pressed={windowMode}
            title="When on, tapping a keyframe on the timeline opens its in-between window. When off, tapping only moves the playhead and dragging works as usual."
            className="flex cursor-pointer items-center gap-2 text-xs text-fg-soft transition hover:text-fg"
          >
            In-between mode
            <span
              className={`flex h-4 w-4 items-center justify-center rounded border ${
                windowMode ? "border-silver bg-silver" : "bg-line-strong"
              }`}
            >
              {windowMode && (
                <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="#000" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 12.5l4.5 4.5L19 7.5" />
                </svg>
              )}
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={toggleSelectAll}
          disabled={isPlaying || frames.length === 0}
          title={
            allSelected
              ? "Clear the selection"
              : "Pick every keyframe of this round"
          }
          className={miniPillClass}
        >
          {allSelected ? "Deselect all" : "Select all keyframes"}
        </button>
        {selectMode && !readOnly && (
          <button
            type="button"
            onClick={copyKeyframes}
            disabled={selectedIds.length === 0}
            className={miniPillClass}
          >
            Copy keyframes ({selectedIds.length})
          </button>
        )}
        {selectMode && !readOnly && (
          <button
            type="button"
            onClick={removeInbetweens}
            disabled={selectedIds.length === 0}
            title="Switch the picked keyframes to Hold: no in-betweens after them, the keyframes stay"
            className={miniPillClass}
          >
            Remove in-betweens ({selectedIds.length})
          </button>
        )}
        {selectMode && onSaveTransition && (
          <button
            type="button"
            onClick={() => setLabelOpen(true)}
            disabled={selectedIds.length === 0}
            className={miniPillClass}
          >
            Label as Transition ({selectedIds.length})
          </button>
        )}
        {selectMode && !readOnly && (
          <button
            type="button"
            onClick={deleteSelectedKeyframes}
            disabled={selectedIds.length === 0}
            className={`${miniPillClass} hover:!border-holly/60 hover:!text-holly-soft`}
          >
            Delete keyframes ({selectedIds.length})
          </button>
        )}
        {selectMode && (
          <span className="text-xs text-fg-muted">
            Tap keyframes on the timeline to pick them.
          </span>
        )}
        {keyNote && <span className="text-xs text-fg-muted">{keyNote}</span>}
      </div>
      )}

      {/* Keyframe at the playhead */}
      {!readOnly && (
      <div>
        <p className={labelClass}>
          {keyframeHere
            ? `Keyframe at ${fmtKey(keyframeHere.time)}`
            : inbetweenHere
              ? "In-between beat (generated)"
              : isManual
                ? "No keyframe at this time"
                : "No keyframe at this beat"}
        </p>

        {!keyframeHere && (
          <button
            onClick={addKeyframe}
            disabled={isPlaying}
            className="mb-4 cursor-pointer rounded-xl bg-fg px-6 py-3 font-medium text-canvas transition hover:bg-fg/90 disabled:cursor-default disabled:opacity-30"
          >
            {inbetweenHere
              ? "Make this beat a keyframe"
              : isManual
                ? `Add keyframe at ${formatTimeFine(time)}`
                : `Add keyframe at beat ${beatIndex + 1}`}
          </button>
        )}

        {pins.length === 0 ? (
          <p className="text-sm text-fg-muted">
            No pins assigned yet. Assign pins on the Zone Map tab first.
          </p>
        ) : (
          <>
          <div className="mb-3 flex flex-wrap gap-2">
            <button
              onClick={() => setHerePins([...pins])}
              disabled={
                !keyframeHere ||
                isPlaying ||
                pins.every((pin) => keyframeHere.litPins.includes(pin))
              }
              className={miniPillClass}
            >
              Select all
            </button>
            <button
              onClick={() => setHerePins([])}
              disabled={!keyframeHere || isPlaying || keyframeHere.litPins.length === 0}
              className={miniPillClass}
            >
              Turn all off
            </button>
            <button
              onClick={() => copyFromPrevious()}
              disabled={!keyframeHere || isPlaying || !previousKeyframe}
              title="Use the pins of the keyframe before this one"
              className={miniPillClass}
            >
              Copy from previous
            </button>
            <button
              onClick={() => copyPins(keyframeHere)}
              disabled={!keyframeHere || isPlaying}
              title="Remember this keyframe's pins so you can paste them on another keyframe"
              className={miniPillClass}
            >
              Copy pins
            </button>
            <button
              onClick={() => applyPins(pinClip)}
              disabled={!keyframeHere || isPlaying || !pinClip}
              title={
                pinClip
                  ? `Paste ${pinClip.litPins.length} copied pin${pinClip.litPins.length === 1 ? "" : "s"} onto this keyframe`
                  : "Copy pins from a keyframe first"
              }
              className={miniPillClass}
            >
              Paste pins
              {pinClip ? ` (${pinClip.litPins.length})` : ""}
            </button>
            <button
              onClick={pasteKeyframes}
              disabled={isPlaying || !keyClip}
              title={
                keyClip
                  ? `Paste ${keyClip.length} copied keyframe${keyClip.length === 1 ? "" : "s"} starting at the playhead`
                  : "Select and copy keyframes first"
              }
              className={miniPillClass}
            >
              Paste keyframes
              {keyClip ? ` (${keyClip.length})` : ""}
            </button>
            {transitionLibrary && (
              <button
                onClick={() => setImportOpen(true)}
                disabled={isPlaying}
                title="Add a saved transition at the playhead"
                className={miniPillClass}
              >
                Import keyframes
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {pinUnits.map((unit) => {
              const shownPins = (keyframeHere ?? { litPins: litNow }).litPins;
              const isOn = unit.group
                ? isTricolorOn(unit.group, shownPins)
                : shownPins.includes(unit.pins[0]);
              return (
                <button
                  key={unit.key}
                  onClick={() => toggleUnit(unit)}
                  title={
                    unit.group
                      ? "A tricolor LED: its 3 pins go on and off together"
                      : undefined
                  }
                  disabled={!keyframeHere || isPlaying}
                  className={`rounded-full px-3 py-1 font-medium text-xs transition ${
                    isOn
                      ? "text-fg bg-line-strong"
                      : "text-fg-muted bg-elevated"
                  } ${
                    keyframeHere && !isPlaying
                      ? "cursor-pointer hover:text-fg"
                      : "cursor-default opacity-60"
                  }`}
                >
                  {unit.group
                    ? `Tricolor ${unit.pins.map(formatPin).join("+")}`
                    : `Pin ${formatPin(unit.pins[0])}`}
                </button>
              );
            })}
          </div>

          {/* One color per tricolor LED, for this keyframe only */}
          {mergedGroups.length > 0 && (
            <div className="mt-4 flex flex-col gap-2">
              {mergedGroups.map((g) => {
                const current = tricolorColor(
                  g,
                  (keyframeHere ?? { tricolors: colorsNow }).tricolors,
                );
                return (
                  <div
                    key={g.id}
                    className="flex flex-wrap items-center gap-2 rounded-xl bg-surface px-3 py-2"
                  >
                    <span className="mr-1 text-xs text-fg-muted">
                      Tricolor {[...g.pins].sort((a, b) => a - b).map(formatPin).join("+")} color
                    </span>
                    {PIN_COLORS.map((c) => (
                      <button
                        key={c.name}
                        type="button"
                        title={c.name}
                        aria-label={`${c.name} for tricolor ${g.pins.map(formatPin).join("+")}`}
                        aria-pressed={current.toLowerCase() === c.hex.toLowerCase()}
                        disabled={!keyframeHere || isPlaying}
                        onClick={() => setHereTricolor(g.id, c.hex)}
                        className={`h-6 w-6 rounded-full border-2 transition ${
                          current.toLowerCase() === c.hex.toLowerCase()
                            ? "border-fg ring-2 ring-line-hover"
                            : "border-transparent"
                        } ${
                          keyframeHere && !isPlaying
                            ? "cursor-pointer hover:scale-110"
                            : "cursor-default opacity-50"
                        }`}
                        style={{ backgroundColor: c.hex }}
                      />
                    ))}
                    <input
                      type="color"
                      value={current}
                      disabled={!keyframeHere || isPlaying}
                      onChange={(event) =>
                        setHereTricolor(g.id, event.target.value)
                      }
                      aria-label="Custom color"
                      className="h-6 w-8 cursor-pointer rounded border bg-transparent disabled:cursor-default disabled:opacity-50 border-transparent"
                    />
                  </div>
                );
              })}
              {!keyframeHere && (
                <p className="text-xs text-fg-muted">
                  Each keyframe has its own tricolor colors. Add a keyframe
                  to change them.
                </p>
              )}
            </div>
          )}
          </>
        )}

        {!keyframeHere && pins.length > 0 && (
          <p className="mt-3 text-xs text-fg-muted">
            These are the pins on at this beat. Add a keyframe here to change
            them.
          </p>
        )}

        {/* Brightness for each analog pin (or tricolor LED) that is on in this keyframe */}
        {keyframeHere &&
          (() => {
            const dimUnits = pinUnits.filter((unit) =>
              unit.pins.some(
                (p) => analogPins.has(p) && keyframeHere.litPins.includes(p),
              ),
            );
            if (dimUnits.length === 0) return null;
            return (
              <div className="mt-5">
                <p className={labelClass}>Brightness</p>
                <div className="flex flex-col gap-3">
                  {dimUnits.map((unit) => {
                    const dimPins = unit.pins.filter(
                      (p) =>
                        analogPins.has(p) && keyframeHere.litPins.includes(p),
                    );
                    const level = Math.max(
                      ...dimPins.map((p) => levelOf(keyframeHere.levels, p)),
                    );
                    return (
                      <label
                        key={unit.key}
                        className="flex items-center gap-3 text-xs text-fg-soft"
                      >
                        <span className="w-24 font-medium">
                          {unit.group
                            ? `Tricolor ${unit.pins.map(formatPin).join("+")}`
                            : `Pin ${formatPin(unit.pins[0])}`}
                        </span>
                        <input
                          type="range"
                          min={MIN_LEVEL}
                          max={FULL_LEVEL}
                          step={5}
                          value={level}
                          disabled={isPlaying}
                          onChange={(event) =>
                            unit.group
                              ? setHereUnitLevel(
                                  dimPins,
                                  Number(event.target.value),
                                )
                              : setHereLevel(
                                  unit.pins[0],
                                  Number(event.target.value),
                                )
                          }
                          className="flex-1 accent-pine"
                        />
                        <span className="w-10 text-right text-fg-muted">
                          {level}%
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            );
          })()}

        {keyframeHere && (
          <div className="mt-6">
            <p className={labelClass}>Transition to next keyframe</p>
            {nextKeyframe ? (
              <>
                <div className="flex flex-col gap-4">
                  {PRESET_GROUPS.map((group) => (
                    <div key={group.label}>
                      <p className="mb-2 text-xs text-fg-muted">
                        {group.label}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {group.options.map((option) => {
                          const isActive =
                            (keyframeHere.transition ?? "hold") ===
                            option.value;
                          return (
                            <button
                              key={option.value}
                              onClick={() => setTransition(option.value)}
                              disabled={isPlaying}
                              className={`rounded-full px-4 py-2 text-xs transition ${
                                isActive
                                  ? "text-fg bg-line-strong"
                                  : "text-fg-muted hover:text-fg bg-elevated hover:bg-line-strong"
                              } ${isPlaying ? "cursor-default opacity-60" : "cursor-pointer"}`}
                            >
                              {option.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
                <p className="mt-3 text-xs text-fg-muted">
                  {
                    PRESETS.find(
                      (o) => o.value === (keyframeHere.transition ?? "hold"),
                    )?.hint
                  }
                </p>
                {(keyframeHere.transition ?? "hold") !== "hold" && (
                  <div className="mt-5">
                    <TransitionTiming
                      from={keyframeHere}
                      to={nextKeyframe}
                      autoCount={autoStepCount(
                        keyframeHere.transition,
                        changedUnits(
                          keyframeHere,
                          nextKeyframe,
                          analogPins,
                          mergedGroups,
                        ).length,
                      )}
                      beatCount={
                        beatsBetween(
                          analysis,
                          keyframeHere.time,
                          nextKeyframe.time,
                        ).length
                      }
                      currentCount={
                        inbetweens.filter((f) =>
                          f.id.startsWith(`${keyframeHere.id}-`),
                        ).length
                      }
                      onChange={setTiming}
                      disabled={isPlaying}
                    />
                  </div>
                )}
              </>
            ) : (
              <p className="text-xs text-fg-muted">
                This is the last keyframe. Add a later one to choose how this
                one transitions.
              </p>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap gap-4">
          {keyframeHere && (
            <button
              onClick={deleteKeyframe}
              disabled={isPlaying}
              className={linkClass}
            >
              Delete this keyframe
            </button>
          )}
          {frames.length === 0 && (
            <button onClick={addSectionKeyframes} className={linkClass}>
              Add a keyframe at the start of every section
            </button>
          )}
          {frames.length > 0 && (
            <button
              onClick={startOver}
              className="cursor-pointer rounded-full px-4 py-1.5 text-xs text-fg-soft transition hover:text-fg bg-elevated hover:bg-line-strong"
            >
              Reset keyframes
            </button>
          )}
        </div>

        {!readOnly && frameBackups.length > 0 && (
          <div className="mt-4">
            <p className="text-xs text-fg-muted">
              Saved automatically when keyframes were cleared:
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {frameBackups.map((backup) => (
                <button
                  key={backup.id}
                  onClick={() => restoreBackup(backup)}
                  className="cursor-pointer rounded-full px-4 py-1.5 text-xs text-fg-soft transition hover:text-fg bg-elevated hover:bg-line-strong"
                  title="Bring these keyframes and their transitions back"
                >
                  Restore {backup.frames.length} keyframes ·{" "}
                  {new Date(backup.savedAt).toLocaleString()}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      )}

      {/* Save the preview as a video, with the song */}
      <div>
        <p className={labelClass}>Save as video</p>
        {!isVideoExportSupported() ? (
          <p className="text-xs text-fg-muted">
            This browser can't record video. Use a recent Chrome, Edge or
            Firefox.
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <button
                onClick={startVideoExport}
                disabled={videoExport.state === "working" || frames.length === 0}
                className="cursor-pointer rounded-lg bg-fg px-6 py-2 text-xs text-canvas transition hover:bg-fg/90 disabled:cursor-default disabled:opacity-30 disabled:hover:bg-fg"
              >
                {videoExport.state === "working"
                  ? `Recording ${Math.round(videoExport.progress * 100)}%`
                  : "Save as video"}
              </button>
              {videoExport.state === "working" && (
                <button onClick={cancelVideoExport} className={linkClass}>
                  Cancel
                </button>
              )}
            </div>
            {videoExport.state === "working" && (
              <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-elevated">
                <div
                  className="h-full bg-fg transition-[width]"
                  style={{ width: `${videoExport.progress * 100}%` }}
                />
              </div>
            )}
            {videoExport.message && videoExport.state !== "working" && (
              <p
                className={`mt-3 text-xs ${
                  videoExport.state === "error" ? "text-holly-soft" : "text-fg-muted"
                }`}
              >
                {videoExport.message}
              </p>
            )}
            <p className="mt-2 text-xs text-fg-muted">
              Records the preview with the song, in real time, so it takes as
              long as the song. Keep this tab open and in front until it
              finishes. {frames.length === 0 && "Add a keyframe first."}
            </p>
          </>
        )}
      </div>

      {/* Optional sound */}
      <div>
        <label className={linkClass}>
          {audioUrl
            ? "Load a different audio file"
            : "Load the song file to hear it while previewing"}
          <input
            type="file"
            accept="audio/*"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              setIsPlaying(false);
              setAudioUrl(URL.createObjectURL(file));
              if (!audioSourceId) {
                saveAudio(songKey, file).catch(() => {});
              }
            }}
          />
        </label>
        <p className="mt-2 text-xs text-fg-muted">
          The song is saved in this browser when you upload it on the Song
          tab, and plays here automatically. If you uploaded it before that
          was added, load the file once here. Without the file, Play runs the
          lights silently in real time.
        </p>
      </div>

      {labelOpen && onSaveTransition && (
        <LabelTransitionDialog
          count={selectedIds.length}
          existingNames={existingTransitionNames ?? []}
          onSave={saveAsTransition}
          onCancel={() => setLabelOpen(false)}
        />
      )}
      {importOpen && transitionLibrary && (
        <ImportTransitionDialog
          library={transitionLibrary}
          onImport={importTransition}
          onCancel={() => setImportOpen(false)}
        />
      )}
    </div>
    </>
  );
}

export default SequenceEditor;
