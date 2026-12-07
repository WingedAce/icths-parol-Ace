export type WorkspaceType = "batch" | "company";

export type Workspace = {
  id: string;
  name: string;
  type: WorkspaceType;
};

export type NodeType =
  | "section"
  | "parol"
  | "group"
  | "animation";

// A round's own layout (see ProjectNode.layout). `imageKey` names where its
// drawing is stored; the drawing itself is loaded separately.
export type RoundLayout = {
  zones: Zone[];
  pinMappings: PinMapping[];
  tricolorGroups?: TricolorGroup[];
  lostZonePins?: Record<number, number>;
  imageWidth?: number;
  imageHeight?: number;
  imageKey?: string;
};

// An intro in front of a round's song. It is its own piece: it has its own
// length (0 to 25 seconds) and its own sound file, and it never moves the
// song's beats or keyframes. The Preview plays it first and draws it attached
// to the start of the main timeline. See utils/intro.ts.
export type IntroSettings = {
  seconds: number;
  // Display name of the uploaded sound (sfx, voice-over ...).
  audioFileName?: string;
  // Where the sound file lives in the audio store.
  audioKey?: string;
  // The intro's own keyframes. Times run from 0 to `seconds` (the start of the
  // intro, not the song). Edited on the Preview tab's Intro view and played
  // before the song, also by the code generator.
  frames?: Frame[];
  // Same meaning as on the song: beat snapping or free placement, and BPM
  // change points, but for the intro's own beat grid.
  timingMode?: TimingMode;
  bpmChanges?: BpmChange[];
};

export type ProjectNode = {
  id: string;
  name: string;
  type: NodeType;
  parentId: string;
  // For a group's "animation" nodes: which round (1-3) this song and its
  // keyframes belong to. Missing means round 1, so old projects still load.
  round?: number;
  imageDataUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
  zones?: Zone[];
  pinMappings?: PinMapping[];
  // Sets of 3 pins merged into one tricolor LED (see TricolorGroup).
  tricolorGroups?: TricolorGroup[];
  // For each zone that lost its pin (moved to another pin, or unassigned),
  // the pin it used to be on. Keyframes only remember pin numbers, so this is
  // how the website can offer to turn the zone back on with its new pin.
  lostZonePins?: Record<number, number>;
  // On a round's song slot only: this one round's OWN zone map / pins /
  // drawing, set when a developer migration brought in a round whose layout
  // differs from the group's. Missing = the round uses the group's layout.
  layout?: RoundLayout;
  // Audio analysis result, lives on the "animation" node — see
  // AudioAnalysis below. audioFileName is kept only for display (the
  // actual MP3 bytes are never stored, only the analysis result).
  audioFileName?: string;
  audioAnalysis?: AudioAnalysis;
  // Snapshot of what the backend originally detected, set once per
  // upload and never touched by ½×/⅔×/1.5×/2× corrections — lets the
  // student undo back to it even after several corrections.
  audioAnalysisOriginal?: AudioAnalysis;
  frames?: Frame[];
  // On a round's song slot: the optional intro (see IntroSettings).
  intro?: IntroSettings;
  // How keyframes are placed on this song's Preview timeline. Missing means
  // "beat" (the original behavior), so old projects still load.
  timingMode?: TimingMode;
  // Tempo changes the student set on the Preview timeline. The stored beats
  // (audioAnalysis) are never edited; the beat grid actually used is worked
  // out from them plus these (see utils/bpmChanges.ts).
  bpmChanges?: BpmChange[];
  // Set from the Developer Window. A locked group (design) cannot be opened,
  // edited or deleted by anyone until it is unlocked again.
  locked?: boolean;
  // A display name for the parol, set from the Developer Window. It is only a
  // label: `name` ("Group 3") stays as it is, because students open their
  // design by typing that group number on the home page.
  parolName?: string;
  // On a group's Practice slot (round 5): the transitions the group labelled
  // and saved, ready to be imported into the Special Round.
  transitions?: SavedTransition[];
  // On a group's Special Round slot (round 4): which "Remove Special Round
  // song" reset this slot has already been through (see specialRound.ts).
  specialEpoch?: number;
  // On a group's Timed mode slot (round 6): the (up to three) attempts the
  // group chose to keep in the logbook.
  logbook?: LogbookEntry[];
  // On a round's song slot: automatic copies of the keyframes (with their
  // transitions) taken the moment they were about to be wiped, newest last.
  // Only the last few are kept. See setNodeFrames and "Restore keyframes".
  frameBackups?: FrameBackup[];
};

// A safety copy of a song's keyframes, taken just before they were emptied.
export type FrameBackup = {
  id: string;
  savedAt: number;
  frames: Frame[];
  timingMode?: TimingMode;
  bpmChanges?: BpmChange[];
};

// One Timed mode attempt kept in the logbook: a full copy of the song's
// analysis and keyframes, so it still plays and makes code after the Timed
// mode slot is cleared for the next attempt. Its song file is copied to the
// audio store under logbookAudioId(id).
export type LogbookEntry = {
  id: string;
  savedAt: number;
  minutes: number;
  songName: string;
  frames: Frame[];
  audioAnalysis?: AudioAnalysis;
  timingMode?: TimingMode;
  bpmChanges?: BpmChange[];
};

