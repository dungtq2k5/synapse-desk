-- CreateTable
CREATE TABLE "conflict_verdicts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "chunk_id" UUID NOT NULL,
    "other_chunk_id" UUID NOT NULL,
    "conflicting" BOOLEAN NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "detail" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conflict_verdicts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "conflict_verdicts_other_chunk_id_idx" ON "conflict_verdicts"("other_chunk_id");

-- CreateIndex
CREATE UNIQUE INDEX "conflict_verdicts_chunk_id_other_chunk_id_key" ON "conflict_verdicts"("chunk_id", "other_chunk_id");

-- AddForeignKey
ALTER TABLE "conflict_verdicts" ADD CONSTRAINT "conflict_verdicts_chunk_id_fkey" FOREIGN KEY ("chunk_id") REFERENCES "document_chunks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conflict_verdicts" ADD CONSTRAINT "conflict_verdicts_other_chunk_id_fkey" FOREIGN KEY ("other_chunk_id") REFERENCES "document_chunks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

