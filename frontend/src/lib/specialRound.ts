// The Special Round's shared state, kept in Supabase so every device sees the
// same thing (see supabase/migrations/..._special_round*.sql): the manual
// unlock, the timer, the song and the SCHEDULED date the countdown ends. The
// schedule is set by a developer (Developer Window) and can be changed at any
// time. A manual unlock or lock never moves it, and saving a schedule always
// locks the round again.

import type { AudioAnalysis } from "../types";
import { ensureSession, supabase } from "./supabase";
import { notifySpecialRoundChanged } from "./specialRoundSignal";
import { clampDuration, DEFAULT_DURATION_MIN } from "./specialTimer";

// The one song every group uses in the Special Round. The mp3 is kept in the
// "audio" bucket under this id (see lib/audioStore.ts).
export const SPECIAL_SONG_ID = "special-round-song";

export type SpecialSong = {
  fileName: string;
  analysis: AudioAnalysis;
  /** What the backend first detected, for the tempo reset button. */
  original?: AudioAnalysis;
};

export { countdownAt, type Countdown } from "./specialSchedule";

export type SpecialRoundStatus = {
  /** The developer's manual unlock switch. */
  unlocked: boolean;
  /** How many times "Remove Special Round song" has been used. */
  epoch: number;
  /** Changes whenever the song is replaced; null when there is no song. */
  songVersion: string | null;
  /** Server clock minus this device's clock, in ms (0 if unknown). */
  clockOffset: number;
  /** Round length in minutes, shared by every group (default 15). */
  durationMin: number;
  /** Server time (ms) the official round was unlocked; null when locked. */
  runStartedAt: number | null;
  /**
   * The developers-only TEST RUN. The database only sends this to developers,
   * so for everyone else it is always null.
   */
  test: { active: boolean; startedAt: number | null } | null;
  /**
   * When the countdown ends (ms since 1970, set in Asia/Manila time by a
   * developer); null while no date has been set.
   */
  deadline: number | null;
  /** Counts the schedule saves; sent back so two developers can't clash. */
  scheduleVersion: number;
  /** Changes every time a completely new Special Round event is started. */
  eventId: string;
};

export async function fetchSpecialRoundStatus(): Promise<SpecialRoundStatus> {
  await ensureSession();
  const { data, error } = await supabase.rpc("special_round_status");
  if (error) throw error;
  const raw = data as {
    unlocked?: boolean;
    epoch?: number;
    song_version?: string | null;
    now?: string;
    now_ms?: number;
    duration_min?: number;
    run_started_at?: number | null;
    test?: { active?: boolean; started_at?: number | null } | null;
    deadline_ms?: number | null;
    schedule_version?: number;
    event_id?: string;
  } | null;
  // Prefer the exact millisecond clock; fall back to the older timestamp.
  const serverNow =
    typeof raw?.now_ms === "number"
      ? raw.now_ms
      : raw?.now
        ? Date.parse(raw.now)
        : NaN;
  return {
    unlocked: raw?.unlocked === true,
    epoch: typeof raw?.epoch === "number" ? raw.epoch : 0,
    songVersion: raw?.song_version ?? null,
    clockOffset: Number.isFinite(serverNow) ? serverNow - Date.now() : 0,
    durationMin: clampDuration(
      typeof raw?.duration_min === "number" ? raw.duration_min : DEFAULT_DURATION_MIN,
    ),
    runStartedAt:
      typeof raw?.run_started_at === "number" ? raw.run_started_at : null,
    test: raw?.test
      ? {
          active: raw.test.active === true,
          startedAt:
            typeof raw.test.started_at === "number" ? raw.test.started_at : null,
        }
      : null,
    deadline: typeof raw?.deadline_ms === "number" ? raw.deadline_ms : null,
    scheduleVersion:
      typeof raw?.schedule_version === "number" ? raw.schedule_version : 0,
    eventId: typeof raw?.event_id === "string" ? raw.event_id : "",
  };
}

/** Thrown when another developer saved a schedule after this one was loaded. */
export class ScheduleConflictError extends Error {
  constructor() {
    super("The schedule was changed by someone else.");
    this.name = "ScheduleConflictError";
  }
}

