// An intro placed in front of a round's song. Unlike the outro (which only
// makes the song's own timeline longer), the intro is a separate piece with
// its own length and its own sound. The song's beats, sections and keyframes
// are never touched: the Preview just plays the intro first and draws it
// attached to the start of the main timeline.

import type { AudioAnalysis, IntroSettings, ProjectNode } from "../types";

export const MAX_INTRO_SECONDS = 25;

const round2 = (n: number) => Math.round(n * 100) / 100;

// Any number the user types becomes a length from 0 (no intro) to 25.
export function clampIntroSeconds(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return round2(Math.min(MAX_INTRO_SECONDS, Math.max(0, value)));
}

// How long the intro plays; 0 when there is none.
export function introSecondsOf(intro?: IntroSettings): number {
  return intro ? clampIntroSeconds(intro.seconds) : 0;
}

export function newIntroAudioKey(): string {
  return `intro-${crypto.randomUUID()}`;
}

// ---- Keyframes in the intro ----
// The keyframe editor needs a beat grid, so the intro gets a small made-up
// "analysis": one section, and beats at the song's BPM (120 if there is no
// song yet) counted from the start of the intro. BPM change points on the
// intro (intro.bpmChanges) work on top of it, like on a song.

const DEFAULT_INTRO_BPM = 120;

export function introAnalysisOf(
  intro: IntroSettings | undefined,
  songBpm?: number,
): AudioAnalysis | undefined {
  const seconds = introSecondsOf(intro);
  if (seconds <= 0) return undefined;
  const bpm =
    songBpm && Number.isFinite(songBpm) && songBpm > 0
      ? Math.round(songBpm * 10) / 10
      : DEFAULT_INTRO_BPM;
  const step = 60 / bpm;
  const beatTimes: number[] = [];
  for (let t = 0; t <= seconds + 1e-6; t += step) {
    beatTimes.push(Math.round(t * 1000) / 1000);
  }
  return {
    duration: seconds,
    bpm,
    beatTimes,
    tempoCurve: beatTimes.map((time) => ({ time, bpm })),
    energyCurve: [
      { time: 0, energy: 0.5 },
      { time: seconds, energy: 0.5 },
    ],
    sections: [{ id: "intro", start: 0, end: seconds, energy: 0.5, bpm }],
  };
}

// The intro as a stand-in song node, so the normal keyframe editor can edit it.
// It has its own id, its own sound and its own keyframes, and no intro.
export function introNodeOf(song: ProjectNode): ProjectNode | undefined {
  const intro = song.intro;
  const analysis = introAnalysisOf(intro, song.audioAnalysis?.bpm);
  if (!intro || !analysis) return undefined;
  return {
    ...song,
    id: `${song.id}:intro`,
    name: `${song.name} intro`,
    audioFileName: intro.audioFileName,
    audioAnalysis: analysis,
    frames: intro.frames ?? [],
    timingMode: intro.timingMode,
    bpmChanges: intro.bpmChanges,
    audioAnalysisOriginal: undefined,
    intro: undefined,
  };
}
