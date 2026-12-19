-- CreateTable
CREATE TABLE "ticket_create_claims" (
    "organization_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "client_request_id" UUID NOT NULL,
    "ticket_id" UUID,
    "claimed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_create_claims_pkey" PRIMARY KEY ("organization_id","author_id","client_request_id")
);

-- CreateIndex
CREATE INDEX "ticket_create_claims_claimed_at_idx" ON "ticket_create_claims"("claimed_at");

