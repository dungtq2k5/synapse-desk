import { fileSize, limitSize } from './format';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type AllowedAttachmentMimeType,
} from '@synapsedesk/contracts';

/** Why a file can't be attached. */
export type AttachmentRefusal = 'too-large' | 'unsupported';

/** What these rules read of a file: a browser's `File` or a picked asset. */
export type AttachmentFile = { type: string; size: number; name: string };

const ALLOWED: ReadonlySet<string> = new Set(ALLOWED_ATTACHMENT_MIME_TYPES);

/**
 * The longest a name's last `.part` can be, the dot included, and still count
 * as its extension. Longer, or holding whitespace, it is part of the name:
 * the dot in `Notes 2026.10.12 meeting about …` starts no extension.
 */
export const MAX_EXTENSION_LENGTH = 16;

/**
 * A file name's extension, lowercased and without its dot; empty when the name
 * has none. A name with no dot has no extension, and neither does one whose
 * only dot leads it (`.env`).
 *
 * @example fileExtension('Deck.PDF') // 'pdf'
 * @example fileExtension('README') // ''
 */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * The name a file is stored under: a name over the limit keeps its extension
 * and loses the end of the rest, so it is never longer than the limit.
 *
 * @example storedName('report.pdf') // 'report.pdf'
 */
export function storedName(name: string): string {
  if (name.length <= MAX_ATTACHMENT_FILE_NAME_LENGTH) return name;
  const dot = name.lastIndexOf('.');
  const tail = dot > 0 ? name.slice(dot) : '';
  const extension =
    tail.length <= MAX_EXTENSION_LENGTH && !/\s/.test(tail) ? tail : '';
  return (
    name.slice(0, MAX_ATTACHMENT_FILE_NAME_LENGTH - extension.length) +
    extension
  );
}

/**
 * Why a file can't be attached, checked before any upload; null when it can.
 *
 * @example refusal({ type: 'image/png', size: 1024, name: 'a.png' }) // null
 */
export function refusal(file: AttachmentFile): AttachmentRefusal | null {
  if (!ALLOWED.has(file.type)) return 'unsupported';
  if (file.size > MAX_ATTACHMENT_BYTES) return 'too-large';
  return null;
}

/** Whether a file's type is one a message may attach: what `refusal` allows. */
export function isAttachmentMimeType(
  type: string,
): type is AllowedAttachmentMimeType {
  return ALLOWED_ATTACHMENT_MIME_TYPES.some((allowed) => allowed === type);
}

/**
 * How many more files a message takes beside the `taken` it holds (a refused
 * file takes no place); none once it's full.
 *
 * @example attachmentRoom(3) // 2
 */
export function attachmentRoom(taken: number): number {
  return Math.max(0, MAX_ATTACHMENTS_PER_MESSAGE - taken);
}

/**
 * What a failed upload's row says in place of "Upload failed.": the server's
 * reason when it refused the file (a 4xx from the presign or the confirm), or
 * `null` when nothing was said about the file itself (no answer, a 5xx, 408,
 * 429, or the storage upload failing), where retrying may well work.
 *
 * Read by shape, as `sendQuestion` reads errors, so it needs no client class.
 * The reason is the response body's own words (the gateway's `error`, or a
 * `message`), already written for people. Never `ApiError.message` itself,
 * which falls back to "HTTP 400" when the body said nothing.
 *
 * @example uploadRefusalReason(new ApiError(400, { error: 'File content does not match its declared type!' })) // 'File content does not match its declared type!'
 * @example uploadRefusalReason(new TypeError('Failed to fetch')) // null
 */
export function uploadRefusalReason(error: unknown): string | null {
  const { status, body } = (error ?? {}) as {
    status?: unknown;
    body?: unknown;
  };
  if (typeof status !== 'number' || status < 400 || status >= 500) return null;
  if (status === 408 || status === 429) return null;
  const { error: words, message } = (body ?? {}) as {
    error?: unknown;
    message?: unknown;
  };
  const reason = typeof words === 'string' ? words : message;
  return typeof reason === 'string' && reason.trim() ? reason : null;
}

/** What a file may be, said where files are dropped or chosen. */
export const FILE_HINT = `PDF, Word, Excel, images, CSV or text. Up to ${MAX_ATTACHMENTS_PER_MESSAGE} files, ${limitSize(MAX_ATTACHMENT_BYTES)} each.`;

/** Said in its place once a message holds as many files as it may. */
export const FILES_FULL_HINT = `${MAX_ATTACHMENTS_PER_MESSAGE} of ${MAX_ATTACHMENTS_PER_MESSAGE} files. Remove one to attach another.`;

/** @example overSizeText(12_582_912) // '12.0 MB is over the 10 MB limit.' */
export function overSizeText(bytes: number): string {
  return `${fileSize(bytes)} is over the ${limitSize(MAX_ATTACHMENT_BYTES)} limit.`;
}
