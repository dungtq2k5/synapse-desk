/**
 * @file Presigned uploads, as the suites build and send them.
 *
 * Types only from other packages, on purpose: the web's jest, Playwright and the load scripts
 * import it beside the services' suites.
 */

import type { UploadMethod } from '@synapsedesk/contracts';

/** What a presign answers with that sending the bytes needs. */
export type SignedUpload = {
  uploadUrl: string;
  uploadMethod: UploadMethod;
  uploadHeaders: Record<string, string>;
};

/**
 * The headers a presign answers with on a real bucket: the declared type, and
 * the declared size signed as a ceiling (`x-goog-content-length-range`).
 *
 * @example signedUploadHeaders('image/png', 2048) // { 'Content-Type': 'image/png', 'x-goog-content-length-range': '1,2048' }
 */
export function signedUploadHeaders(
  contentType: string,
  declaredBytes: number,
): Record<string, string> {
  return {
    'Content-Type': contentType,
    'x-goog-content-length-range': `1,${declaredBytes}`,
  };
}

/**
 * Sends `body` exactly as the presign answered: its method, its URL and its
 * headers, none added. A real bucket refuses a PUT that drops or changes a
 * signed header, so a suite that set its own `Content-Type` instead would
 * pass on the emulator and fail there.
 *
 * @example const sent = await uploadToPresigned(signed, new Uint8Array(bytes));
 */
export function uploadToPresigned(
  signed: SignedUpload,
  body: BodyInit,
): Promise<Response> {
  return fetch(signed.uploadUrl, {
    method: signed.uploadMethod,
    headers: signed.uploadHeaders,
    body,
  });
}
