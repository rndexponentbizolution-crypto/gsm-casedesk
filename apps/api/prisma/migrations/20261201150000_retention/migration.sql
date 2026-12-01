-- Audit events outlive tickets deleted by the retention job, so ticketId is no longer a foreign key.
ALTER TABLE "AuditEvent" DROP CONSTRAINT "AuditEvent_ticketId_fkey";

-- CreateTable
CREATE TABLE "AuditCheckpoint" (
    "id" TEXT NOT NULL,
    "purgedThrough" TIMESTAMP(3) NOT NULL,
    "lastHash" TEXT NOT NULL,
    "purgedCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuditCheckpoint_purgedThrough_idx" ON "AuditCheckpoint"("purgedThrough");
