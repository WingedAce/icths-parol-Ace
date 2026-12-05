// Turns decoded Arduino pin values into what ParolPreview draws (litPins,
// levels, tricolorColors), using the parol's CURRENT zones, pin mappings and
// tricolor groups. It only reads the project: it returns a derived copy of the
// node for drawing and never writes anything back.
//
// It undoes what sequenceExport.ts buildSequence() did when it made the values:
//   plain pin       value = on ? (analog ? level*255/100 : 255) : 0
//   tricolor LED    value of leg i = rgb[i] * level / 100, with the legs in
//                   ascending pin order (g.pins sorted) and rgb from the
//                   LED color. Every palette color has a channel at 255, so
//                   max(values) = level*255/100 and values / max gives the color.

import type { PinLevels, PinMapping, ProjectNode, TricolorGroup } from "../types";
import type { ArduinoShow } from "./arduinoImport.ts";
import { FULL_LEVEL, PIN_COLORS, formatPin, isPwmPin } from "./pins.ts";

export type ImportPlan = {
  // Copy of the group node used only for drawing the import. Differences from
  // the real node: tricolor legs / dimmed pins are marked analog, and only the
  // tricolor groups the export could have used are kept.
  node: ProjectNode;
  // Tricolor LEDs from the workspace whose three pins are all in the export.
  groups: { id: string; pins: [number, number, number] }[];
  // Pins in the export that have no zone in this project (they are not drawn).
  unmappedPins: number[];
  // Pins mapped in this project but absent from the export.
  mappedButNotExported: number[];
  // Anything that stops the preview from being faithful.
  problems: string[];
  warnings: string[];
};

export type ImportedFrame = {
  litPins: number[];
  levels: PinLevels | undefined;
  tricolorColors: Record<string, string> | undefined;
};

const toHex = (rgb: number[]) =>
  "#" + rgb.map((c) => c.toString(16).padStart(2, "0")).join("");

// What the exporter sends to the three legs for each palette color. This is a
// COPY of LED_MIX in sequenceExport.ts (which is not exported and must not be
// edited here); tests/arduinoImport.test.ts fails if the two ever differ.
export const LED_MIX: Record<string, [number, number, number]> = {
  "#ff4d4d": [255, 0, 0],
  "#0a9bff": [0, 0, 255],
  "#ffd60a": [255, 170, 0],
  "#34c759": [0, 255, 0],
  "#ff8a1f": [255, 60, 0],
  "#ffffff": [255, 255, 255],
  "#ff6fb5": [255, 30, 110],
  "#b86bff": [150, 0, 255],
};

// The sketch carries the physical LED mix (red = 255,0,0) but the editor draws
// the palette color (red = #ff4d4d). Map a recovered mix back to the palette
// color the editor would have shown; anything else (a custom color picked in
// the editor is sent as its own RGB) is shown as the RGB itself.
function displayColor(mix: number[]): string {
  for (const c of PIN_COLORS) {
    const m = LED_MIX[c.hex.toLowerCase()];
    if (m && m.every((v, i) => Math.abs(v - mix[i]) <= 12)) return c.hex;
  }
  return toHex(mix);
}

// What the Arduino core does with analogWrite() on a pin without PWM: below
// 128 it is LOW, otherwise HIGH.
const boardValue = (pin: number, v: number) =>
  isPwmPin(pin) ? v : v >= 128 ? 255 : 0;

