// Round Exchange: Transfer / Swap between rounds of the SAME group.
// The real work (and the permission check) happens in one database function,
// round_exchange (see supabase/migrations/..._round_exchange_and_migration.sql).
// It needs a fresh color-lock proof, so the browser cannot skip the lock.

import type { ProjectNode } from "../types";
import { audioKeyOf, copyAudio, deleteAudio, newAudioKey } from "./audioStore";
import { deleteImage } from "./imageStore";
import { supabase } from "./supabase";

export type ExchangeMode = "transfer" | "swap";
export type ExchangeRound = 1 | 2 | 3;

export const hasSong = (node: ProjectNode | undefined) =>
  !!node && (!!node.audioAnalysis || !!node.audioFileName);

const FRIENDLY: [RegExp, string][] = [
  [/color lock not verified/i, "The color lock was not verified, so nothing was changed."],
  [/locked/i, "This design is locked. Ask your teacher to unlock it."],
  [/source round is empty/i, "The source round has nothing in it yet, so there is nothing to transfer."],
  [/not signed in/i, "You are not signed in. Reload the page and try again."],
];

export function exchangeErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String((error as { message?: string })?.message ?? "");
  for (const [pattern, message] of FRIENDLY) if (pattern.test(text)) return message;
  return "Something went wrong and nothing was changed. Check your connection and try again.";
}

export async function runRoundExchange(args: {
  groupId: string;
  source: ExchangeRound;
  destination: ExchangeRound;
  mode: ExchangeMode;
  sourceNode: ProjectNode | undefined;
}): Promise<void> {
  const { groupId, source, destination, mode, sourceNode } = args;

  // Transfer: give the destination its OWN copy of the song file, so the two
  // rounds never share one file. Swap needs no copy.
  let newKey: string | null = null;
  if (mode === "transfer" && hasSong(sourceNode)) {
    newKey = newAudioKey();
    const copied = await copyAudio(audioKeyOf(sourceNode as ProjectNode), newKey);
    if (!copied) throw new Error("The song file could not be copied.");
  }

  const { data, error } = await supabase.rpc("round_exchange", {
    p_group_id: groupId,
    p_src: source,
    p_dst: destination,
    p_mode: mode,
    p_new_audio_key: newKey,
  });

  if (error) {
    // Nothing changed in the database, so the staged copy is not needed.
    if (newKey) await deleteAudio(newKey).catch(() => {});
    throw error;
  }

  // Remove the files that the replaced round no longer uses (only ones that
  // nothing else points at).
  const stale = data as { stale_audio?: string[]; stale_images?: string[] };
  if (stale.stale_audio?.length || stale.stale_images?.length) {
    const { data: free } = await supabase.rpc("round_unreferenced_keys", {
      p_audio: stale.stale_audio ?? [],
      p_images: stale.stale_images ?? [],
    });
    const result = free as { audio?: string[]; images?: string[] } | null;
    for (const key of result?.audio ?? []) await deleteAudio(key).catch(() => {});
    for (const key of result?.images ?? []) await deleteImage(key).catch(() => {});
  }
}