// A group of keyframes labelled by the user as a reusable transition. The
// frames are full copies with times counted from the first one, so pasting
// them anywhere keeps the same gaps (same shape as the keyframe clipboard).
export type SavedTransition = {
  id: string;
  name: string;
  createdAt: number;
  frames: (Omit<Frame, "id" | "sectionId"> & { time: number })[];
};

export type AudioSection = {
  id: string;
  start: number;
  end: number;
  energy: number;
  bpm: number; // tempo measured inside this section
};

export type AudioAnalysis = {
  duration: number;
  // Only present when the source song was longer than the analysis cap
  // (see MAX_CLIP_SECONDS in backend/main.py) — tells the UI what window
  // of the original song this analysis actually covers.
  sourceDuration?: number;
  clipStart?: number;
  // Seconds added to the END of the timeline after analysis (an outro such as
  // a closing bell). Already included in `duration`; see utils/outro.ts.
  // Seconds added to the END of the timeline after analysis (an outro such as
  // a closing bell). Already included in `duration`; see utils/outro.ts.
  outroSeconds?: number;
  bpm: number;
  beatTimes: number[];
  tempoCurve: { time: number; bpm: number }[]; // local BPM at each beat
  energyCurve: { time: number; energy: number }[];
  sections: AudioSection[];
  // Derived, never saved: only present on the analysis returned by
  // effectiveAnalysis() when the song has BPM change points. One entry per
  // stretch of constant tempo, with the time it starts.
  tempoSegments?: TempoSegment[];
};

// "beat": new keyframes snap to the beat grid. "manual": keyframes can sit at
// any exact time and the beats are only a guide.
export type TimingMode = "beat" | "manual";

// From this beat on, the beat grid is regenerated at `bpm`.
export type BpmChange = {
  beatTime: number;
  bpm: number;
};

export type TempoSegment = {
  start: number;
  bpm: number;
};

export type Zone = {
  id: number;
  polygon: [number, number][];
  cx: number;
  cy: number;
};

// Digital pins are simply on or off. Analog (PWM) pins can also be dimmed.
// A pin with no pinType counts as digital, so old saved projects still load.
export type PinType = "digital" | "analog";

// Brightness of analog pins in percent, keyed by pin number. A pin that is
// missing from the object is at full brightness (100). Digital pins ignore it.
export type PinLevels = Record<number, number>;

export type PinMapping = {
  zoneId: number;
  pin: number;
  // The real color of the LEDs being soldered onto this pin — fixed at
  // soldering per the hardware spec, never software-controlled. Recorded
  // here purely so the on-screen zone map can preview the actual planned
  // parol instead of a generic placeholder color. Optional so existing
  // saved projects without a color yet still load fine.
  color?: string;
  // Belongs to the PIN: every zone on the same pin shares one type.
  pinType?: PinType;
  // How many LEDs sit inside this zone. A zone is not always one LED, so the
  // user types it in. Missing means 1, so old saved projects still load.
  ledCount?: number;
};

// Three pins merged into one tricolor LED. One tricolor LED is exactly one LED;
// merging never changes the LED count.
// The group has one color that the user can change in the previews; the
// zones of all three pins light up in that color.
export type TricolorGroup = {
  id: string;
  pins: [number, number, number];
  color?: string;
};

export type Session = {
  id: string;
  workspaceId: string;
  updatedAt: string;
};

// "manual" means the user built the in-between frames by hand; the others
// are presets that generate them. The last nine change the pins one unit at a
// time in an order that follows where the pins sit on the drawing (spin,
// outwards, inwards, wipes) or a fixed random order (scatter).
export type Transition =
  | "hold"
  | "ripple"
  | "alternate"
  | "fade"
  | "manual"
  | "spin-cw"
  | "spin-ccw"
  | "outwards"
  | "inwards"
  | "wipe-down"
  | "wipe-up"
  | "wipe-right"
  | "wipe-left"
  | "scatter";

// How many in-betweens a transition gets, and where they sit in time.
//   auto:   the preset's own default speed (sweeps use one in-between per pin
//           that changes; every other preset uses one per beat)
//   beat:   one in-between per beat
//   custom: the user picks how many, spread evenly between the keyframes
export type StepTiming = "auto" | "beat" | "custom";

// One hand-made in-between: which pins are on at one beat, and how bright
// the analog ones are.
export type ManualStep = {
  time: number;
  litPins: number[];
  levels?: PinLevels;
  // The color of each tricolor LED in this in-between, keyed by
  // TricolorGroup id. Missing means the first keyframe's colors.
  tricolors?: Record<string, string>;
};

export type Frame = {
  id: string;
  kind: "key" | "inbetween";
  sectionId?: string;
  time: number;
  litPins: number[];
  // Brightness of the analog pins that are on. Missing means full brightness.
  levels?: PinLevels;
  // The color of each tricolor LED in this frame, keyed by TricolorGroup id.
  // A group that is missing here uses the group's own color (white if none).
  tricolors?: Record<string, string>;
  // How this keyframe moves on to the next keyframe.
  transition?: Transition;
  // The in-betweens the user made by hand, one per beat between this
  // keyframe and the next. Only used while transition is "manual", but kept
  // when the user switches to a preset so their work isn't lost.
  manualSteps?: ManualStep[];
  // Timing of this keyframe's in-betweens. Missing means "auto".
  stepTiming?: StepTiming;
  // Only used while stepTiming is "custom": how many in-betweens, at most one
  // per millisecond between this keyframe and the next.
  stepCount?: number;
};
