// Developer-only cross-group round migration.
//
// Deploy:  supabase functions deploy migrate-round
// (SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided
// by Supabase to every Edge Function automatically.)
//
// Actions (POST JSON, caller must send their normal signed-in session token):
//   { action: "plan",    srcGroup, srcRound }
//   { action: "verify",  step: 1|2, email, password, srcGroup, srcRound,
//                        dstGroup?, dstRound? }          -> { ticket }
//   { action: "migrate", ticket1, ticket2, srcGroup, srcRound, dstGroup, dstRound }
//
// Passwords are used once to ask Supabase Auth "is this right?" and are never
// stored, logged or returned. Authorization is decided here and again inside
// the database function (admins table + single-use tickets).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

const admin = createClient(URL, SERVICE, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const isRound = (n: unknown): n is number =>
  Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 3;
const isId = (s: unknown): s is string =>
  typeof s === "string" && s.length > 0 && s.length <= 100;

// Who is calling? Must be a real (non-anonymous) account listed in `admins`.
async function requireAdmin(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user || data.user.is_anonymous || !data.user.email) return null;
  const { data: row } = await admin
    .from("admins")
    .select("user_id")
    .eq("user_id", data.user.id)
    .maybeSingle();
  return row ? { id: data.user.id, email: data.user.email } : null;
}

