import { describe, expect, it } from "vitest";
import { createTestOrganization } from "@/lib/test-fixtures";
import { hasOrgFeature, orgHasFeature, requireOrgFeature } from "@/lib/org-features";

describe("hasOrgFeature", () => {
  it("allows every key when isFeatureRestricted is false, regardless of enabledFeatures", () => {
    expect(hasOrgFeature({ isFeatureRestricted: false, enabledFeatures: [] }, "ads")).toBe(true);
    expect(hasOrgFeature({ isFeatureRestricted: false, enabledFeatures: ["loyalty"] }, "ads")).toBe(true);
  });

  it("only allows allowlisted keys when isFeatureRestricted is true", () => {
    const org = { isFeatureRestricted: true, enabledFeatures: ["analytics", "support"] };
    expect(hasOrgFeature(org, "analytics")).toBe(true);
    expect(hasOrgFeature(org, "support")).toBe(true);
    expect(hasOrgFeature(org, "ads")).toBe(false);
  });

  it("denies every key for a restricted org with an empty allowlist", () => {
    expect(hasOrgFeature({ isFeatureRestricted: true, enabledFeatures: [] }, "resale")).toBe(false);
  });
});

describe("orgHasFeature", () => {
  it("reads isFeatureRestricted/enabledFeatures fresh from the organization row", async () => {
    const unrestricted = await createTestOrganization();
    expect(await orgHasFeature(unrestricted.id, "ads")).toBe(true);

    const restricted = await createTestOrganization({ isFeatureRestricted: true, enabledFeatures: ["loyalty"] });
    expect(await orgHasFeature(restricted.id, "loyalty")).toBe(true);
    expect(await orgHasFeature(restricted.id, "ads")).toBe(false);
  });

  it("fails closed for a missing organization", async () => {
    expect(await orgHasFeature("not-a-real-org-id", "ads")).toBe(false);
  });
});

describe("requireOrgFeature", () => {
  it("resolves for an allowed feature and throws for a disallowed one", async () => {
    const restricted = await createTestOrganization({ isFeatureRestricted: true, enabledFeatures: ["support"] });
    await expect(requireOrgFeature(restricted.id, "support")).resolves.toBeUndefined();
    await expect(requireOrgFeature(restricted.id, "ads")).rejects.toThrow("Forbidden");
  });
});
