
import { supabase } from "./supabase";

const BUCKET = "audio";

export async function saveAudio(id: string, file: Blob): Promise<void> {
  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(id, file, { upsert: true, contentType: file.type || "audio/mpeg" });
  if (error) throw error;
}

export async function loadAudio(id: string): Promise<Blob | null> {
  try {
    const { data: signed } = await supabase.storage
      .from(BUCKET)
      .createSignedUrl(id, 3600);
    if (signed?.signedUrl) {
      const res = await fetch(`${signed.signedUrl}&t=${Date.now()}`, {
        cache: "no-store",
      });
      if (res.ok) return await res.blob();
    }
  } catch {
    // fall back to the normal download below
  }
  const { data, error } = await supabase.storage.from(BUCKET).download(id);
  return error ? null : data;
}

export async function deleteAudio(id: string): Promise<void> {
  const { error } = await supabase.storage.from(BUCKET).remove([id]);
  if (error) throw error;
}

// Where a round's song file lives. Older rounds have no pointer: their file is
// stored under the slot's own id.
export function audioKeyOf(node: { id: string; audioKey?: string }): string {
  return node.audioKey || node.id;
}

export function newAudioKey(): string {
  return `audio-${crypto.randomUUID()}`;
}

// Copies a song file to another key (used by Transfer so two rounds never
// share one file). Returns false if there was no source file.
export async function copyAudio(from: string, to: string): Promise<boolean> {
  await supabase.storage.from(BUCKET).remove([to]).catch(() => {});
  const { error } = await supabase.storage.from(BUCKET).copy(from, to);
  return !error;
}
