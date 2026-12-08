-- AlterTable
ALTER TABLE "TicketType" ADD COLUMN     "includedCreditCents" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "WalletTransaction" ADD COLUMN     "sourceOrderId" TEXT;

