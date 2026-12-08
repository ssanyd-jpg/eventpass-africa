import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { formatDate } from "@/lib/format";
import { ORG_FEATURE_LABELS, type OrgFeatureKey } from "@/lib/org-features";

// isAttendeeOrg: false — only organizer-side organizations (see its own
// comment on the Organization model) are relevant here. Every attendee's
// personal org is excluded; feature restriction has no meaning for an org
// that never runs events.
export default async function AdminOrganizationsPage() {
  const organizations = await prisma.organization.findMany({
    where: { isAttendeeOrg: false },
    orderBy: { createdAt: "desc" },
    // Same cap as admin/events/admin/orders — no pagination yet.
    take: 200,
    include: {
      membership: { where: { role: "OWNER" }, take: 1, select: { user: { select: { email: true } } } },
      _count: { select: { events: true } },
    },
  });

  if (organizations.length === 0) {
    return <div className="card p-8 text-center text-muted">No organizer accounts on the platform yet.</div>;
  }

  return (
    <div className="card divide-y divide-border">
      {organizations.map((org) => (
        <Link
          key={org.id}
          href={`/admin/organizations/${org.id}`}
          className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm transition hover:bg-surface2"
        >
          <div>
            <p className="font-medium">
              {org.displayName ?? org.name}
              {org.isFeatureRestricted && (
                <span className="ml-2 pill border-accent/40 bg-accent-soft text-accent-hover">
                  White-label · {org.enabledFeatures.length} feature{org.enabledFeatures.length === 1 ? "" : "s"}
                </span>
              )}
            </p>
            <p className="text-muted">{org.membership[0]?.user.email ?? "No owner"}</p>
            <p className="text-xs text-muted">{org._count.events} event{org._count.events === 1 ? "" : "s"} · Joined {formatDate(org.createdAt)}</p>
          </div>
          {org.isFeatureRestricted && (
            <p className="max-w-xs text-right text-xs text-muted">
              {org.enabledFeatures.length === 0
                ? "No features enabled"
                : org.enabledFeatures.map((f) => ORG_FEATURE_LABELS[f as OrgFeatureKey] ?? f).join(", ")}
            </p>
          )}
        </Link>
      ))}
    </div>
  );
}
