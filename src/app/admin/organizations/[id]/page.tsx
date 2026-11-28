import { notFound } from "next/navigation";
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { formatDate } from "@/lib/format";
import { ORG_FEATURE_KEYS, ORG_FEATURE_LABELS } from "@/lib/org-features";
import { setOrgFeatureAccess } from "../actions";

export default async function AdminOrganizationDetailPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const org = await prisma.organization.findUnique({
    where: { id: params.id },
    include: {
      membership: { where: { role: "OWNER" }, take: 1, select: { user: { select: { email: true, name: true } } } },
      _count: { select: { events: true } },
    },
  });
  if (!org) notFound();

  const owner = org.membership[0]?.user;

  return (
    <div className="mx-auto max-w-2xl">
      <Link href="/admin/organizations" className="text-sm text-muted hover:text-foreground">← Organizations</Link>

      <div className="mt-3 mb-6">
        <h2 className="text-xl font-bold">{org.displayName ?? org.name}</h2>
        <p className="text-sm text-muted">
          {owner ? `${owner.name} · ${owner.email}` : "No owner"} · {org._count.events} event{org._count.events === 1 ? "" : "s"} · Joined {formatDate(org.createdAt)}
        </p>
      </div>

      <form
        action={async (formData: FormData) => {
          "use server";
          await setOrgFeatureAccess(org.id, formData);
        }}
        className="card space-y-5 p-5"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="font-medium">White-label this organization</p>
            <p className="text-sm text-muted">
              When on, this organization only sees the features checked below — everything else behaves as if it
              doesn&apos;t exist (nav links hidden, and the underlying pages/APIs refuse the request). Off means full,
              unrestricted access, exactly like every other organizer today.
            </p>
          </div>
          <input
            type="checkbox"
            name="isFeatureRestricted"
            defaultChecked={org.isFeatureRestricted}
            className="mt-1 shrink-0"
          />
        </div>

        <div className="border-t border-border pt-4">
          <p className="mb-3 text-sm font-medium">Enabled features</p>
          <p className="mb-3 text-xs text-muted">
            Only takes effect while white-labeling is switched on above. Core ticketing — events, team, devices,
            settlements/payouts, and the audit log — is never gated here; every organizer keeps those regardless.
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {ORG_FEATURE_KEYS.map((key) => (
              <label key={key} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name="enabledFeatures"
                  value={key}
                  defaultChecked={org.enabledFeatures.includes(key)}
                />
                {ORG_FEATURE_LABELS[key]}
              </label>
            ))}
          </div>
        </div>

        <button type="submit" className="btn-primary">Save</button>
      </form>
    </div>
  );
}
