"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { ORG_FEATURE_KEYS, type OrgFeatureKey } from "@/lib/org-features";

async function requireAdmin() {
  const session = await auth();
  if (session?.user?.role !== "ADMIN") throw new Error("Forbidden");
  return session;
}

// enabledFeatures comes straight off a checkbox FormData — filtered against
// the closed set rather than trusted as-is, so a stale/tampered form value
// can never write an unknown string into the allowlist Organization rows
// elsewhere in the app read back out as OrgFeatureKey (see hasOrgFeature).
function sanitizeFeatures(raw: string[]): OrgFeatureKey[] {
  return raw.filter((f): f is OrgFeatureKey => (ORG_FEATURE_KEYS as readonly string[]).includes(f));
}

export async function setOrgFeatureAccess(organizationId: string, formData: FormData) {
  await requireAdmin();

  const isFeatureRestricted = formData.get("isFeatureRestricted") === "on";
  const enabledFeatures = sanitizeFeatures(formData.getAll("enabledFeatures").map(String));

  await prisma.organization.update({
    where: { id: organizationId },
    data: { isFeatureRestricted, enabledFeatures },
  });

  revalidatePath("/admin/organizations");
  revalidatePath(`/admin/organizations/${organizationId}`);
}
