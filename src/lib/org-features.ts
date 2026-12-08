import { prisma } from "@/lib/prisma";

// Closed set of organizer feature keys an Organization's enabledFeatures
// allowlist may reference (see isFeatureRestricted/enabledFeatures on
// Organization in prisma/schema.prisma). Named after the real /dashboard/*
// sections they gate, not invented categories, so adding a gated surface
// means adding both a route and a key here — never a standalone flag that
// drifts from what a reseller contract actually sells.
//
// Deliberately NOT included — every org gets these regardless of
// isFeatureRestricted, because they're core ticketing infrastructure, not
// upsells: events (an organizer who can't create/manage events isn't an
// organizer), team (staff management), devices (gate-scanning registration
// — restricting this would leave a restricted client's gate crew unable to
// check anyone in), settlements/payments/withdrawals (a reseller's
// merchants still need to get paid), audit (accountability trail, not a
// feature). This list reflects what's actually optional/premium today —
// the real split is a contract decision per reseller, not something this
// file should assume on its own; add/remove keys as those contracts are
// actually negotiated.
export const ORG_FEATURE_KEYS = [
  "analytics", // /dashboard/analytics
  "ads", // /dashboard/ads — AdBroadcast + featured marketplace listings
  "loyalty", // /dashboard/loyalty — LoyaltyReward
  "seasonPasses", // /dashboard/season-passes
  "support", // /dashboard/support — SupportTicket
  "customerCrm", // /dashboard/customers — CustomerNote + Broadcast messaging
  "resale", // ResaleListing / Event.resaleEnabled — ticket resale marketplace
] as const;

export type OrgFeatureKey = (typeof ORG_FEATURE_KEYS)[number];

// Human labels for the admin console's checkboxes (src/app/admin/organizations)
// — the single place this list needs a display name, so it lives next to the
// closed set itself rather than duplicated in the page.
export const ORG_FEATURE_LABELS: Record<OrgFeatureKey, string> = {
  analytics: "Analytics",
  ads: "Chaap Ads",
  loyalty: "Loyalty rewards",
  seasonPasses: "Season passes",
  support: "Support",
  customerCrm: "Customers & broadcasts",
  resale: "Ticket resale",
};

type FeatureGatedOrg = {
  isFeatureRestricted: boolean;
  enabledFeatures: string[];
};

// isFeatureRestricted=false (every org today, and every organizer who signs
// up directly with Chaap rather than through a white-label reseller)
// short-circuits to true for every key — this is what makes shipping the
// column a no-op for existing orgs. Only a restricted white-label client's
// org ever consults the allowlist. Call this from each gated API
// route/handler itself, not just the UI that links to it — a restricted
// client's own branded frontend could otherwise call a disabled feature's
// endpoint directly.
export function hasOrgFeature(org: FeatureGatedOrg, feature: OrgFeatureKey): boolean {
  if (!org.isFeatureRestricted) return true;
  return org.enabledFeatures.includes(feature);
}

// DB-backed read for a page.tsx's own redirect check — org not already in
// hand (unlike session, which never carries isFeatureRestricted/
// enabledFeatures: those can change at any time via the admin console at
// /admin/organizations, so they're read fresh rather than cached on the
// JWT). Returns false (never throws) for a missing org, same fail-closed
// posture as hasOrgFeature itself.
export async function orgHasFeature(organizationId: string, feature: OrgFeatureKey): Promise<boolean> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { isFeatureRestricted: true, enabledFeatures: true },
  });
  return !!org && hasOrgFeature(org, feature);
}

// The actions.ts/API-route counterpart — throws instead of returning false,
// matching the existing requireViewer()-style guards (GATE_CREW role check,
// OWNER-only checks) every one of these call sites already throws through.
// Callers add this as one line inside their own requireViewer()/requireOwner(),
// right after the role check, not as a replacement for it.
export async function requireOrgFeature(organizationId: string, feature: OrgFeatureKey): Promise<void> {
  if (!(await orgHasFeature(organizationId, feature))) {
    throw new Error("Forbidden");
  }
}
