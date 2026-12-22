-- CreateTable
CREATE TABLE "ai_transcriptions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "surface" VARCHAR(20) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "language" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_transcriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_transcriptions_organization_id_created_at_idx" ON "ai_transcriptions"("organization_id", "created_at" DESC);

