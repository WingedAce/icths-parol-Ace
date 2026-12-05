// Turns an imported Arduino show into ordinary keyframes, so the student can
// save it to a round. Pure: it only builds new Frame objects.
//
// What comes back is the show's OUTPUT, not the original editing: one "hold"
// keyframe for every moment a light changed (so a Fade that was exported as
// many small steps comes back as many keyframes). The original keyframes,
// transitions and in-between settings are not stored in an .ino.

import type { Frame, PinLevels, ProjectNode } from "../types";
import { createShowPlayer, type ArduinoShow } from "./arduinoImport.ts";
import { previewFrame, type ImportPlan } from "./arduinoPreview.ts";

export type FramesFromShow = {
  frames: Frame[];
  // Keyframes whose brightness could not be stored because the project does
  // not mark that pin as analog (the editor only stores levels for analog pins).
  brightnessLost: number;
};

export function framesFromShow(
  node: ProjectNode,
  show: ArduinoShow,
  plan: ImportPlan,
  makeId: () => string = () => crypto.randomUUID(),
): FramesFromShow {
  // Analog = what the REAL project says, not the drawing copy in `plan`.
  const analog = new Set(
    (node.pinMappings ?? [])
      .filter((m) => m.pinType === "analog")
      .map((m) => m.pin),
  );
  const player = createShowPlayer(show);
  const frames: Frame[] = [];
  let previous = JSON.stringify({ litPins: [] });
  let lost = 0;

  const times = [...new Set(show.events.map((e) => e.timeMs))];
  for (const t of times) {
    player.seek(t);
    const pf = previewFrame(plan, player.values());

    let levels: PinLevels | undefined;
    let dropped = false;
    for (const pin of pf.litPins) {
      const level = pf.levels?.[pin];
      if (level === undefined || level >= 99.5) continue;
      if (analog.has(pin)) {
        levels ??= {};
        levels[pin] = Math.max(1, Math.round(level));
      } else {
        dropped = true;
      }
    }
    if (dropped) lost++;

    const body: Pick<Frame, "litPins" | "levels" | "tricolors"> = {
      litPins: pf.litPins,
    };
    if (levels) body.levels = levels;
    if (pf.tricolorColors) body.tricolors = pf.tricolorColors;

    const signature = JSON.stringify(body);
    if (signature === previous) continue;
    previous = signature;

    frames.push({
      id: makeId(),
      kind: "key",
      time: t / 1000,
      ...body,
      transition: "hold",
    });
  }
  return { frames, brightnessLost: lost };
}
