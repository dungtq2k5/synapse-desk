-- The mark that an escalation is still to be announced moves from its notice
-- (20261224053513_hand_over_unannounced) to its status change: every escalation has
-- one, and only a hand-over has a notice.

-- AlterTable
ALTER TABLE "ticket_messages" DROP COLUMN "unannounced_since";

-- AlterTable
ALTER TABLE "ticket_status_changes" ADD COLUMN     "notice_id" UUID,
ADD COLUMN     "unannounced_since" TIMESTAMPTZ;
