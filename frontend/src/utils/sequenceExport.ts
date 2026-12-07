import type {
  AudioAnalysis,
  Frame,
  PinMapping,
  TricolorGroup,
  Zone,
} from "../types";
import { buildInbetweens } from "./audioTiming";
import { segmentBpmAt } from "./bpmChanges";
import {
  groupOfPin,
  isPwmPin,
  pinPositions,
  levelOf,
  tricolorColor,
  FULL_LEVEL,
  PIN_COLORS,
} from "./pins";

// ---- Compact show format ----
// The show is stored on the Arduino as a stream of bytes, not 4-byte rows:
//   0x00-0xFB  one light change: (pin * 2) + 1 for ON (255), (pin * 2) for OFF (0)
//   0xFC pin v one light change with any other value (dim levels)
//   0xFD w     wait w ms (1-255) before the changes that follow
//   0xFE lo hi wait lo + hi * 256 ms (256-65535) before the changes that follow
// Most changes happen at the same instant as the one before and are plain
// on/off, so they cost a single byte.
export const TABLE_BITS = 14;
export const BYTES_PER_TABLE = 1 << TABLE_BITS; // each table must stay under 32KB
// Mega flash is 253,952 bytes and the sketch's own code takes about 4,500.
export const MAX_SHOW_BYTES = 245000;

export function packShow(
  events: { timeMs: number; pin: number; value: number }[],
): number[] {
  const out: number[] = [];
  let previousMs = 0;
  for (const e of events) {
    let wait = e.timeMs - previousMs;
    while (wait > 65535) {
      out.push(0xfe, 0xff, 0xff);
      wait -= 65535;
    }
    if (wait > 255) out.push(0xfe, wait & 0xff, wait >> 8);
    else if (wait > 0) out.push(0xfd, wait);
    if ((e.value === 0 || e.value === 255) && e.pin >= 0 && e.pin <= 125) {
      out.push(e.pin * 2 + (e.value === 255 ? 1 : 0));
    } else {
      out.push(0xfc, e.pin, e.value);
    }
    previousMs = e.timeMs;
  }
  return out;
}

export type SketchEvent = {
  timeMs: number;
  pin: number;
  value: number;
  note: string;
};

export type SequenceBuild = {
  events: SketchEvent[];
  dimmablePins: number[];
  tricolor: { id: string; pins: [number, number, number]; color: string }[];
  warnings: string[];
  // Size of the show once packed for the Arduino (see packShow).
  showBytes: number;
  // How long the intro runs before the song's lights start (0 = no intro).
  introMs: number;
};

// The intro's part of a show: its own keyframes and beat grid. Its lights run
// first, from 0 to `seconds`, then the song's lights follow (see buildSequence).
export type IntroPart = {
  seconds: number;
  analysis: AudioAnalysis;
  frames: Frame[];
};

const TRICOLOR_MIX_COLOR = true;

const LED_MIX: Record<string, [number, number, number]> = {
  "#ff4d4d": [255, 0, 0],
  "#0a9bff": [0, 0, 255],
  "#ffd60a": [255, 170, 0],
  "#34c759": [0, 255, 0],
  "#ff8a1f": [255, 60, 0],
  "#ffffff": [255, 255, 255],
  "#ff6fb5": [255, 30, 110],
  "#b86bff": [150, 0, 255],
};

