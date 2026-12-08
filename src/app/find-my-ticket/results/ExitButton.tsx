"use client";

export default function ExitButton() {
  return (
    <button
      type="button"
      className="btn-secondary w-full text-center"
      onClick={async () => {
        await fetch("/api/ticket-recovery/exit", { method: "POST" });
        window.location.href = "/";
      }}
    >
      Done
    </button>
  );
}
