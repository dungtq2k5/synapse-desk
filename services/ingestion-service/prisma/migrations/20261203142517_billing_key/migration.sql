-- AlterTable
ALTER TABLE "ai_generations" ADD COLUMN     "billed" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "billing_key" VARCHAR(200);

