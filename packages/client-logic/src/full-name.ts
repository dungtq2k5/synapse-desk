import {
  MAX_FULL_NAME_LENGTH,
  MIN_FULL_NAME_LENGTH,
} from '@synapsedesk/contracts';

/**
 * What a full name still needs, or null when it may be sent. Spaces around it
 * don't count: the server trims them.
 *
 * @example fullNameNeeds('M') // 'Enter your full name (at least 2 characters).'
 * @example fullNameNeeds('Maya Chen') // null
 */
export function fullNameNeeds(name: string): string | null {
  const { length } = name.trim();
  if (length < MIN_FULL_NAME_LENGTH) {
    return `Enter your full name (at least ${MIN_FULL_NAME_LENGTH} characters).`;
  }
  return length > MAX_FULL_NAME_LENGTH
    ? `Use ${MAX_FULL_NAME_LENGTH} characters or fewer.`
    : null;
}