// Re-checks the typed email + password with Supabase Auth, using a throwaway
// client so the caller's real session is never touched.
async function passwordMatches(email: string, password: string, userId: string) {
  const checker = createClient(URL, ANON, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await checker.auth.signInWithPassword({ email, password });
  if (error || !data.user) return false;
  await checker.auth.signOut({ scope: "local" });
  return data.user.id === userId;
}

const newKey = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;

async function sameBytes(bucket: string, a: string, b: string) {
  const [x, y] = await Promise.all([
    admin.storage.from(bucket).download(a),
    admin.storage.from(bucket).download(b),
  ]);
  if (x.error || y.error || !x.data || !y.data) return false;
  if (x.data.size !== y.data.size) return false;
  const [bx, by] = await Promise.all([x.data.arrayBuffer(), y.data.arrayBuffer()]);
  const ua = new Uint8Array(bx);
  const ub = new Uint8Array(by);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
  return true;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "method" }, 405);

  const who = await requireAdmin(req);
  if (!who) return reply({ error: "not-admin" }, 403);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return reply({ error: "bad-request" }, 400);
  }

  const { srcGroup, srcRound, dstGroup, dstRound } = body as {
    srcGroup?: string; srcRound?: number; dstGroup?: string; dstRound?: number;
  };
  if (!isId(srcGroup) || !isRound(srcRound)) return reply({ error: "bad-request" }, 400);

  // ---------------- plan (read-only summary for the dialog) ----------------
  if (body.action === "plan") {
    const { data, error } = await admin.rpc("round_migration_plan", {
      p_src_group: srcGroup, p_src_round: srcRound,
    });
    if (error) return reply({ error: error.message }, 400);
    return reply({ plan: data });
  }

  // ---------------- verify (issues one single-use ticket) ----------------
  if (body.action === "verify") {
    const step = body.step;
    if (step !== 1 && step !== 2) return reply({ error: "bad-request" }, 400);
    if (step === 2 && (!isId(dstGroup) || !isRound(dstRound))) {
      return reply({ error: "bad-request" }, 400);
    }
    const email = String(body.email ?? "").trim();
    const password = String(body.password ?? "");
    if (!email || !password) return reply({ error: "bad-credentials" }, 400);

    if (email.toLowerCase() !== who.email.toLowerCase()) {
      return reply({ error: "wrong-account" }, 403);
    }
    if (!(await passwordMatches(email, password, who.id))) {
      return reply({ error: "bad-credentials" }, 401);
    }
    const minutes = step === 1 ? 15 : 5;
    const { data, error } = await admin
      .from("migration_tickets")
      .insert({
        user_id: who.id,
        step,
        src_group: srcGroup,
        src_round: srcRound,
        dst_group: step === 2 ? dstGroup : null,
        dst_round: step === 2 ? dstRound : null,
        expires_at: new Date(Date.now() + minutes * 60_000).toISOString(),
      })
      .select("id")
      .single();
    if (error) return reply({ error: "error" }, 500);
    return reply({ ticket: data.id });
  }

  // ---------------- migrate ----------------
  if (body.action === "migrate") {
    const { ticket1, ticket2 } = body as { ticket1?: string; ticket2?: string };
    if (!isId(dstGroup) || !isRound(dstRound) || !isId(ticket1) || !isId(ticket2)) {
      return reply({ error: "bad-request" }, 400);
    }

    const created: { bucket: string; key: string }[] = [];
    const rollbackCopies = async () => {
      for (const c of created) await admin.storage.from(c.bucket).remove([c.key]);
    };
    const fail = async (detail: string, status = 400) => {
      await rollbackCopies();
      await admin.rpc("round_migration_log_failure", {
        p_user: who.id, p_src_group: srcGroup, p_src_round: srcRound,
        p_dst_group: dstGroup, p_dst_round: dstRound, p_detail: detail,
      });
      return reply({ error: detail }, status);
    };

    try {
      const { data: plan, error: planErr } = await admin.rpc("round_migration_plan", {
        p_src_group: srcGroup, p_src_round: srcRound,
      });
      if (planErr) return await fail(planErr.message);

      // 1. Stage the song file under a fresh key (the source file is only read).
      let newAudio: string | null = null;
      if (plan.has_audio) {
        newAudio = newKey("audio");
        const { error } = await admin.storage.from("audio").copy(plan.audio_key, newAudio);
        if (error) return await fail("could not copy the song file");
        created.push({ bucket: "audio", key: newAudio });
      }

      // 2. Layout: if it is identical to the destination group's, the round
      //    just keeps using the group's. Otherwise it gets its own copy.
      let useGroupLayout = false;
      let newImage: string | null = null;
      const { data: same } = await admin.rpc("round_migration_layout_same", {
        p_src_group: srcGroup, p_src_round: srcRound, p_dst_group: dstGroup,
      });
      if (same === true) {
        if (!plan.has_image) {
          useGroupLayout = true;
        } else {
          const { data: dstNode } = await admin
            .from("nodes").select("id").eq("id", dstGroup).maybeSingle();
          useGroupLayout = !!dstNode && (await sameBytes("drawings", plan.image_key, dstGroup));
        }
      }
      if (!useGroupLayout && plan.has_image) {
        newImage = newKey("layout");
        const { error } = await admin.storage.from("drawings").copy(plan.image_key, newImage);
        if (error) return await fail("could not copy the parol image");
        created.push({ bucket: "drawings", key: newImage });
      }

      // 3. One database transaction. Nothing changes unless all of it works.
      const { data: res, error: commitErr } = await admin.rpc("round_migration_commit", {
        p_user: who.id,
        p_ticket1: ticket1,
        p_ticket2: ticket2,
        p_src_group: srcGroup,
        p_src_round: srcRound,
        p_dst_group: dstGroup,
        p_dst_round: dstRound,
        p_src_audio_key: plan.audio_key,
        p_src_image_key: plan.image_key,
        p_new_audio_key: newAudio,
        p_new_image_key: newImage,
        p_use_group_layout: useGroupLayout,
      });
      if (commitErr) return await fail(commitErr.message, 400);

      // 4. Committed. Remove the destination's OLD files, but only the ones
      //    nothing points at any more.
      // Cleanup problems must never undo a committed migration, so they are
      // swallowed here (a leftover old file is harmless; a missing new one is not).
      try {
        const { data: stale } = await admin.rpc("round_unreferenced_keys", {
          p_audio: res.stale_audio ? [res.stale_audio] : [],
          p_images: res.stale_image ? [res.stale_image] : [],
        });
        if (stale?.audio?.length) await admin.storage.from("audio").remove(stale.audio);
        if (stale?.images?.length) await admin.storage.from("drawings").remove(stale.images);
      } catch {
        // ignore
      }

      return reply({
        ok: true,
        destNode: res.dest_node,
        ownLayout: !useGroupLayout,
      });
    } catch (e) {
      return await fail(e instanceof Error ? e.message : "unexpected error", 500);
    }
  }

  return reply({ error: "bad-request" }, 400);
});
