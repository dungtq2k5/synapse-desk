import type { TicketsControllerListV1Params } from '@synapsedesk/api-client';

/** A page of the requests list: newest activity first, 20 at a time. */
export const LIST_PAGE: TicketsControllerListV1Params = {
  page: 1,
  limit: 20,
  sortBy: 'updatedAt',
  sortOrder: 'DESC',
};
