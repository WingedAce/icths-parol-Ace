import { useEffect, useRef, useState } from "react";

import type { VerifyFailure } from "../lib/roundMigration";

const MESSAGES: Record<VerifyFailure, string> = {
  "bad-credentials": "Wrong email or password.",
  "wrong-account":
    "That is not the account signed in to the Developer Window. Use the same email and password you signed in with.",
  "not-admin": "This account is not a developer.",
  error: "Couldn't check the login. Check your connection and try again.",
};

type Props = {
  title: string;
  description: string;
  confirmLabel: string;
  // Asks the SERVER to check the email and password. Resolves to null when
  // they are right, or the reason they were not.
  onSubmit: (email: string, password: string) => Promise<VerifyFailure | null>;
  onCancel: () => void;
};

// One email-and-password check for a migration. The password lives only in
// this box while it is typed; it is wiped after every attempt, never saved,
// logged or kept anywhere else.
export default function DeveloperVerifyDialog({
  title,
  description,
  confirmLabel,
  onSubmit,
  onCancel,
}: Props) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [hasPassword, setHasPassword] = useState(false);

  // Leaving the dialog (for any reason) wipes the password field.
  useEffect(() => {
    const input = passwordRef.current;
    return () => {
      if (input) input.value = "";
    };
  }, []);

  async function submit() {
    const password = passwordRef.current?.value ?? "";
    if (checking || !email.trim() || !password) return;
    setChecking(true);
    setError("");
    const failure = await onSubmit(email.trim(), password);
    if (passwordRef.current) passwordRef.current.value = "";
    setHasPassword(false);
    if (failure) {
      setError(MESSAGES[failure]);
      setChecking(false);
    }
    // On success the parent moves on and this dialog is removed.
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="dev-verify-title"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
    >
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-xl bg-surface p-8">
        <h2 id="dev-verify-title" className="text-3xl font-semibold tracking-tight">
          {title}
        </h2>
        <p className="mt-4 text-sm leading-relaxed text-fg-soft">{description}</p>

        <div className="mt-6 flex flex-col gap-3">
          <input
            autoFocus
            type="email"
            autoComplete="off"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="Developer email"
            className="w-full rounded-lg border border-transparent bg-elevated px-4 py-3 text-fg outline-none placeholder:text-fg-muted focus:border-line-hover"
          />
          <input
            ref={passwordRef}
            type="password"
            autoComplete="off"
            onChange={(event) => setHasPassword(event.target.value.length > 0)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
            }}
            placeholder="Developer password"
            className="w-full rounded-lg border border-transparent bg-elevated px-4 py-3 text-fg outline-none placeholder:text-fg-muted focus:border-line-hover"
          />
        </div>

        {error && (
          <p role="alert" className="mt-4 text-xs text-holly-soft">
            {error}
          </p>
        )}

        <div className="mt-6 flex gap-3">
          <button
            onClick={onCancel}
            disabled={checking}
            className="flex-1 cursor-pointer rounded-full bg-elevated px-4 py-3 text-fg-soft transition hover:bg-line-strong hover:text-fg disabled:cursor-default disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            onClick={() => void submit()}
            disabled={checking || !email.trim() || !hasPassword}
            className="flex-1 cursor-pointer rounded-lg bg-fg px-4 py-3 text-canvas transition hover:bg-fg/90 disabled:cursor-default disabled:opacity-30"
          >
            {checking ? "Checking…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
