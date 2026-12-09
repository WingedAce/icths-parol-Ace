// The Special Round's scheduled date and time. The moment the countdown ends is
// chosen by a developer, saved in Supabase (so every device follows the same
// one) and always read and written in Asia/Manila (UTC+8, no daylight saving),
// in 24-hour time. Plain functions only, so they can be tested without a browser.

const MANILA_OFFSET_HOURS = 8;
const HOUR_MS = 3_600_000;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const pad = (n: number) => String(n).padStart(2, "0");

export type ScheduleParts = {
  /** YYYY-MM-DD (what a date picker holds). */
  date: string;
  /** 0 to 23. */
  hour: number;
  /** 0 to 59. */
  minute: number;
};

/**
 * "December 15, 2027" + 15 + 30 -> the exact moment (ms since 1970) it is
 * 15:30 in Manila. Returns null for anything that isn't a real date and a real
 * 24-hour time (hour 24, minute 60, February 30, an empty date ...).
 */
export function deadlineFromParts(
  date: string,
  hour: number,
  minute: number,
): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Reject days that roll over (e.g. 2027-02-30), using UTC so no device
  // timezone can interfere.
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Date.UTC(year, month - 1, day, hour - MANILA_OFFSET_HOURS, minute, 0);
}

/** The reverse: the Manila date and 24-hour time of a saved moment. */
export function partsFromDeadline(ms: number): ScheduleParts {
  const manila = new Date(ms + MANILA_OFFSET_HOURS * HOUR_MS);
  return {
    date: `${manila.getUTCFullYear()}-${pad(manila.getUTCMonth() + 1)}-${pad(manila.getUTCDate())}`,
    hour: manila.getUTCHours(),
    minute: manila.getUTCMinutes(),
  };
}

/** "December 15, 2027, 15:30" (Manila time, 24-hour). */
export function formatDeadline(ms: number): string {
  const manila = new Date(ms + MANILA_OFFSET_HOURS * HOUR_MS);
  return `${MONTHS[manila.getUTCMonth()]} ${manila.getUTCDate()}, ${manila.getUTCFullYear()}, ${pad(manila.getUTCHours())}:${pad(manila.getUTCMinutes())}`;
}

/** True once the scheduled moment has been reached. No schedule is never reached. */
export function deadlineReached(deadline: number | null, now: number): boolean {
  return deadline !== null && now >= deadline;
}

export type Countdown = {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  /** True once the scheduled moment has been reached (never true with no date). */
  done: boolean;
};

/** Time left until the scheduled moment, never negative. */
export function countdownAt(now: number, deadline: number | null): Countdown {
  const left = deadline === null ? 0 : Math.max(0, deadline - now);
  const total = Math.floor(left / 1000);
  return {
    days: Math.floor(total / 86400),
    hours: Math.floor((total % 86400) / 3600),
    minutes: Math.floor((total % 3600) / 60),
    seconds: total % 60,
    done: deadlineReached(deadline, now),
  };
}
