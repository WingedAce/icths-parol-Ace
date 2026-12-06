import { useEffect, useState } from "react";

import { useProjects } from "../context/ProjectContext";
import { getColorLockStatus } from "../lib/colorLock";
import {
  exchangeErrorMessage,
  hasSong,
  runRoundExchange,
  type ExchangeMode,
  type ExchangeRound,
} from "../lib/roundExchange";
import type { ProjectNode } from "../types";
import ColorLockGate from "./ColorLockGate";
import ConfirmDialog from "./ConfirmDialog";

type Props = {
  groupId: string;
  // Shown on the color lock, e.g. "Group 3".
  groupLabel: string;
  // The group's song slot of each round (a round that was never opened has none).
  songNodes: Partial<Record<number, ProjectNode>>;
  onClose: () => void;
};

type Phase = "choose" | "confirm" | "lock" | "working" | "done" | "error";

const ROUNDS: ExchangeRound[] = [1, 2, 3];

const selectClass =
  "w-full cursor-pointer rounded-lg border border-transparent bg-elevated px-4 py-3 text-fg outline-none focus:border-line-hover";

function describe(node: ProjectNode | undefined) {
  if (!node || (!hasSong(node) && (node.frames ?? []).length === 0)) return "empty";
  const frames = (node.frames ?? []).length;
  return `${node.audioFileName ?? "no song"} · ${frames} keyframe${frames === 1 ? "" : "s"}`;
}

