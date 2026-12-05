import { useEffect, useMemo, useRef, useState } from "react";

import ParolPreview from "./ParolPreview";
import {
  createShowPlayer,
  parseArduinoExport,
  type ArduinoShow,
} from "../utils/arduinoImport.ts";
import {
  planImportPreview,
  previewFrame,
  type ImportedFrame,
} from "../utils/arduinoPreview.ts";
import { framesFromShow } from "../utils/arduinoToFrames.ts";
import { formatPin } from "../utils/pins";
import type { Frame, ProjectNode } from "../types";

// Preview of an exported Arduino sketch, with an optional, confirmed save.
//
// Isolation: the imported show lives only in this component's React state. It
// only READS the group node and the round. The ONE way anything is written is
// the "Save as keyframes" button after an explicit confirmation, which calls
// `onSaveFrames` (the editor's normal keyframe path, so Undo works). It never
// touches Supabase / localStorage / the audio store itself, and the file is
// read in the browser and never uploaded.

const MAX_FILE_BYTES = 5 * 1024 * 1024;

const pillClass =
  "cursor-pointer rounded-full px-3 py-1 text-xs text-fg-soft transition hover:text-fg disabled:cursor-default disabled:opacity-30 bg-elevated hover:bg-line-strong";

const fmt = (ms: number) => {
  const total = Math.max(0, ms);
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const msPart = Math.floor(total % 1000);
  return `${m}:${String(s).padStart(2, "0")}.${String(msPart).padStart(3, "0")}`;
};

type ImportedArduinoPanelProps = {
  groupNode: ProjectNode;
  // The round (song slot) this Preview tab edits. Used only to decide whether
  // saving is allowed and to name it in the confirmation.
  animationNode: ProjectNode;
  readOnly?: boolean;
  // Saves the keyframes to that round (editor path, with Undo).
  onSaveFrames: (frames: Frame[]) => void;
  // Lets the Preview tab hide the normal preview while the import is shown.
  onActiveChange?: (active: boolean) => void;
};

type Loaded = { fileName: string; show: ArduinoShow };