/**
 * Developer only (the database checks is_admin()). Sets or changes the moment
 * the countdown ends. It also LOCKS the Special Round again (the system
 * confirmation / unlock is needed once the countdown ends). It never touches
 * songs, keyframes, the timer length or a test run.
 */
export async function setSpecialRoundSchedule(
  targetMs: number,
  expectedVersion: number,
): Promise<void> {
  await ensureSession();
  const { error } = await supabase.rpc("special_round_schedule_set", {
    p_target_ms: targetMs,
    p_expected_version: expectedVersion,
  });
  if (error) {
    if (error.message?.includes("schedule_conflict")) {
      throw new ScheduleConflictError();
    }
    throw error;
  }
  void notifySpecialRoundChanged();
}

/**
 * Developer only. Removes the date (back to "no date set"). Like every schedule
 * change it locks the round again; it erases nothing.
 */
export async function clearSpecialRoundSchedule(
  expectedVersion: number,
): Promise<void> {
  await ensureSession();
  const { error } = await supabase.rpc("special_round_schedule_clear", {
    p_expected_version: expectedVersion,
  });
  if (error) {
    if (error.message?.includes("schedule_conflict")) {
      throw new ScheduleConflictError();
    }
    throw error;
  }
  void notifySpecialRoundChanged();
}

/**
 * Developer only. Starts a completely new Special Round event: erases every
 * group's Special Round work (and nothing else), locks the round, clears the
 * date and any test run. The shared song is kept. All or nothing.
 */
export async function startNewSpecialRoundEvent(): Promise<{
  deletedSlots: number;
}> {
  await ensureSession();
  const { data, error } = await supabase.rpc("special_round_new_event", {
    p_confirm: "NEW EVENT",
  });
  if (error) throw error;
  void notifySpecialRoundChanged();
  const raw = data as { deleted_slots?: number } | null;
  return { deletedSlots: raw?.deleted_slots ?? 0 };
}

/** Developer only (the database checks is_admin()). Sets the round length for every group. */
export async function setSpecialRoundDuration(minutes: number): Promise<void> {
  await ensureSession();
  const { error } = await supabase.rpc("special_round_set_duration", {
    p_minutes: clampDuration(minutes),
  });
  if (error) throw error;
  void notifySpecialRoundChanged();
}

/**
 * Developer only (the database checks is_admin()). Starts or ends the TEST
 * RUN. It never touches the unlock switch or the deadline.
 */
export async function setSpecialRoundTest(active: boolean): Promise<void> {
  await ensureSession();
  const { error } = await supabase.rpc("special_round_test_set", {
    p_active: active,
  });
  if (error) throw error;
  void notifySpecialRoundChanged();
}

/** Developer only (the database checks is_admin()). The only thing that lets groups use the round. */
export async function setSpecialRoundUnlocked(unlocked: boolean): Promise<void> {
  await ensureSession();
  const { error } = await supabase.rpc("special_round_set", {
    p_unlocked: unlocked,
  });
  if (error) throw error;
  void notifySpecialRoundChanged();
}

export async function fetchSpecialRoundSong(): Promise<SpecialSong | null> {
  await ensureSession();
  const { data, error } = await supabase.rpc("special_round_song_get");
  if (error) throw error;
  const raw = data as Partial<SpecialSong> | null;
  if (!raw || !raw.analysis) return null;
  return {
    fileName: raw.fileName ?? "",
    analysis: raw.analysis,
    original: raw.original,
  };
}

/** Developer only. Replaces the song for every group, or removes it (null). */
export async function setSpecialRoundSong(song: SpecialSong | null): Promise<void> {
  await ensureSession();
  const { error } = await supabase.rpc("special_round_set_song", {
    p_song: song,
  });
  if (error) throw error;
}

/**
 * Developer only. Removes the song AND makes every group clear its Special
 * Round keyframes (each group does it the next time it opens the round).
 * Replacing the song uses setSpecialRoundSong instead and keeps keyframes.
 */
export async function removeSpecialRoundSongAndKeyframes(): Promise<void> {
  await ensureSession();
  const { error } = await supabase.rpc("special_round_remove_song");
  if (error) throw error;
}

