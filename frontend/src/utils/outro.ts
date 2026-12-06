// A few extra seconds at the end of a song (an outro, e.g. the closing bell),
// added WITHOUT re-analyzing it. The analysis only covers the part of the song
// the backend analyzed, but the whole original file is stored, so when the
// song really has more audio after the clip we can just make the timeline
// longer. Beats, tempo and sections stay exactly where they are.

import type { AudioAnalysis } from "../types";

const round2 = (n: number) => Math.round(n * 100) / 100;

// The length of the analysis without any outro added.
export const baseDuration = (a: AudioAnalysis) =>
  round2(a.duration - (a.outroSeconds ?? 0));

// How many seconds of extra song actually exist after the analyzed part.
export function outroRoom(a: AudioAnalysis): number {
  if (a.sourceDuration === undefined) return 0;
  return Math.max(
    0,
    round2(a.sourceDuration - (a.clipStart ?? 0) - baseDuration(a)),
  );
}

// Sets the outro to `seconds` (0 removes it). Safe to call repeatedly: it
// always works from the analysis length without an outro. Never asks for more
// audio than the file has.
export function withOutro(a: AudioAnalysis, seconds: number): AudioAnalysis {
  const base = baseDuration(a);
  const extra = round2(Math.min(Math.max(0, seconds), outroRoom(a)));
  const last = a.sections.length - 1;
  const { outroSeconds: _drop, ...rest } = a;
  void _drop;
  return {
    ...rest,
    ...(extra > 0 ? { outroSeconds: extra } : {}),
    duration: round2(base + extra),
    // Only the last section grows, so earlier sections don't move.
    sections: a.sections.map((s, i) =>
      i === last ? { ...s, end: round2(base + extra) } : s,
    ),
  };
}
