-- CreateTable
CREATE TABLE "confirmed_attachments" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "upload_path" TEXT NOT NULL,
    "object_path" TEXT NOT NULL,
    "file_size_bytes" BIGINT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "extracted_text" TEXT,
    "confirmed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "confirmed_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "confirmed_attachments_upload_path_key" ON "confirmed_attachments"("upload_path");

-- CreateIndex
CREATE UNIQUE INDEX "confirmed_attachments_object_path_key" ON "confirmed_attachments"("object_path");

-- CreateIndex
CREATE INDEX "confirmed_attachments_confirmed_at_idx" ON "confirmed_attachments"("confirmed_at");

