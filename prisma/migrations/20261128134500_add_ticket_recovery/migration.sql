-- CreateTable
CREATE TABLE "TicketRecoveryCode" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TicketRecoveryCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TicketRecoverySession" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT NOT NULL,

    CONSTRAINT "TicketRecoverySession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TicketRecoveryCode_identifier_createdAt_idx" ON "TicketRecoveryCode"("identifier", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "TicketRecoverySession_tokenHash_key" ON "TicketRecoverySession"("tokenHash");

-- AddForeignKey
ALTER TABLE "TicketRecoverySession" ADD CONSTRAINT "TicketRecoverySession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

