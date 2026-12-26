/** @file The refusals a client acts on, as `details` beside the sentence. */

import type { PermissionCode } from './rbac.config';

/**
 * The `details.code` of a refusal a client acts on, so it switches on this and
 * not on the sentence. An error a client only shows carries none.
 * `TranscriptionErrorCode` is `POST /transcriptions`' own list.
 */
export enum RefusalCode {
  /** 402: the organization's document storage is full. */
  DOCUMENT_STORAGE_FULL = 'DOCUMENT_STORAGE_FULL',
  /** 402: the organization holds as many documents as its plan allows. */
  DOCUMENT_LIMIT_REACHED = 'DOCUMENT_LIMIT_REACHED',
  /** 400, with `limitBytes`: over the size this organization accepts. */
  DOCUMENT_TOO_LARGE = 'DOCUMENT_TOO_LARGE',
  /** 409: another organization has the address. */
  SLUG_TAKEN = 'SLUG_TAKEN',
  /** 409: another organization has the domain. */
  DOMAIN_TAKEN = 'DOMAIN_TAKEN',
  /** 409: an organization can't go from its status to that one. */
  STATUS_CHANGE_REFUSED = 'STATUS_CHANGE_REFUSED',
  /** 400, with `stripePriceId`: Stripe has no such price, or no single amount for it. */
  STRIPE_PRICE_UNKNOWN = 'STRIPE_PRICE_UNKNOWN',
  /** 400, with `stripePriceId`: the price is of another Stripe product. */
  STRIPE_PRICE_OTHER_PRODUCT = 'STRIPE_PRICE_OTHER_PRODUCT',
  /** 409, with `stripePriceId` when it's known which: the price is on a plan already. */
  STRIPE_PRICE_IN_USE = 'STRIPE_PRICE_IN_USE',
  /** 403, with `permissions`: a role can't be given what its editor doesn't hold. */
  PERMISSION_NOT_HELD = 'PERMISSION_NOT_HELD',
  /** 409: the organization would have no active Org Admin. */
  LAST_ORG_ADMIN = 'LAST_ORG_ADMIN',
  /** 409, with `memberCount`: people are still in the department. */
  DEPARTMENT_HAS_MEMBERS = 'DEPARTMENT_HAS_MEMBERS',
  /** 409: the department is the person's primary one. */
  PRIMARY_DEPARTMENT = 'PRIMARY_DEPARTMENT',
}

/** Whether a value read off an error is a {@link RefusalCode} this build knows. */
export const isRefusalCode = (value: unknown): value is RefusalCode =>
  (Object.values(RefusalCode) as unknown[]).includes(value);

/** A refusal's `details`: its code, and the data that code carries. */
export type RefusalDetails =
  | { code: RefusalCode.DOCUMENT_TOO_LARGE; limitBytes: number }
  | {
      code:
        | RefusalCode.STRIPE_PRICE_UNKNOWN
        | RefusalCode.STRIPE_PRICE_OTHER_PRODUCT;
      stripePriceId: string;
    }
  | { code: RefusalCode.STRIPE_PRICE_IN_USE; stripePriceId?: string }
  | { code: RefusalCode.PERMISSION_NOT_HELD; permissions: PermissionCode[] }
  | { code: RefusalCode.DEPARTMENT_HAS_MEMBERS; memberCount: number }
  | {
      code: Exclude<
        RefusalCode,
        | RefusalCode.DOCUMENT_TOO_LARGE
        | RefusalCode.STRIPE_PRICE_UNKNOWN
        | RefusalCode.STRIPE_PRICE_OTHER_PRODUCT
        | RefusalCode.STRIPE_PRICE_IN_USE
        | RefusalCode.PERMISSION_NOT_HELD
        | RefusalCode.DEPARTMENT_HAS_MEMBERS
      >;
    };
