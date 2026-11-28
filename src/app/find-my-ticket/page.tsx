"use client";

import { useState } from "react";

// Guest ticket recovery — phone/email → OTP code → read-only access to this
// buyer's own orders, with no account/login involved (see
// src/lib/ticket-recovery.ts). Deliberately two separate requests rather
// than one combined form: the identifier step always shows the same generic
// "if that has orders, we've sent a code" message regardless of what was
// typed, so the UI can't be used to probe which phones/emails have orders
// either (see /api/ticket-recovery/request's own anti-enumeration comment).
export default function FindMyTicketPage() {
  const [step, setStep] = useState<"identifier" | "code">("identifier");
  const [identifier, setIdentifier] = useState("");
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onRequestCode(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await fetch("/api/ticket-recovery/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: identifier.trim() }),
      });
    } finally {
      setSubmitting(false);
      setStep("code");
    }
  }

  async function onVerifyCode(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/ticket-recovery/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: identifier.trim(), code: code.trim() }),
      });
      const data = await res.json();
      if (!data.ok) {
        setError(
          data.reason === "TOO_MANY_ATTEMPTS"
            ? "Too many attempts — ask for a new code."
            : data.reason === "EXPIRED"
              ? "That code has expired — ask for a new one."
              : data.reason === "ALREADY_USED"
                ? "That code has already been used — ask for a new one."
                : "That code isn't right — check and try again."
        );
        setSubmitting(false);
        return;
      }
      // Fresh request so the just-set cookie is carried cleanly, same
      // reasoning as the vendor/sponsor verify pages' hard navigation.
      window.location.href = "/find-my-ticket/results";
    } catch {
      setError("Something went wrong — try again.");
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-[80vh] max-w-sm flex-col justify-center px-5 py-10">
      <h1 className="text-3xl font-bold">Find my ticket</h1>
      <p className="mt-2 text-base text-muted">
        Enter the phone number or email you used at checkout — we&rsquo;ll send you a code, no account needed.
      </p>

      {step === "identifier" ? (
        <form onSubmit={onRequestCode} className="mt-6 space-y-4">
          <div>
            <label className="label text-base" htmlFor="identifier">Phone or email</label>
            <input
              id="identifier"
              required
              autoFocus
              className="input !h-14 !text-lg"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="07XX XXX XXX or you@example.com"
            />
          </div>
          <button type="submit" disabled={submitting || !identifier.trim()} className="btn-primary !h-14 w-full !text-lg">
            {submitting ? "Sending…" : "Send me a code"}
          </button>
        </form>
      ) : (
        <form onSubmit={onVerifyCode} className="mt-6 space-y-4">
          <div className="card border-ok/40 bg-ok/10 p-4 text-sm">
            If that phone/email has orders, a 6-digit code is on its way. It expires in 5 minutes.
          </div>
          <div>
            <label className="label text-base" htmlFor="code">Code</label>
            <input
              id="code"
              required
              autoFocus
              inputMode="numeric"
              maxLength={6}
              className="input !h-14 !text-center !text-2xl !tracking-[0.3em]"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              placeholder="000000"
            />
          </div>
          {error && <p className="text-sm text-danger">{error}</p>}
          <button type="submit" disabled={submitting || code.length !== 6} className="btn-primary !h-14 w-full !text-lg">
            {submitting ? "Checking…" : "Continue"}
          </button>
          <button
            type="button"
            className="w-full text-center text-sm font-medium text-accent-hover"
            onClick={() => {
              setStep("identifier");
              setCode("");
              setError(null);
            }}
          >
            Use a different phone/email
          </button>
        </form>
      )}
    </div>
  );
}
