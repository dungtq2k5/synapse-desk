-- AlterTable
ALTER TABLE "device_sessions" ADD COLUMN     "successor_id" UUID,
ADD COLUMN     "successor_sealed" BYTEA;

