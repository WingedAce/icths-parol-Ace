// Developer-only cross-group round migration. Every action goes through the
// "migrate-round" Edge Function, which checks the developer's account and
// password on the server. Nothing here decides who is allowed to migrate.

import { supabase } from "./supabase";

export type MigrationPlan = {
  song: string | null;
  frames: number;
  zones: number;
  pins: number;
  has_audio: boolean;
  has_image: boolean;
  own_layout: boolean;
};

export type VerifyFailure = "bad-credentials" | "wrong-account" | "not-admin" | "error";

type Call<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(body: Record<string, unknown>): Promise<Call<T>> {
  try {
    const { data, error } = await supabase.functions.invoke("migrate-round", { body });
    if (error) {
      // A refused request (wrong password, not an admin ...) carries its reason.
      const response = (error as { context?: Response }).context;
      if (response && typeof response.json === "function") {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        return { ok: false, error: payload?.error ?? "error" };
      }
      return { ok: false, error: "error" };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, error: "error" };
  }
}

export async function fetchMigrationPlan(srcGroup: string, srcRound: number) {
  const result = await call<{ plan: MigrationPlan }>({ action: "plan", srcGroup, srcRound });
  return result.ok ? result.data.plan : null;
}

// Checks the typed email + password on the server and, if right, returns a
// single-use ticket. The password is sent once and not kept anywhere.
export async function verifyDeveloper(args: {
  step: 1 | 2;
  email: string;
  password: string;
  srcGroup: string;
  srcRound: number;
  dstGroup?: string;
  dstRound?: number;
}): Promise<{ ticket: string } | { failure: VerifyFailure }> {
  const result = await call<{ ticket: string }>({ action: "verify", ...args });
  if (result.ok) return { ticket: result.data.ticket };
  const known: VerifyFailure[] = ["bad-credentials", "wrong-account", "not-admin"];
  return { failure: known.includes(result.error as VerifyFailure) ? (result.error as VerifyFailure) : "error" };
}

export async function runMigration(args: {
  ticket1: string;
  ticket2: string;
  srcGroup: string;
  srcRound: number;
  dstGroup: string;
  dstRound: number;
}): Promise<{ ok: true; destNode: string; ownLayout: boolean } | { ok: false; error: string }> {
  const result = await call<{ ok: boolean; destNode: string; ownLayout: boolean }>({
    action: "migrate",
    ...args,
  });
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, destNode: result.data.destNode, ownLayout: result.data.ownLayout };
}
