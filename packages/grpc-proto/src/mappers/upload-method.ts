import { requireProtoTimestamp, type ProtoTimestamp } from './timestamp';

/** How a presigned upload's bytes are sent: see `PresignUploadResponse.upload_method`. */
export type UploadMethod = 'PUT' | 'POST';

/**
 * A presign answer's method. An empty one comes from a storage-service that
 * predates the field, which always meant a PUT.
 *
 * @example uploadMethodOf('') // 'PUT'
 * @example uploadMethodOf('POST') // 'POST'
 */
export function uploadMethodOf(wire: string): UploadMethod {
  return wire === 'POST' ? 'POST' : 'PUT';
}

/** A presigned upload as a service hands it on: where, how, with which headers, and until when. */
export type PresignedUpload = {
  uploadUrl: string;
  uploadMethod: UploadMethod;
  /** What the upload must send, exactly: storage-service's `upload_headers`. */
  uploadHeaders: Record<string, string>;
  objectPath: string;
  expiresAt: Date;
};

/**
 * A presign answer off the wire, from storage-service or a service passing one
 * on.
 *
 * @throws Error if `expiresAt` is missing, which the protos require.
 */
export function toPresignedUpload(response: {
  uploadUrl: string;
  uploadMethod: string;
  uploadHeaders: Record<string, string>;
  objectPath: string;
  expiresAt?: ProtoTimestamp;
}): PresignedUpload {
  return {
    uploadUrl: response.uploadUrl,
    uploadMethod: uploadMethodOf(response.uploadMethod),
    uploadHeaders: response.uploadHeaders,
    objectPath: response.objectPath,
    expiresAt: requireProtoTimestamp(response.expiresAt, 'expiresAt'),
  };
}
