-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "exhibitorBookingCutoffHours" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "exhibitorBookingEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "TicketType" ADD COLUMN     "dimensionsLabel" TEXT,
ADD COLUMN     "exhibitorZone" TEXT,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'GENERAL',
ADD COLUMN     "parentSpaceTicketTypeId" TEXT,
ADD COLUMN     "staffPassesPerSpace" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "TicketType_parentSpaceTicketTypeId_key" ON "TicketType"("parentSpaceTicketTypeId");

-- CreateIndex
CREATE INDEX "TicketType_eventId_kind_idx" ON "TicketType"("eventId", "kind");

-- AddForeignKey
ALTER TABLE "TicketType" ADD CONSTRAINT "TicketType_parentSpaceTicketTypeId_fkey" FOREIGN KEY ("parentSpaceTicketTypeId") REFERENCES "TicketType"("id") ON DELETE CASCADE ON UPDATE CASCADE;

