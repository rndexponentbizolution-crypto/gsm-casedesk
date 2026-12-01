-- CreateTable
CREATE TABLE "UnregisteredSender" (
    "id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "messageCount" INTEGER NOT NULL DEFAULT 0,
    "lastText" TEXT,
    "firstMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "blockedAt" TIMESTAMP(3),
    "metaBlocked" BOOLEAN NOT NULL DEFAULT false,
    "metaBlockError" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewedBy" TEXT,

    CONSTRAINT "UnregisteredSender_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UnregisteredSender_phone_key" ON "UnregisteredSender"("phone");

-- CreateIndex
CREATE INDEX "UnregisteredSender_blockedAt_idx" ON "UnregisteredSender"("blockedAt");

-- CreateIndex
CREATE INDEX "UnregisteredSender_lastMessageAt_idx" ON "UnregisteredSender"("lastMessageAt");