const colorName = (hex: string) =>
  PIN_COLORS.find((c) => c.hex.toLowerCase() === hex.toLowerCase())?.name ??
  hex;

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [255, 255, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const toValue = (level: number) =>
  Math.max(0, Math.min(255, Math.round((level * 255) / FULL_LEVEL)));

export function buildSequence(
  analysis: AudioAnalysis | undefined,
  frames: Frame[],
  pinMappings: PinMapping[],
  tricolorGroups: TricolorGroup[],
  zones: Zone[] = [],
  intro?: IntroPart,
): SequenceBuild {
  const warnings: string[] = [];

  const pins = Array.from(new Set(pinMappings.map((m) => m.pin))).sort(
    (a, b) => a - b,
  );
  const analog = new Set(
    pinMappings.filter((m) => m.pinType === "analog").map((m) => m.pin),
  );
  const inTricolor = new Set(
    tricolorGroups
      .filter((g) => g.pins.every((p) => pins.includes(p)))
      .flatMap((g) => g.pins),
  );
  const dimmable = new Set(
    pins.filter(
      (p) =>
        isPwmPin(p) &&
        (analog.has(p) || (TRICOLOR_MIX_COLOR && inTricolor.has(p))),
    ),
  );

  for (const p of pins) {
    if (TRICOLOR_MIX_COLOR && inTricolor.has(p) && !isPwmPin(p)) {
      warnings.push(
        `Pin ${p} is part of a tricolor LED but has no PWM on the Mega, so that color leg can only be fully on or off and the mixed color will be approximate. Use pins 2-13 or 44-46 for tricolor LEDs.`,
      );
    } else if (analog.has(p) && !isPwmPin(p)) {
      warnings.push(
        `Pin ${p} is set to dim but it has no PWM on the Mega, so on the board it will only switch on and off.`,
      );
    }
  }

  const groups = tricolorGroups
    .filter((g) => g.pins.every((p) => pins.includes(p)))
    .map((g) => ({
      id: g.id,
      pins: [...g.pins].sort((a, b) => a - b) as [number, number, number],
      color: tricolorColor(g, undefined),
    }));

  // The intro only counts if it has keyframes inside its own length. Keyframes
  // past the end of the intro (it was made shorter later) are ignored.
  const introFrames = intro
    ? intro.frames.filter((f) => f.time <= intro.seconds + 0.001)
    : [];
  const introMs = intro ? Math.round(intro.seconds * 1000) : 0;
  const hasIntroShow = intro !== undefined && introFrames.length > 0;
  const hasSongShow = analysis !== undefined && frames.length > 0;

  if (!hasIntroShow && !hasSongShow) {
    return {
      events: [],
      dimmablePins: Array.from(dimmable),
      tricolor: groups,
      warnings,
      showBytes: 0,
      introMs,
    };
  }

  // One piece of the show: the intro, then the song (shifted by the intro's
  // length). Each has its own keyframes, in-betweens and beat grid.
  const positions = pinPositions(zones, pinMappings);
  const buildPart = (
    partAnalysis: AudioAnalysis,
    partFrames: Frame[],
    offsetMs: number,
    label: string,
  ) => {
    const keys = [...partFrames].sort((a, b) => a.time - b.time);
    const inbetweens = buildInbetweens(
      partAnalysis,
      keys,
      analog,
      groups,
      positions,
    );
    return {
      analysis: partAnalysis,
      all: [...keys, ...inbetweens].sort((a, b) => a.time - b.time),
      offsetMs,
      label,
      firstKeyTime: keys.length > 0 ? keys[0].time : 0,
    };
  };

  const parts = [
    ...(hasIntroShow && intro
      ? [buildPart(intro.analysis, introFrames, 0, "intro")]
      : []),
    ...(hasSongShow && analysis
      ? [buildPart(analysis, frames, introMs, "")]
      : []),
  ];

  const noteFor = (partAnalysis: AudioAnalysis, label: string, t: number) => {
    const beats = partAnalysis.beatTimes;
    const section =
      partAnalysis.sections.find((s) => t >= s.start && t < s.end) ??
      partAnalysis.sections[partAnalysis.sections.length - 1];
    const sectionNo = section ? partAnalysis.sections.indexOf(section) + 1 : 0;
    let best = -1;
    let bestDistance = Infinity;
    beats.forEach((b, i) => {
      const d = Math.abs(b - t);
      if (d < bestDistance) {
        bestDistance = d;
        best = i;
      }
    });
    const noteParts = [`${label ? label + " " : ""}${t.toFixed(2)}s`];
    if (best >= 0 && bestDistance < 0.05) noteParts.push(`beat ${best + 1}`);
    if (section && !label) {
      const bpmHere = partAnalysis.tempoSegments
        ? segmentBpmAt(partAnalysis.tempoSegments, t)
        : section.bpm;
      noteParts.push(
        `section ${sectionNo} (${Math.round(bpmHere * 10) / 10} BPM)`,
      );
    }
    return noteParts.join(" · ");
  };

  const current = new Map<number, number>(pins.map((p) => [p, 0]));
  const events: SketchEvent[] = [];

  const emit = (timeMs: number, pin: number, wanted: number, note: string) => {
    const value = dimmable.has(pin) ? wanted : wanted >= 128 ? 255 : 0;
    if (current.get(pin) === value) return;
    current.set(pin, value);
    events.push({ timeMs, pin, value, note });
  };

  for (const part of parts) {
    // The intro is over and the song's first keyframe comes later than the
    // song's start: the lights are off until then (same as in the preview).
    if (part.label === "" && hasIntroShow && part.firstKeyTime > 0.0005) {
      for (const pin of pins) emit(introMs, pin, 0, "intro ends");
    }
  for (const frame of part.all) {
    const timeMs = Math.max(0, Math.round(frame.time * 1000)) + part.offsetMs;
    const lit = new Set(frame.litPins);
    const tricolorNote = groups
      .filter((g) => g.pins.some((p) => lit.has(p)))
      .map(
        (g) =>
          `tricolor ${g.pins.join("+")}: ${colorName(tricolorColor(g, frame.tricolors))}`,
      )
      .join(" · ");
    const note = [noteFor(part.analysis, part.label, frame.time), tricolorNote]
      .filter((part) => part.length > 0)
      .join(" · ");

    for (const pin of pins) {
      if (groupOfPin(groups, pin)) continue;
      const level = lit.has(pin)
        ? analog.has(pin)
          ? levelOf(frame.levels, pin)
          : FULL_LEVEL
        : 0;
      emit(timeMs, pin, toValue(level), note);
    }

    for (const g of groups) {
      const onPins = g.pins.filter((p) => lit.has(p));
      const level =
        onPins.length === 0
          ? 0
          : Math.max(
              ...onPins.map((p) =>
                analog.has(p) ? levelOf(frame.levels, p) : FULL_LEVEL,
              ),
            );
      const colorHex = tricolorColor(g, frame.tricolors);
      const rgb = LED_MIX[colorHex.toLowerCase()] ?? hexToRgb(colorHex);
      g.pins.forEach((pin, i) => {
        const value = TRICOLOR_MIX_COLOR
          ? Math.round((rgb[i] * level) / FULL_LEVEL)
          : level === 0
            ? 0
            : toValue(level);
        emit(timeMs, pin, value, note);
      });
    }
  }
  }

  // If only the intro has keyframes, the lights go off when it ends.
  if (!hasSongShow) {
    for (const pin of pins) emit(introMs, pin, 0, "intro ends");
  }

  const lastMs = events.length > 0 ? events[events.length - 1].timeMs : 0;
  const endMs = Math.max(
    lastMs,
    introMs + (analysis ? Math.round(analysis.duration * 1000) : 0),
  );
  for (const pin of pins) {
    if ((current.get(pin) ?? 0) !== 0) {
      current.set(pin, 0);
      events.push({ timeMs: endMs, pin, value: 0, note: "song ends" });
    }
  }

  const showBytes = packShow(events).length;
  if (showBytes > MAX_SHOW_BYTES) {
    warnings.push(
      `This show has ${events.length.toLocaleString()} light changes, which pack to about ${Math.ceil(showBytes / 1024)} KB, but the Arduino Mega only has room for about ${Math.floor(MAX_SHOW_BYTES / 1024)} KB (the sketch will not fit in its flash). Most come from Fade and Alternate transitions, or a high Custom in-between count: every in-between that changes a pin adds a change. Lower the in-between count on those keyframes, or use Hold, Ripple or a sweep preset, which change each pin only once.`,
    );
  }

  return {
    events,
    dimmablePins: Array.from(dimmable).sort((a, b) => a - b),
    tricolor: groups,
    warnings,
    showBytes,
    introMs,
  };
}