function ImportedArduinoPanel({
  groupNode,
  animationNode,
  readOnly = false,
  onSaveFrames,
  onActiveChange,
}: ImportedArduinoPanelProps) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);
  const [started, setStarted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(false);
  const [timeMs, setTimeMs] = useState(0);
  const [frame, setFrame] = useState<ImportedFrame>({
    litPins: [],
    levels: undefined,
    tricolorColors: undefined,
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const [confirmSave, setConfirmSave] = useState(false);
  const [savedCount, setSavedCount] = useState<number | null>(null);

  const show = loaded?.show ?? null;
  const plan = useMemo(
    () => (show ? planImportPreview(groupNode, show) : null),
    [show, groupNode],
  );
  const player = useMemo(() => (show ? createShowPlayer(show) : null), [show]);

  useEffect(() => {
    onActiveChange?.(started);
  }, [started, onActiveChange]);
  useEffect(() => () => onActiveChange?.(false), [onActiveChange]);

  // Draws the state at one moment.
  function drawAt(ms: number) {
    if (!player || !plan) return;
    if (player.seek(ms)) setFrame(previewFrame(plan, player.values()));
  }

  // Playback clock. Uses only wall-clock time: there is no audio.
  const loopRef = useRef(loop);
  useEffect(() => {
    loopRef.current = loop;
  }, [loop]);
  useEffect(() => {
    if (!playing || !show || !player || !plan) return;
    let raf = 0;
    const startedAt = performance.now() - timeMs;
    const end = show.durationMs;
    const tick = () => {
      let ms = performance.now() - startedAt;
      if (ms >= end) {
        if (loopRef.current && end > 0) {
          // Restart the clock for the next pass.
          setTimeMs(0);
          player.seek(0);
          setFrame(previewFrame(plan, player.values()));
          setPlaying(false);
          queueMicrotask(() => setPlaying(true));
          return;
        }
        ms = end;
        player.seek(ms);
        setFrame(previewFrame(plan, player.values()));
        setTimeMs(ms);
        setPlaying(false);
        return;
      }
      if (player.seek(ms)) setFrame(previewFrame(plan, player.values()));
      setTimeMs(ms);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // timeMs is read once when playback starts; it must not restart the clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, show, player, plan]);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setStarted(false);
    setPlaying(false);
    setLoaded(null);
    setErrors([]);
    setFileWarnings([]);
    setConfirmSave(false);
    setSavedCount(null);
    if (file.size > MAX_FILE_BYTES) {
      setErrors(["That file is much larger than any IParol Synapse export."]);
      return;
    }
    let text: string;
    try {
      text = await file.text();
    } catch {
      setErrors(["The file could not be read."]);
      return;
    }
    const result = parseArduinoExport(text);
    if (!result.ok) {
      setErrors(result.errors);
      setFileWarnings(result.warnings);
      return;
    }
    setFileWarnings(result.show.warnings);
    setLoaded({ fileName: file.name, show: result.show });
  }

  function start() {
    if (!player || !plan || !show) return;
    player.seek(0);
    setFrame(previewFrame(plan, player.values()));
    setTimeMs(0);
    setStarted(true);
    setPlaying(true);
  }

  function exit() {
    setPlaying(false);
    setStarted(false);
    setTimeMs(0);
  }

  function saveToRound() {
    if (!show || !plan) return;
    const { frames } = framesFromShow(groupNode, show, plan);
    onSaveFrames(frames);
    setSavedCount(frames.length);
    setConfirmSave(false);
    exit();
  }

  function discard() {
    exit();
    setConfirmSave(false);
    setLoaded(null);
    setErrors([]);
    setFileWarnings([]);
    if (fileInput.current) fileInput.current.value = "";
  }

  function scrub(ms: number) {
    setPlaying(false);
    setTimeMs(ms);
    drawAt(ms);
  }

  const canStart = !!plan && plan.problems.length === 0;

  // ---- Save to the round: what would be written, and whether it may be ----
  const roundLabel = `Round ${animationNode.round ?? 1}`;
  const existing = animationNode.frames?.length ?? 0;
  const analysis = animationNode.audioAnalysis;
  const preparedSave = useMemo(
    () => (show && plan && canStart ? framesFromShow(groupNode, show, plan) : null),
    [show, plan, canStart, groupNode],
  );
  const saveBlock = readOnly
    ? "This view is read-only."
    : !canStart
      ? "Fix the problems above first."
      : existing > 0
        ? `${roundLabel} already has ${existing} keyframe${existing === 1 ? "" : "s"}. To keep them safe, saving only works on an empty round: use Reset keyframes first (the editor makes an automatic backup), then save.`
        : !analysis
          ? `${roundLabel} has no song loaded yet, so there is no timeline. Upload the round's song first, then save.`
          : null;
  const saveWarnings: string[] = [];
  if (show && analysis && show.durationMs / 1000 > analysis.duration + 0.05) {
    saveWarnings.push(
      `The imported show is ${(show.durationMs / 1000).toFixed(1)} s but this round's song is ${analysis.duration.toFixed(1)} s, so the last keyframes will sit past the end of the song.`,
    );
  }
  if (preparedSave && preparedSave.brightnessLost > 0) {
    saveWarnings.push(
      `${preparedSave.brightnessLost} keyframe(s) dim a pin that this project does not mark as analog, so their brightness cannot be stored and they will be full brightness.`,
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className={pillClass}
          title="Preview a light show from an Arduino .ino file exported by IParol Synapse. Nothing in your project is changed."
        >
          Import Arduino Animation
        </button>
        {started && (
          <span className="text-xs text-fg-muted">
            Showing a temporary imported preview, not your keyframes.
          </span>
        )}
      </div>

      {savedCount !== null && (
        <p role="status" className="text-xs text-fg">
          Saved {savedCount.toLocaleString()} keyframes to {roundLabel}. They
          are on the timeline below. Use Undo to take them back.
        </p>
      )}

      {open && (
        <div className="flex flex-col gap-3 rounded-xl bg-surface p-4">
          <p className="text-xs text-fg-muted">
            Choose a .ino file that IParol Synapse exported. It is read in your
            browser only. Your keyframes, pins and saved project are not
            changed, and the imported animation is not saved.
          </p>
          <input
            ref={fileInput}
            type="file"
            accept=".ino,.txt,.cpp,.c,.h"
            onChange={(e) => void onFile(e.target.files?.[0])}
            className="text-xs text-fg-soft"
            aria-label="Arduino .ino file"
          />

          {errors.length > 0 && (
            <div
              role="alert"
              className="rounded-lg border border-line p-3 text-xs text-fg"
            >
              <p className="mb-1 font-semibold">Could not import this file</p>
              <ul className="list-disc pl-4">
                {errors.map((e, i) => (
                  <li key={i}>{e}</li>
                ))}
              </ul>
            </div>
          )}

          {show && plan && loaded && (
            <div className="flex flex-col gap-2 text-xs text-fg-soft">
              <p className="font-semibold text-fg">{loaded.fileName}</p>
              <ul className="flex flex-col gap-0.5">
                <li>
                  Data tables:{" "}
                  {show.tables.map((t) => `${t.name} (${t.bytes} bytes)`).join(", ")}
                  {" · "}declared {show.declaredBytes} bytes
                </li>
                <li>
                  Pins in the export:{" "}
                  {show.pins.map(formatPin).join(", ") || "none"}
                </li>
                <li>
                  Decoded light changes: {show.events.length.toLocaleString()} (
                  {show.commandCounts.onOff} on/off, {show.commandCounts.level}{" "}
                  dim-level)
                </li>
                <li>
                  Duration: {fmt(show.durationMs)}
                  {show.loopLengthMs !== null && " (loop version)"}
                </li>
                <li>
                  Dimmed pins:{" "}
                  {show.dimPins.length > 0
                    ? show.dimPins.map(formatPin).join(", ")
                    : "none"}
                </li>
                <li>
                  Tricolor LEDs drawn from this project's settings:{" "}
                  {plan.groups.length > 0
                    ? plan.groups.map((g) => g.pins.map(formatPin).join("+")).join(", ")
                    : "none"}{" "}
                  (a sketch does not record which pins form a tricolor LED)
                </li>
              </ul>

              {plan.problems.length > 0 && (
                <div
                  role="alert"
                  className="rounded-lg border border-line p-3 text-fg"
                >
                  <p className="mb-1 font-semibold">
                    This project cannot draw the export yet
                  </p>
                  <ul className="list-disc pl-4">
                    {plan.problems.map((p, i) => (
                      <li key={i}>{p}</li>
                    ))}
                  </ul>
                </div>
              )}
              {[...fileWarnings, ...plan.warnings].length > 0 && (
                <div className="rounded-lg border border-line p-3">
                  <p className="mb-1 font-semibold text-fg">Warnings</p>
                  <ul className="list-disc pl-4">
                    {[...fileWarnings, ...plan.warnings].map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="text-fg-muted">
                The file keeps the lights and their timing, not your original
                keyframes or transitions, and it has no audio. Playback uses
                the timing in the file only.
              </p>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={start}
                  disabled={!canStart}
                  className={pillClass}
                >
                  Start imported preview
                </button>
                <button type="button" onClick={discard} className={pillClass}>
                  Discard import
                </button>
              </div>

              <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
                <p className="font-semibold text-fg">Save to {roundLabel}</p>
                <p className="text-fg-muted">
                  Optional. This turns the imported lights into ordinary
                  keyframes on {roundLabel}
                  {preparedSave
                    ? ` (${preparedSave.frames.length.toLocaleString()} "Hold" keyframes, one for each moment a light changes)`
                    : ""}
                  . They are the show as exported, not your original keyframes
                  or transitions, and timing is set to Manual so every
                  keyframe keeps its exact time. You can undo it with Undo.
                </p>
                {saveBlock ? (
                  <p className="text-fg">{saveBlock}</p>
                ) : (
                  <>
                    {saveWarnings.length > 0 && (
                      <ul className="list-disc pl-4">
                        {saveWarnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    )}
                    {!confirmSave ? (
                      <div>
                        <button
                          type="button"
                          onClick={() => setConfirmSave(true)}
                          className={pillClass}
                        >
                          Save as keyframes…
                        </button>
                      </div>
                    ) : (
                      <div
                        role="alertdialog"
                        className="flex flex-col gap-2 text-fg"
                      >
                        <p>
                          Save {preparedSave?.frames.length.toLocaleString()}{" "}
                          keyframes to {roundLabel}? It is empty now, so
                          nothing is replaced.
                        </p>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={saveToRound}
                            className={pillClass}
                          >
                            Yes, save to {roundLabel}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmSave(false)}
                            className={pillClass}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {started && show && plan && (
        <div className="flex flex-col gap-3 rounded-xl border border-line p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-xs font-semibold text-fg">
              Imported preview (temporary)
            </p>
            <p className="text-xl tabular-nums text-fg">
              {fmt(timeMs)}{" "}
              <span className="text-xs text-fg-muted">/ {fmt(show.durationMs)}</span>
            </p>
          </div>

          <ParolPreview
            node={plan.node}
            litPins={frame.litPins}
            levels={frame.levels}
            tricolorColors={frame.tricolorColors}
            allowPinLabels
          />

          <input
            type="range"
            min={0}
            max={show.durationMs}
            step={1}
            value={Math.min(timeMs, show.durationMs)}
            onChange={(e) => scrub(Number(e.target.value))}
            aria-label="Imported preview position"
            className="w-full cursor-pointer accent-pine"
          />

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={pillClass}
              onClick={() => {
                if (!playing && timeMs >= show.durationMs) {
                  player?.seek(0);
                  setTimeMs(0);
                }
                setPlaying((p) => !p);
              }}
            >
              {playing ? "Pause" : "Play"}
            </button>
            <button
              type="button"
              className={pillClass}
              onClick={() => scrub(0)}
            >
              Restart
            </button>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-soft">
              <input
                type="checkbox"
                checked={loop}
                onChange={(e) => setLoop(e.target.checked)}
                className="h-4 w-4 cursor-pointer accent-pine"
              />
              Loop
            </label>
            <button type="button" className={pillClass} onClick={exit}>
              Exit imported preview
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default ImportedArduinoPanel;
