// A ready-made song that round 3 can load with one click, as if it had been
// uploaded. Its files live in public/presets/ (the mp3 plus the saved result
// of the audio analysis for the window below), so no analysis server is
// needed. The full mp3 is stored; clip_start in the analysis says which part
// of it the round uses.

export type PresetSong = {
  id: string;
  title: string;
  // Shown on the button, including the part of the song that is used.
  label: string;
};

export const ROUND_3_PRESET: PresetSong = {
  id: "ligligan-parul",
  title: "Ligligan Parul",
  label: "Ligligan Parul (0:03 – 2:03)",
};
