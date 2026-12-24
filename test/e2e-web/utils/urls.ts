import { UUID_IN_TEXT } from '@synapsedesk/contracts';

/** A ticket's own page: `/tickets/<id>`. */
export const TICKET_URL = new RegExp(`/tickets/${UUID_IN_TEXT.source}$`);