// Transfer / Swap rounds inside one group. Zone Map, Pins and the parol
// drawing are shared by the whole group, so they never move.
export default function RoundExchangeDialog({
  groupId,
  groupLabel,
  songNodes,
  onClose,
}: Props) {
  const { saveNow, pullNow } = useProjects();
  const [mode, setMode] = useState<ExchangeMode>("transfer");
  const [source, setSource] = useState<ExchangeRound>(1);
  const [destination, setDestination] = useState<ExchangeRound>(2);
  const [phase, setPhase] = useState<Phase>("choose");
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (phase !== "choose" && phase !== "done" && phase !== "error") return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [phase, onClose]);

  const same = source === destination;
  const transfer = mode === "transfer";

  async function start() {
    setMessage("");
    try {
      // A group with no color lock has nothing to unlock; otherwise it must be
      // solved right now (the server checks this again).
      const status = await getColorLockStatus(groupId);
      setPhase(status.exists ? "lock" : "working");
      if (!status.exists) await execute();
    } catch (error) {
      setMessage(exchangeErrorMessage(error));
      setPhase("error");
    }
  }

  async function execute() {
    setPhase("working");
    try {
      // Push this device's unsaved edits first, so nothing is lost or reordered.
      await saveNow();
      await runRoundExchange({
        groupId,
        source,
        destination,
        mode,
        sourceNode: songNodes[source],
      });
      const ids = [songNodes[source]?.id, songNodes[destination]?.id].filter(
        (id): id is string => !!id,
      );
      await pullNow(ids);
      setPhase("done");
    } catch (error) {
      setMessage(exchangeErrorMessage(error));
      setPhase("error");
    }
  }

  if (phase === "lock") {
    return (
      <ColorLockGate
        groupId={groupId}
        label={`${groupLabel} · ${transfer ? "Transfer" : "Switch"} Round ${source} ${transfer ? "→" : "↔"} Round ${destination}`}
        purpose="exchange"
        onSuccess={() => void execute()}
        onCancel={() => setPhase("choose")}
      />
    );
  }

  if (phase === "confirm") {
    return (
      <ConfirmDialog
        title={transfer ? "Overwrite this round?" : "Switch these rounds?"}
        checkboxLabel={
          transfer
            ? `I understand Round ${destination} will be replaced`
            : `I understand Rounds ${source} and ${destination} will trade places`
        }
        confirmLabel={transfer ? "Overwrite" : "Switch"}
        onConfirm={() => void start()}
        onCancel={() => setPhase("choose")}
      >
        {transfer ? (
          <>
            <p>
              Round {source}&rsquo;s song, preview settings, keyframes and
              transitions will be copied into Round {destination}.
            </p>
            <p className="mt-3 text-holly-soft">
              Everything Round {destination} has now ({describe(songNodes[destination])})
              will be permanently replaced. Round {source} stays as it is.
            </p>
          </>
        ) : (
          <>
            <p>
              Round {source} and Round {destination} will exchange their
              songs, previews, keyframes and transitions completely.
            </p>
            <p className="mt-3">
              Round {source} will get what Round {destination} has now, and the
              other way round. Nothing is lost.
            </p>
          </>
        )}
        <p className="mt-3 text-fg-muted">
          The Zone Map, Pins and parol drawing are shared by the whole group and
          are not changed. You will be asked for the group&rsquo;s color lock next.
        </p>
      </ConfirmDialog>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="exchange-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
      onClick={(event) => {
        if (event.target === event.currentTarget && phase !== "working") onClose();
      }}
    >
      <div className="max-h-full w-full max-w-lg overflow-y-auto rounded-xl bg-surface p-8">
        <h2 id="exchange-title" className="text-3xl font-semibold tracking-tight">
          Exchange rounds
        </h2>
        <p className="mt-3 text-sm leading-relaxed text-fg-soft">
          Move a round&rsquo;s song, preview, keyframes and transitions to another round of
          this group.
        </p>

        {(phase === "choose" || phase === "error") && (
          <>
            <div role="tablist" aria-label="Operation" className="mt-6 inline-flex rounded-lg bg-elevated p-1">
              {(["transfer", "swap"] as const).map((m) => (
                <button
                  key={m}
                  role="tab"
                  aria-selected={mode === m}
                  onClick={() => setMode(m)}
                  className={`cursor-pointer rounded-md px-5 py-2 text-sm font-medium transition ${
                    mode === m ? "bg-surface text-fg" : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {m === "transfer" ? "Transfer / Overwrite" : "Switch / Swap"}
                </button>
              ))}
            </div>

            <div className="mt-6 grid gap-4 sm:grid-cols-2">
              <label className="block text-xs text-fg-muted">
                {transfer ? "Source (stays as it is)" : "First round"}
                <select
                  value={source}
                  onChange={(e) => setSource(Number(e.target.value) as ExchangeRound)}
                  className={`${selectClass} mt-2`}
                >
                  {ROUNDS.map((r) => (
                    <option key={r} value={r}>
                      Round {r} — {describe(songNodes[r])}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-xs text-fg-muted">
                {transfer ? "Destination (will be replaced)" : "Second round"}
                <select
                  value={destination}
                  onChange={(e) => setDestination(Number(e.target.value) as ExchangeRound)}
                  className={`${selectClass} mt-2`}
                >
                  {ROUNDS.map((r) => (
                    <option key={r} value={r}>
                      Round {r} — {describe(songNodes[r])}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <p className="mt-5 rounded-lg bg-elevated px-4 py-3 text-sm text-fg-soft">
              {same
                ? "Pick two different rounds."
                : transfer
                  ? `Round ${source} → Round ${destination}: Round ${destination} will be replaced by a copy of Round ${source}.`
                  : `Round ${source} ↔ Round ${destination}: the two rounds will trade everything.`}
            </p>

            {phase === "error" && (
              <p role="alert" className="mt-4 text-sm text-holly-soft">
                {message}
              </p>
            )}

            <div className="mt-6 flex gap-3">
              <button
                onClick={onClose}
                className="flex-1 cursor-pointer rounded-full bg-elevated px-4 py-3 text-fg-soft transition hover:bg-line-strong hover:text-fg"
              >
                Cancel
              </button>
              <button
                disabled={same}
                onClick={() => setPhase("confirm")}
                className="flex-1 cursor-pointer rounded-lg bg-fg px-4 py-3 text-canvas transition hover:bg-fg/90 disabled:cursor-default disabled:opacity-30"
              >
                Continue
              </button>
            </div>
          </>
        )}

        {phase === "working" && (
          <p className="mt-8 text-sm text-fg-soft" role="status">
            {transfer ? "Transferring" : "Switching"} Round {source}{" "}
            {transfer ? "to" : "and"} Round {destination}… Please don&rsquo;t close this page.
          </p>
        )}

        {phase === "done" && (
          <>
            <p className="mt-8 text-sm text-fg" role="status">
              Done. {transfer
                ? `Round ${destination} now has a copy of Round ${source}.`
                : `Round ${source} and Round ${destination} have traded places.`}
            </p>
            <button
              onClick={onClose}
              className="mt-6 w-full cursor-pointer rounded-lg bg-fg px-4 py-3 text-canvas transition hover:bg-fg/90"
            >
              Close
            </button>
          </>
        )}
      </div>
    </div>
  );
}
