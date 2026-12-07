-- Device trust moves from `device_sessions` to its own table, so a sign-out
-- keeps it and a refresh no longer copies a unique hash onto the next row.
-- Expand only (ADR 0044): the old trust columns stay, unread and unwritten,
-- until a later release drops them.

-- AlterTable
ALTER TABLE "device_sessions" ADD COLUMN     "trusted_device_id" UUID;

-- CreateTable
CREATE TABLE "trusted_devices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "device_name" VARCHAR(100),
    "trusted_until" TIMESTAMPTZ NOT NULL,
    "last_used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trusted_devices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "trusted_devices_token_hash_key" ON "trusted_devices"("token_hash");

-- CreateIndex
CREATE INDEX "trusted_devices_user_id_idx" ON "trusted_devices"("user_id");

-- CreateIndex
CREATE INDEX "trusted_devices_trusted_until_idx" ON "trusted_devices"("trusted_until");

-- CreateIndex
CREATE INDEX "device_sessions_trusted_device_id_idx" ON "device_sessions"("trusted_device_id");

-- AddForeignKey
ALTER TABLE "device_sessions" ADD CONSTRAINT "device_sessions_trusted_device_id_fkey" FOREIGN KEY ("trusted_device_id") REFERENCES "trusted_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trusted_devices" ADD CONSTRAINT "trusted_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Move the trust the old columns hold. Only live trust moves: a row whose
-- `trusted_until` has passed skips no prompt today either. A hash is unique on
-- `device_sessions`, so each remembered device is one row here, granted when
-- its session began.
INSERT INTO "trusted_devices" ("user_id", "token_hash", "device_name", "trusted_until", "created_at")
SELECT "user_id", "device_token_hash", "device_name", "trusted_until", "created_at"
FROM "device_sessions"
WHERE "is_trusted"
  AND "device_token_hash" IS NOT NULL
  AND "trusted_until" > now();

-- And the session it was granted on keeps naming it, so removing that session
-- from the sessions list still ends the trust.
UPDATE "device_sessions" AS s
SET "trusted_device_id" = t."id"
FROM "trusted_devices" AS t
WHERE s."device_token_hash" = t."token_hash";
