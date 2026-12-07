import { useState } from "react";

import type { IntroSettings } from "../types";
import { deleteAudio, saveAudio } from "../lib/audioStore";
import {
  clampIntroSeconds,
  MAX_INTRO_SECONDS,
  newIntroAudioKey,
} from "../utils/intro";

type IntroPanelProps = {
  intro?: IntroSettings;
  // undefined removes the intro completely.
  onChange: (intro: IntroSettings | undefined) => void;
};

// How long a sound file is, in seconds (0 if the browser cannot tell).
function readDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (value: number) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(value) ? value : 0);
    };
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(0);
    audio.src = url;
  });
}

// The intro section of the Song tab: how long the intro is (0 to 25 seconds,
// 0 means no intro) and the sound that plays during it.
export default function IntroPanel({ intro, onChange }: IntroPanelProps) {
  const seconds = intro?.seconds ?? 0;
  const hasFrames = (intro?.frames?.length ?? 0) > 0;
  // What is being typed in the box (null = not typing, show the real length).
  const [typed, setTyped] = useState<string | null>(null);
  const text = typed ?? String(seconds);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function setLength(raw: number) {
    const next = clampIntroSeconds(raw);
    setNote(
      raw > MAX_INTRO_SECONDS
        ? `The longest an intro can be is ${MAX_INTRO_SECONDS} seconds.`
        : "",
    );
    if (next === 0 && !intro?.audioKey && !hasFrames) {
      // Nothing left to keep: no length, no sound and no keyframes is simply
      // no intro.
      onChange(undefined);
      return;
    }
    onChange({ ...intro, seconds: next });
  }

  async function handleFile(file: File) {
    setError(null);
    setBusy(true);
    try {
      const key = intro?.audioKey ?? newIntroAudioKey();
      await saveAudio(key, file);
      // First sound and no length yet: make the intro as long as the sound
      // (up to the 25 second limit). The student can change it afterwards.
      const length =
        seconds > 0
          ? seconds
          : clampIntroSeconds(Math.round((await readDuration(file)) * 10) / 10);
      onChange({
        ...intro,
        seconds: length,
        audioFileName: file.name,
        audioKey: key,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "The sound could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  async function removeSound() {
    if (!intro?.audioKey) return;
    setError(null);
    await deleteAudio(intro.audioKey).catch(() => {});
    const rest: IntroSettings = { ...intro };
    delete rest.audioKey;
    delete rest.audioFileName;
    if (seconds > 0 || hasFrames) {
      onChange({ ...rest, seconds });
    } else {
      onChange(undefined);
    }
  }

  async function removeIntro() {
    if (
      hasFrames &&
      !window.confirm(
        "This also deletes the keyframes you made in the intro. Remove the intro?",
      )
    ) {
      return;
    }
    if (intro?.audioKey) await deleteAudio(intro.audioKey).catch(() => {});
    setNote("");
    onChange(undefined);
  }

  return (
    <div className="mt-8 border-t border-line pt-6">
      <p className="text-xs text-fg-muted">Intro</p>
      <p className="mt-1 text-xs text-fg-muted">
        An optional lead-in before the song. It has its own length (up to{" "}
        {MAX_INTRO_SECONDS} seconds) and its own sound, and it never moves
        your beats or keyframes. The Preview plays it first and shows it
        attached to the start of the timeline. Add its keyframes on the
        Preview tab with Edit intro.
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <label className="text-xs text-fg-soft" htmlFor="intro-seconds">
          Length
        </label>
        <input
          id="intro-seconds"
          type="number"
          min={0}
          max={MAX_INTRO_SECONDS}
          step={0.1}
          inputMode="decimal"
          value={text}
          onChange={(event) => {
            setTyped(event.target.value);
            if (event.target.value.trim() === "") return;
            setLength(Number(event.target.value));
          }}
          onBlur={() => setTyped(null)}
          className="w-24 rounded-lg bg-elevated px-3 py-1.5 text-sm tabular-nums text-fg outline-none focus:ring-1 focus:ring-line-hover"
        />
        <span className="text-xs text-fg-muted">seconds</span>
        {seconds > 0 && (
          <button
            type="button"
            onClick={removeIntro}
            className="cursor-pointer text-xs text-fg-muted underline hover:text-fg"
          >
            Remove intro
          </button>
        )}
      </div>

      <input
        type="range"
        min={0}
        max={MAX_INTRO_SECONDS}
        step={0.1}
        value={seconds}
        onChange={(event) => setLength(Number(event.target.value))}
        aria-label="Intro length in seconds"
        className="mt-3 w-full accent-pine"
      />
      <p className="mt-1 text-xs text-fg-muted">
        {seconds > 0
          ? `Intro: ${seconds} second${seconds === 1 ? "" : "s"}${
              hasFrames
                ? ` · ${intro?.frames?.length} keyframe${intro?.frames?.length === 1 ? "" : "s"} (keyframes past the end are ignored)`
                : ""
            }`
          : "No intro. Set a length above, or upload a sound."}
        {note && <span className="text-warn"> {note}</span>}
      </p>

      {/* Upload tab for the intro sound */}
      <div className="mt-4 rounded-xl bg-elevated px-4 py-3">
        <p className="text-xs text-fg-muted">Intro sound</p>
        {intro?.audioFileName ? (
          <p className="mt-1 break-all text-sm text-fg">{intro.audioFileName}</p>
        ) : (
          <p className="mt-1 text-xs text-fg-muted">
            No sound yet. The intro will play silently.
          </p>
        )}
        <div className="mt-3 flex flex-col gap-2">
          <label
            className={`block w-full rounded-full bg-surface px-4 py-2 text-center text-xs text-fg-soft transition hover:bg-line-strong hover:text-fg ${
              busy ? "pointer-events-none opacity-60" : "cursor-pointer"
            }`}
          >
            {busy
              ? "Saving…"
              : intro?.audioFileName
                ? "Replace with a different sound"
                : "Upload intro sound"}
            <input
              type="file"
              accept="audio/*"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void handleFile(file);
              }}
            />
          </label>
          {intro?.audioKey && (
            <button
              type="button"
              onClick={removeSound}
              className="w-full cursor-pointer rounded-full bg-surface px-4 py-2 text-xs text-fg-muted transition hover:bg-line-strong hover:text-fg"
            >
              Remove sound
            </button>
          )}
        </div>
        <p className="mt-2 text-xs text-fg-muted">
          If the sound is longer than the intro, it is cut off when the intro
          ends. If it is shorter, the rest of the intro is silent.
        </p>
        {error && <p className="mt-2 text-xs text-warn">{error}</p>}
      </div>
    </div>
  );
}
