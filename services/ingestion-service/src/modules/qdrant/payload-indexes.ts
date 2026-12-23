import { QDRANT_PAYLOAD_FIELDS } from '@synapsedesk/contracts';

/**
 * The payload indexes every collection of chunks has: the filter's fields, and
 * the document a re-scope updates by.
 *
 * rag-service creates the same ones at its own boot
 * (`rag_service/qdrant/collection.py`). They must agree, params included:
 * Qdrant keeps the last index created on a field, so a difference would leave
 * whichever service booted last to decide.
 */
export const PAYLOAD_INDEXES = [
  // `is_tenant` keeps each tenant's points together on disk.
  [QDRANT_PAYLOAD_FIELDS.organizationId, { type: 'keyword', is_tenant: true }],
  [QDRANT_PAYLOAD_FIELDS.isDeleted, 'bool'],
  [QDRANT_PAYLOAD_FIELDS.departmentIds, 'keyword'],
  [QDRANT_PAYLOAD_FIELDS.isOrganizationWide, 'bool'],
  [QDRANT_PAYLOAD_FIELDS.documentId, 'keyword'],
  [QDRANT_PAYLOAD_FIELDS.isStaged, 'bool'],
] as const;
