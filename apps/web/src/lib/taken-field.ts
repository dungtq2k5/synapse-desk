import { ApiError } from '@synapsedesk/api-client';
import { RefusalCode } from '@synapsedesk/contracts';

/**
 * The field another organization's address or domain was refused for, with the
 * words under it; null for any other error.
 */
export function takenField(
  error: unknown,
): { slug: string } | { domain: string } | null {
  const code = error instanceof ApiError ? error.refusal?.code : null;
  if (code === RefusalCode.SLUG_TAKEN)
    return { slug: 'That address is already taken by another organization.' };
  if (code === RefusalCode.DOMAIN_TAKEN)
    return { domain: 'That domain is already used by another organization.' };
  return null;
}
