-- AlterTable: expand only. Existing rows stay NULL (unknown, never guessed),
-- which billing reads as "not billing's": a restriction older than this column
-- is lifted by a Super Admin, never by a Stripe event. Every status writer sets
-- it from here on.
ALTER TABLE "organizations" ADD COLUMN "status_source" VARCHAR(20);
