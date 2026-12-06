import { useMemo, useState } from "react";

import { useProjects } from "../context/ProjectContext";
import {
  fetchMigrationPlan,
  runMigration,
  verifyDeveloper,
  type MigrationPlan,
} from "../lib/roundMigration";
import type { ProjectNode } from "../types";
import ConfirmDialog from "./ConfirmDialog";
import DeveloperVerifyDialog from "./DeveloperVerifyDialog";

export type GroupOption = { id: string; label: string };

type Round = 1 | 2 | 3;
const ROUNDS: Round[] = [1, 2, 3];

type Step =
  | "source" // pick source group + round
  | "verify1" // first email + password
  | "destination" // pick destination group + ONE round
  | "summary" // what will happen
  | "verify2" // second email + password
  | "final" // last confirmation
  | "working"
  | "done";

const selectClass =
  "w-full cursor-pointer rounded-lg border border-transparent bg-elevated px-4 py-3 text-fg outline-none focus:border-line-hover";

// Developer Window tool: copy ONE round of one group into ONE round of another
// group. Everything that matters is enforced on the server (Edge Function +
// database); this screen only guides the developer through it.
export default function CrossGroupMigration({ groups }: { groups: GroupOption[] }) {
  const { getChildren, pullNow } = useProjects();

  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("source");
  const [srcGroup, setSrcGroup] = useState("");
  const [srcRound, setSrcRound] = useState<Round>(1);
  const [dstGroup, setDstGroup] = useState("");
  const [dstRound, setDstRound] = useState<Round | null>(null);
  const [ticket1, setTicket1] = useState<string | null>(null);
  const [ticket2, setTicket2] = useState<string | null>(null);
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ ownLayout: boolean } | null>(null);

  const label = (id: string) => groups.find((g) => g.id === id)?.label ?? id;

  const slotOf = (groupId: string, round: Round): ProjectNode | undefined =>
    getChildren(groupId).find(
      (n) => n.type === "animation" && (n.round ?? 1) === round,
    );

  const describeSlot = (groupId: string, round: Round) => {
    const slot = slotOf(groupId, round);
    if (!slot || (!slot.audioFileName && (slot.frames ?? []).length === 0)) return "empty";
    const frames = (slot.frames ?? []).length;
    return `${slot.audioFileName ?? "no song"} · ${frames} keyframe${frames === 1 ? "" : "s"}`;
  };

  const destChoices = useMemo(
    () => groups.filter((g) => !(g.id === srcGroup)),
    [groups, srcGroup],
  );

  function reset() {
    // Tickets are single use and short lived; drop them with the rest.
    setTicket1(null);
    setTicket2(null);
    setPlan(null);
    setDstGroup("");
    setDstRound(null);
    setError("");
    setResult(null);
    setStep("source");
  }

  function close() {
    reset();
    setOpen(false);
  }

  async function goToSummary() {
    setError("");
    const loaded = await fetchMigrationPlan(srcGroup, srcRound);
    if (!loaded) {
      setError("The source round has nothing in it yet, so there is nothing to migrate.");
      return;
    }
    setPlan(loaded);
    setStep("summary");
  }

  async function execute() {
    if (!ticket1 || !ticket2 || !dstRound) return;
    setStep("working");
    setError("");
    const outcome = await runMigration({
      ticket1,
      ticket2,
      srcGroup,
      srcRound,
      dstGroup,
      dstRound,
    });
    setTicket1(null);
    setTicket2(null);
    if (!outcome.ok) {
      setError(
        outcome.error === "error" || outcome.error === "not-admin"
          ? "The migration could not be completed. Nothing was changed."
          : `The migration could not be completed and nothing was changed: ${outcome.error}`,
      );
      setStep("summary");
      return;
    }
    await pullNow([outcome.destNode]);
    setResult({ ownLayout: outcome.ownLayout });
    setStep("done");
  }

  const dstReady = !!dstGroup && dstRound !== null;

  return (
    <section className="mt-10 rounded-xl bg-surface p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">Cross-Group Round Migration</h2>
          <p className="mt-1 text-xs text-fg-muted">
            Copy one round of a group into one round of another group.
          </p>
        </div>
        {!open && (
          <button
            onClick={() => setOpen(true)}
            className="cursor-pointer rounded-lg bg-elevated px-4 py-2 text-sm text-fg-soft transition hover:bg-line-strong hover:text-fg"
          >
            Open
          </button>
        )}
      </div>

      {open && (
        <div className="mt-6">
          {(step === "source" || step === "verify1") && (
            <>
              <h3 className="text-sm font-medium text-fg">1 · Source (stays untouched)</h3>
              <div className="mt-3 grid gap-4 sm:grid-cols-2">
                <label className="block text-xs text-fg-muted">
                  Source group
                  <select
                    value={srcGroup}
                    onChange={(e) => setSrcGroup(e.target.value)}
                    className={`${selectClass} mt-2`}
                  >
                    <option value="">Choose a group…</option>
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-xs text-fg-muted">
                  Source round
                  <select
                    value={srcRound}
                    onChange={(e) => setSrcRound(Number(e.target.value) as Round)}
                    disabled={!srcGroup}
                    className={`${selectClass} mt-2`}
                  >
                    {ROUNDS.map((r) => (
                      <option key={r} value={r}>
                        Round {r}
                        {srcGroup ? ` — ${describeSlot(srcGroup, r)}` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="mt-6 flex gap-3">
                <button
                  onClick={close}
                  className="cursor-pointer rounded-full bg-elevated px-6 py-3 text-sm text-fg-soft transition hover:bg-line-strong hover:text-fg"
                >
                  Close
                </button>
                <button
                  disabled={!srcGroup}
                  onClick={() => setStep("verify1")}
                  className="cursor-pointer rounded-lg bg-fg px-8 py-3 text-sm font-medium text-canvas transition hover:bg-fg/90 disabled:cursor-default disabled:opacity-30"
                >
                  MIGRATE
                </button>
              </div>
            </>
          )}

          {step === "destination" && (
            <>
              <p className="rounded-lg bg-elevated px-4 py-3 text-sm text-fg-soft">
                Source: <span className="text-fg">{label(srcGroup)} · Round {srcRound}</span>
              </p>
              <h3 className="mt-6 text-sm font-medium text-fg">2 · Destination</h3>
              <label className="mt-3 block text-xs text-fg-muted">
                Destination group
                <select
                  value={dstGroup}
                  onChange={(e) => {
                    setDstGroup(e.target.value);
                    setDstRound(null);
                  }}
                  className={`${selectClass} mt-2`}
                >
                  <option value="">Choose a group…</option>
                  {destChoices.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.label}
                    </option>
                  ))}
                </select>
              </label>

              {dstGroup && (
                <fieldset className="mt-4">
                  <legend className="text-xs text-fg-muted">
                    Which ONE round of {label(dstGroup)} gets replaced?
                  </legend>
                  <div className="mt-2 grid gap-2">
                    {ROUNDS.map((r) => (
                      <label
                        key={r}
                        className={`flex cursor-pointer items-center gap-3 rounded-lg px-4 py-3 text-sm transition ${
                          dstRound === r
                            ? "border border-holly bg-elevated text-fg"
                            : "border border-transparent bg-elevated text-fg-soft hover:text-fg"
                        }`}
                      >
                        <input
                          type="radio"
                          name="dst-round"
                          checked={dstRound === r}
                          onChange={() => setDstRound(r)}
                        />
                        <span>
                          Round {r}
                          <span className="ml-2 text-xs text-fg-muted">
                            now: {describeSlot(dstGroup, r)}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}

              {error && (
                <p role="alert" className="mt-4 text-xs text-holly-soft">
                  {error}
                </p>
              )}

              <div className="mt-6 flex gap-3">
                <button
                  onClick={close}
                  className="cursor-pointer rounded-full bg-elevated px-6 py-3 text-sm text-fg-soft transition hover:bg-line-strong hover:text-fg"
                >
                  Cancel
                </button>
                <button
                  disabled={!dstReady}
                  onClick={() => void goToSummary()}
                  className="cursor-pointer rounded-lg bg-fg px-8 py-3 text-sm font-medium text-canvas transition hover:bg-fg/90 disabled:cursor-default disabled:opacity-30"
                >
                  Review migration
                </button>
              </div>
            </>
          )}

          {(step === "summary" || step === "verify2" || step === "final" || step === "working") &&
            plan &&
            dstRound && (
              <>
                <h3 className="text-sm font-medium text-fg">3 · Review</h3>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-lg bg-elevated p-4">
                    <p className="text-xs text-fg-muted">FROM (copied, stays intact)</p>
                    <p className="mt-1 text-lg font-semibold">
                      {label(srcGroup)} · Round {srcRound}
                    </p>
                  </div>
                  <div className="rounded-lg border border-holly bg-elevated p-4">
                    <p className="text-xs text-holly-soft">TO (this one round is replaced)</p>
                    <p className="mt-1 text-lg font-semibold">
                      {label(dstGroup)} · Round {dstRound}
                    </p>
                    <p className="mt-1 text-xs text-fg-muted">
                      now: {describeSlot(dstGroup, dstRound)}
                    </p>
                  </div>
                </div>

                <ul className="mt-4 space-y-1 text-sm text-fg-soft">
                  <li>Song: {plan.song ?? "none"}{plan.has_audio ? " (the audio file is copied)" : " (no audio file)"}</li>
                  <li>Preview settings, keyframes ({plan.frames}) and transitions</li>
                  <li>Zone map ({plan.zones} zones) and pins ({plan.pins} assigned)</li>
                  <li>All other round-specific settings</li>
                </ul>

                <p className="mt-4 rounded-lg bg-elevated px-4 py-3 text-sm text-fg">
                  ONLY Round {dstRound} of {label(dstGroup)} is overwritten. Rounds{" "}
                  {ROUNDS.filter((r) => r !== dstRound).join(" and ")} of{" "}
                  {label(dstGroup)}, every other group, and the source round are not
                  changed.
                </p>
                <p className="mt-2 text-xs text-fg-muted">
                  The destination keeps its group&rsquo;s zone map for its other rounds. If the
                  source&rsquo;s zone map or drawing differs, only this one round gets its own copy.
                </p>

                {error && (
                  <p role="alert" className="mt-4 text-xs text-holly-soft">
                    {error}
                  </p>
                )}

                <div className="mt-6 flex gap-3">
                  <button
                    onClick={close}
                    disabled={step === "working"}
                    className="cursor-pointer rounded-full bg-elevated px-6 py-3 text-sm text-fg-soft transition hover:bg-line-strong hover:text-fg disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    disabled={step === "working"}
                    onClick={() => setStep("verify2")}
                    className="cursor-pointer rounded-lg bg-fg px-8 py-3 text-sm font-medium text-canvas transition hover:bg-fg/90 disabled:cursor-default disabled:opacity-30"
                  >
                    {step === "working" ? "Migrating…" : "Verify again and migrate"}
                  </button>
                </div>
              </>
            )}

          {step === "done" && (
            <>
              <p role="status" className="text-sm text-fg">
                Done. {label(dstGroup)} · Round {dstRound} now contains {label(srcGroup)} · Round{" "}
                {srcRound}.{" "}
                {result?.ownLayout
                  ? "That round carries its own zone map and parol image; the group's other rounds are unchanged."
                  : "The zone map and parol image were already identical, so nothing else was needed."}
              </p>
              <button
                onClick={close}
                className="mt-6 cursor-pointer rounded-lg bg-fg px-8 py-3 text-sm font-medium text-canvas transition hover:bg-fg/90"
              >
                Close
              </button>
            </>
          )}
        </div>
      )}

      {step === "verify1" && (
        <DeveloperVerifyDialog
          title="Verify it's you (1 of 2)"
          description={`To start migrating ${label(srcGroup)} · Round ${srcRound}, enter your developer email and password.`}
          confirmLabel="Verify"
          onCancel={() => setStep("source")}
          onSubmit={async (email, password) => {
            const outcome = await verifyDeveloper({
              step: 1,
              email,
              password,
              srcGroup,
              srcRound,
            });
            if ("failure" in outcome) return outcome.failure;
            setTicket1(outcome.ticket);
            setStep("destination");
            return null;
          }}
        />
      )}

      {step === "verify2" && dstRound && (
        <DeveloperVerifyDialog
          title="Verify again (2 of 2)"
          description={`This will replace ONLY Round ${dstRound} of ${label(dstGroup)}. Enter your developer email and password once more to continue.`}
          confirmLabel="Verify"
          onCancel={() => setStep("summary")}
          onSubmit={async (email, password) => {
            const outcome = await verifyDeveloper({
              step: 2,
              email,
              password,
              srcGroup,
              srcRound,
              dstGroup,
              dstRound,
            });
            if ("failure" in outcome) return outcome.failure;
            setTicket2(outcome.ticket);
            setStep("final");
            return null;
          }}
        />
      )}

      {step === "final" && dstRound && (
        <ConfirmDialog
          title={`Overwrite ${label(dstGroup)} · Round ${dstRound}?`}
          checkboxLabel={`I understand Round ${dstRound} of ${label(dstGroup)} will be permanently replaced`}
          confirmLabel="Migrate now"
          onConfirm={() => void execute()}
          onCancel={() => {
            setTicket2(null);
            setStep("summary");
          }}
        >
          <p>
            {label(srcGroup)} · Round {srcRound} will be copied exactly into{" "}
            {label(dstGroup)} · Round {dstRound}.
          </p>
          <p className="mt-3 text-holly-soft">
            Only that one round is replaced. Its current contents are lost. This cannot be undone
            from the app.
          </p>
        </ConfirmDialog>
      )}
    </section>
  );
}