export function planImportPreview(
  node: ProjectNode,
  show: ArduinoShow,
): ImportPlan {
  const problems: string[] = [];
  const warnings: string[] = [];
  const mappings: PinMapping[] = node.pinMappings ?? [];
  const exported = new Set(show.pins);
  const mapped = new Set(mappings.map((m) => m.pin));

  if (!node.imageDataUrl) {
    problems.push("This project has no parol drawing, so there is nothing to light up.");
  }
  if ((node.zones ?? []).length === 0) {
    problems.push("This project has no detected zones (Zone Map tab).");
  }
  if (mappings.length === 0) {
    problems.push("This project has no pin assignments (Zone Map tab).");
  }

  const unmappedPins = show.pins.filter((p) => !mapped.has(p));
  const mappedButNotExported = [...mapped]
    .filter((p) => !exported.has(p))
    .sort((a, b) => a - b);
  if (unmappedPins.length > 0) {
    problems.push(
      `Pin(s) ${unmappedPins.map(formatPin).join(", ")} are in the export but have no zone in this project, so they cannot be drawn. The pin assignments were probably changed after the export.`,
    );
  }
  if (mappedButNotExported.length > 0) {
    warnings.push(
      `Pin(s) ${mappedButNotExported.map(formatPin).join(", ")} are mapped in this project but were not in the export, so they stay off.`,
    );
  }

  // Same rule as the exporter: a group only counts when all three pins exist.
  const usable: TricolorGroup[] = (node.tricolorGroups ?? []).filter((g) =>
    g.pins.every((p) => exported.has(p)),
  );
  const skipped = (node.tricolorGroups ?? []).filter(
    (g) => !g.pins.every((p) => exported.has(p)),
  );
  if (skipped.length > 0) {
    warnings.push(
      `${skipped.length} tricolor LED(s) in this project use pins that are not in the export; they are drawn as plain pins.`,
    );
  }
  const groups = usable.map((g) => ({
    id: g.id,
    pins: [...g.pins].sort((a, b) => a - b) as [number, number, number],
  }));

  // The stream is the evidence for dimming: a PWM pin that the show writes at
  // a level other than 0/255 is dimmed even if the project now says digital.
  const inGroup = new Set(groups.flatMap((g) => g.pins));
  const forceAnalog = new Set<number>(inGroup);
  for (const p of show.dimPins) {
    if (inGroup.has(p)) continue;
    if (isPwmPin(p)) {
      forceAnalog.add(p);
      const m = mappings.find((x) => x.pin === p);
      if (m && m.pinType !== "analog") {
        warnings.push(
          `Pin ${formatPin(p)} is dimmed in the export but marked digital in this project. It is drawn dimmed anyway.`,
        );
      }
    } else {
      warnings.push(
        `Pin ${formatPin(p)} is written with a dim level but has no PWM on the Mega, so the board only switches it on or off (at 128 and above).`,
      );
    }
  }
  for (const g of groups) {
    for (const p of g.pins) {
      if (!isPwmPin(p)) {
        warnings.push(
          `Tricolor leg on pin ${formatPin(p)} has no PWM, so its color on the board is only approximate.`,
        );
      }
    }
  }

  const drawNode: ProjectNode = {
    ...node,
    tricolorGroups: usable,
    pinMappings: mappings.map((m) =>
      forceAnalog.has(m.pin) && m.pinType !== "analog"
        ? { ...m, pinType: "analog" }
        : m,
    ),
  };

  return {
    node: drawNode,
    groups,
    unmappedPins,
    mappedButNotExported,
    problems,
    warnings,
  };
}

export function previewFrame(
  plan: ImportPlan,
  values: ReadonlyMap<number, number>,
): ImportedFrame {
  const lit = new Set<number>();
  const levels: PinLevels = {};
  const colors: Record<string, string> = {};
  const inGroup = new Set(plan.groups.flatMap((g) => g.pins));

  for (const g of plan.groups) {
    const legs = g.pins.map((p) => boardValue(p, values.get(p) ?? 0));
    const max = Math.max(...legs);
    if (max === 0) continue;
    // The editor treats the three legs as one unit: all lit together.
    for (const p of g.pins) {
      lit.add(p);
      levels[p] = (max * FULL_LEVEL) / 255;
    }
    colors[g.id] = displayColor(legs.map((c) => Math.round((c * 255) / max)));
  }

  for (const [pin, raw] of values) {
    if (inGroup.has(pin)) continue;
    const v = boardValue(pin, raw);
    if (v === 0) continue;
    lit.add(pin);
    if (v !== 255) levels[pin] = (v * FULL_LEVEL) / 255;
  }

  return {
    litPins: [...lit].sort((a, b) => a - b),
    levels: Object.keys(levels).length > 0 ? levels : undefined,
    tricolorColors: Object.keys(colors).length > 0 ? colors : undefined,
  };
}
