import { useState } from "react";

import ConfirmDialog from "./ConfirmDialog";
import {
  clearSpecialRoundSchedule,
  ScheduleConflictError,
  setSpecialRoundSchedule,
  startNewSpecialRoundEvent,
} from "../lib/specialRound";
import {
  deadlineFromParts,
  deadlineReached,
  formatDeadline,
  partsFromDeadline,
} from "../lib/specialSchedule";
import { useServerNow, type useSpecialRound } from "../lib/useSpecialRound";

type Special = ReturnType<typeof useSpecialRound>;

const FIELD =
  "rounded-lg bg-elevated px-3 py-2 text-sm text-fg outline-none focus-visible:ring-2 focus-visible:ring-[#e6c15a]/60 disabled:opacity-50";

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);
const two = (n: number) => String(n).padStart(2, "0");

// SET DATE FOR SPECIAL ROUND. A developer picks the date and the 24-hour time
// (Asia/Manila) the countdown ends. It is saved in Supabase, so every device
// follows it, and it can be changed at any time: the countdown on every device
// follows the newest save. Saving also locks the round again, so the existing
// system confirmation ("Unlock Special Round") is always what opens it. It
// never erases anything (starting a new event is a separate action below).
export function SpecialRoundSchedule({ special }: { special: Special }) {
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState("");
  const [hour, setHour] = useState(15);
  const [minute, setMinute] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  // Which action is waiting for the "round is unlocked" confirmation.
  const [confirm, setConfirm] = useState<"save" | "clear" | null>(null);

  const deadline = special.deadline;
  const now = useServerNow(deadline !== null, special.clockOffset, 5_000);
  const showEditor = special.loaded && (editing || deadline === null);
  const target = deadlineFromParts(date, hour, minute);

  function startEditing() {
    if (deadline !== null) {
      const parts = partsFromDeadline(deadline);
      setDate(parts.date);
      setHour(parts.hour);
      setMinute(parts.minute);
    }
    setError("");
    setNote("");
    setEditing(true);
  }

  async function clearDate() {
    setConfirm(null);
    setBusy(true);
    setError("");
    setNote("");
    try {
      await clearSpecialRoundSchedule(special.scheduleVersion);
      special.setUnlockedLocal(false);
      await special.refresh();
      setEditing(false);
      setNote(
        "Date cleared. The Special Round is locked and groups see that no date is set yet. Nothing was erased.",
      );
    } catch (err) {
      if (err instanceof ScheduleConflictError) {
        await special.refresh();
        setEditing(false);
        setError(
          "Someone else changed the schedule just now. The latest one is shown. Check it first.",
        );
      } else {
        console.error("Could not clear the Special Round schedule:", err);
        setError(
          "Couldn't clear the date. Check your connection, and that the schedule SQL (20261209000000_special_round_schedule.sql) was run in Supabase.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setConfirm(null);
    if (target === null) {
      setError("Pick a valid date first.");
      return;
    }
    setBusy(true);
    setError("");
    setNote("");
    try {
      await setSpecialRoundSchedule(target, special.scheduleVersion);
      special.setUnlockedLocal(false);
      await special.refresh();
      setEditing(false);
      setNote(
        "Schedule saved. The Special Round is locked and every device now counts down to it.",
      );
    } catch (err) {
      if (err instanceof ScheduleConflictError) {
        await special.refresh();
        setEditing(false);
        setError(
          "Someone else changed the schedule just now. The latest one is shown. Check it, then press Change schedule if you still want to change it.",
        );
      } else {
        console.error("Could not save the Special Round schedule:", err);
        setError(
          "Couldn't save the schedule. Check your connection, and that the schedule SQL (20261209000000_special_round_schedule.sql) was run in Supabase.",
        );
      }
    } finally {
      setBusy(false);
    }
  }

  function onSave() {
    if (target === null) {
      setError("Pick a valid date first.");
      return;
    }
    // The round is open right now: saving locks it again, so make sure.
    if (special.unlocked) setConfirm("save");
    else void save();
  }

  function onClear() {
    if (special.unlocked) setConfirm("clear");
    else void clearDate();
  }

  const reached = deadlineReached(deadline, now);
  const status = !reached
    ? special.unlocked
      ? "Countdown running. The round is unlocked early, so groups can already use it."
      : "Countdown running. Groups see the locked screen until it ends."
    : special.unlocked
      ? "The countdown has ended and the round is unlocked."
      : "The countdown has ended. Groups are waiting for the system confirmation.";

  return (
    <div className="mt-4 rounded-xl border border-line/70 px-4 py-4">
      <p className="text-sm font-medium text-fg">SET DATE FOR SPECIAL ROUND</p>
      <p className="mt-1 text-xs leading-relaxed text-fg-muted">
        When the countdown ends (Philippine Time, 24-hour). You can change it
        any time and every device follows the newest date. Saving locks the
        round again, and it still needs your “Unlock Special Round” below.
        Nothing is erased.
      </p>

      {showEditor ? (
        <div className="mt-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Date
              <input
                type="date"
                value={date}
                disabled={busy}
                onChange={(e) => setDate(e.target.value)}
                className={FIELD}
                style={{ colorScheme: "dark" }}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Hour (00–23)
              <select
                value={hour}
                disabled={busy}
                onChange={(e) => setHour(Number(e.target.value))}
                className={FIELD}
              >
                {HOURS.map((h) => (
                  <option key={h} value={h}>
                    {two(h)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Minute (00–59)
              <select
                value={minute}
                disabled={busy}
                onChange={(e) => setMinute(Number(e.target.value))}
                className={FIELD}
              >
                {MINUTES.map((m) => (
                  <option key={m} value={m}>
                    {two(m)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <p className="mt-3 text-xs text-fg-soft" aria-live="polite">
            {target === null
              ? "Pick a date to see when the countdown would end."
              : `Countdown will end ${formatDeadline(target)} (Philippine Time).`}
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="sr-gold-btn"
              disabled={busy || !special.loaded || target === null}
              onClick={onSave}
            >
              {busy ? "Saving..." : "SAVE SCHEDULE"}
            </button>
            {deadline !== null && (
              <button
                type="button"
                className="sr-ghost-btn"
                disabled={busy}
                onClick={() => {
                  setEditing(false);
                  setError("");
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      ) : (
        deadline !== null && (
          <div className="mt-3">
            <p className="text-xs text-fg-muted">Countdown ends</p>
            <p className="mt-1 font-mono text-base tabular-nums text-fg">
              {formatDeadline(deadline)}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-fg-muted">
              Philippine Time, 24-hour. {status}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className="sr-ghost-btn"
                disabled={busy}
                onClick={startEditing}
              >
                EDIT / CHANGE SCHEDULE
              </button>
              <button
                type="button"
                className="sr-ghost-btn"
                disabled={busy}
                onClick={onClear}
              >
                Clear date
              </button>
            </div>
          </div>
        )
      )}

      {note && (
        <p role="status" className="mt-3 text-xs text-fg-soft">
          {note}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-holly-soft">
          {error}
        </p>
      )}

      {confirm && (
        <ConfirmDialog
          title="Lock the Special Round again?"
          checkboxLabel="I understand the Special Round will be locked again."
          confirmLabel={confirm === "clear" ? "Clear date" : "Save schedule"}
          onConfirm={() => void (confirm === "clear" ? clearDate() : save())}
          onCancel={() => setConfirm(null)}
        >
          <p>
            The Special Round is <strong>unlocked right now</strong>.{" "}
            {confirm === "clear"
              ? "Clearing the date locks it again for every group, and they see that no date is set yet."
              : "Saving a new date locks it again for every group, and shows the countdown to the new date."}
          </p>
          <p className="text-fg-muted">
            Nobody's work is erased.{" "}
            {confirm === "clear"
              ? "Unlock it again whenever groups should use it."
              : "When the new countdown ends, groups wait for the system confirmation and you unlock it again."}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

// START A NEW SPECIAL ROUND EVENT: for a new batch. Different from changing the
// date above, which erases nothing. After the destructive confirmation the
// database clears ONLY the Special Round slot of every group, in one go (all or
// nothing), then locks the round and clears the date and any test run. The
// shared song is kept, on purpose: remove it separately above if needed.
export function SpecialRoundNewEvent({ special }: { special: Special }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  async function start() {
    setConfirm(false);
    setBusy(true);
    setError("");
    setNote("");
    try {
      const { deletedSlots } = await startNewSpecialRoundEvent();
      special.setUnlockedLocal(false);
      await special.refresh();
      setNote(
        `New event started. ${deletedSlots} saved Special Round ${
          deletedSlots === 1 ? "slot was" : "slots were"
        } erased. Set the new date above. The song was kept.`,
      );
    } catch (err) {
      console.error("Could not start a new Special Round event:", err);
      setError(
        "Couldn't start a new event, and nothing was erased. Check your connection, and that the schedule SQL (20261209000000_special_round_schedule.sql) was run in Supabase.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 border-t border-line/70 pt-4">
      <p className="text-sm font-medium text-fg">
        Start a new Special Round event
      </p>
      <p className="mt-1 text-xs leading-relaxed text-fg-muted">
        For a new batch. This <strong>erases every group's Special Round
        work</strong>. Only changing the date above keeps everything.
        {special.eventId ? ` Current event: ${special.eventId.slice(0, 8)}.` : ""}
      </p>
      <button
        type="button"
        disabled={busy || !special.loaded}
        onClick={() => setConfirm(true)}
        className="mt-3 w-full cursor-pointer rounded-full border border-holly/50 px-4 py-2 text-xs text-holly-soft transition hover:bg-holly/10 disabled:opacity-50"
      >
        {busy ? "Starting..." : "Start a new Special Round event"}
      </button>

      {note && (
        <p role="status" className="mt-3 text-xs text-fg-soft">
          {note}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-holly-soft">
          {error}
        </p>
      )}

      {confirm && (
        <ConfirmDialog
          title="Start a completely new Special Round event?"
          checkboxLabel="I understand this permanently erases every group's Special Round work."
          confirmLabel="Erase and start new event"
          onConfirm={() => void start()}
          onCancel={() => setConfirm(false)}
        >
          <p>
            This <strong>erases</strong> the previous event: every group's
            Special Round keyframes, transitions, preview data, backups and
            progress. It also locks the round and clears the date and any test
            run. It can't be undone.
          </p>
          <p className="text-fg-muted">
            Not touched: Practice, Timed mode, Rounds 1 to 3, other groups'
            work, logbooks and the Special Round song (remove that yourself
            if you don't need it). It is all or nothing: if something fails,
            nothing is erased.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
