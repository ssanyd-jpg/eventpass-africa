import Link from "next/link";

// Shown in place of the normal dashboard for an account that reaches bare
// "/dashboard" directly but isn't tied to an organisation — either an
// attendee-flagged account (isAttendeeOrg; every "/dashboard/*" sub-page
// instead gets hard-redirected to /events by middleware, see
// resolveAttendeeRedirect in src/lib/attendee-access.ts) or a platform ADMIN
// session, which has no organizationId at all (see DashboardPage's own
// organizationId guard — this is the one organiser surface either kind of
// account can actually land on, so it explains why rather than silently
// redirecting them away from it too, or — for ADMIN — crashing on a
// Dexie query keyed on an organizationId that was never there).
export default function OrganiserOnlyMessage({ isAdmin = false }: { isAdmin?: boolean }) {
  return (
    <div className="mx-auto flex min-h-[50vh] max-w-md flex-col items-center justify-center gap-4 px-4 py-16 text-center">
      <span aria-hidden className="text-4xl">🎪</span>
      <div>
        <p className="font-semibold">This area is for event organisers.</p>
        <p className="mt-1 text-sm text-muted">
          {isAdmin ? "Your admin account isn't tied to an organisation." : "Want to organise events on Chaap?"}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-3">
        {isAdmin ? (
          <Link href="/admin" className="btn-primary">Go to admin tools →</Link>
        ) : (
          <Link href="/register" className="btn-primary">Create an organiser account →</Link>
        )}
        <Link href="/events" className="btn-secondary">Browse events →</Link>
      </div>
    </div>
  );
}
