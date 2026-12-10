-- The three columns that held device trust before it moved to
-- `trusted_devices` (20261207120829_trusted_devices, which copied what they
-- held). Nothing has read or written them since. Dropped in the same release:
-- nothing was deployed between the two, so ADR 0044's two-release rule has no
-- earlier image to protect.

-- DropIndex
DROP INDEX "device_sessions_device_token_hash_key";

-- AlterTable
ALTER TABLE "device_sessions" DROP COLUMN "device_token_hash",
DROP COLUMN "is_trusted",
DROP COLUMN "trusted_until";

