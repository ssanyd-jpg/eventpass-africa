-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "isFeatureRestricted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "enabledFeatures" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
