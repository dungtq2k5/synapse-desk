/**
 * @file String shaping: slugs, masking and URL tidying.
 */

import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  ORGANIZATION_DOMAIN_PATTERN,
  ORGANIZATION_SLUG_PATTERN,
} from '@synapsedesk/contracts';
import { extractEmailDomain } from '@synapsedesk/core';

/**
 * A workspace slug from an email's domain: its alphanumeric runs, lowercased
 * and joined by single hyphens.
 *
 * @example generateUniqueOrganizationSlug('a@xn--mnchen-3ya.de') // 'xn-mnchen-3ya-de'
 */
export function generateUniqueOrganizationSlug(email: string): string {
  const domain = extractEmailDomain(email);
  const slug = (domain ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('-');
  if (!slug) throw new Error('Invalid email domain');

  return slug;
}

/**
 * A taken slug with a suffix, cut so the result stays inside the column's 100
 * characters and never ends the cut on a hyphen.
 *
 * @example suffixedSlug('acme-com', '3fa9c1') // 'acme-com-3fa9c1'
 */
export function suffixedSlug(slug: string, suffix: string): string {
  const head = slug.slice(0, 99 - suffix.length);

  return `${head.endsWith('-') ? head.slice(0, -1) : head}-${suffix}`;
}

/**
 * A requested slug, trimmed and lowercased, or INVALID_ARGUMENT when it breaks
 * `ORGANIZATION_SLUG_PATTERN`.
 *
 * @example parseOrganizationSlug(' Acme-Corp ') // 'acme-corp'
 */
export function parseOrganizationSlug(requested: string): string {
  const slug = requested.trim().toLowerCase();
  if (!ORGANIZATION_SLUG_PATTERN.test(slug)) {
    throw new RpcException({
      code: status.INVALID_ARGUMENT,
      message:
        'Slug may contain only lowercase letters, numbers and single hyphens',
    });
  }

  return slug;
}

/**
 * A requested organization domain, trimmed and lowercased, or `null` for the
 * empty string, which clears it.
 *
 * @throws RpcException `INVALID_ARGUMENT` when it isn't a domain.
 * @example parseOrganizationDomain(' Acme.com ') // 'acme.com'
 */
export function parseOrganizationDomain(requested: string): string | null {
  const domain = requested.trim().toLowerCase();
  if (!domain) return null;
  if (!ORGANIZATION_DOMAIN_PATTERN.test(domain)) {
    throw new RpcException({
      code: status.INVALID_ARGUMENT,
      message: `'${domain}' is not a valid domain`,
    });
  }

  return domain;
}

/**
 * Hides most of an address while leaving enough to recognize it:
 * `alice@acme.com` -> `a***e@acme.com`.
 *
 * Used on the password-reset pre-flight so the UI can confirm which account is
 * being reset without the endpoint becoming a way to read addresses out of the
 * database given a stolen token.
 */
export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';

  const visible =
    local.length <= 2
      ? `${local[0] ?? ''}***`
      : `${local[0]}***${local.at(-1)}`;

  return `${visible}@${domain}`;
}
