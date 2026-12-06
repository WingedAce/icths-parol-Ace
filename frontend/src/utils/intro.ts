// An intro placed in front of a round's song. Unlike the outro (which only
// makes the song's own timeline longer), the intro is a separate piece with
// its own length and its own sound. The song's beats, sections and keyframes
// are never touched: the Preview just plays the intro first and draws it
// attached to the start of the main timeline.

import type { IntroSettings } from "../types";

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
