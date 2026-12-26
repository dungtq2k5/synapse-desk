import type { UploadMethod } from '@synapsedesk/contracts';

/** What a presign answers with that the upload itself needs. */
export type SignedUpload = {
  uploadUrl: string;
  uploadMethod: UploadMethod;
  uploadHeaders: Record<string, string>;
};

/**
 * Sends a file's bytes to a presigned storage URL with the method the presign
 * named (`PUT` to a signed URL, `POST` to the local Storage emulator) and its
 * headers exactly as given: on a real bucket they include the signed size
 * range, without which Google refuses the PUT. Reports progress as a whole
 * percent.
 *
 * @example await sendFile(signed, file, setPercent);
 */
export function sendFile(
  signed: SignedUpload,
  file: File,
  onProgress: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(signed.uploadMethod, signed.uploadUrl);
    for (const [name, value] of Object.entries(signed.uploadHeaders)) {
      request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    request.onload = () =>
      request.status < 300
        ? resolve()
        : reject(new Error(`Storage answered ${request.status}`));
    request.onerror = () => reject(new Error('The upload failed'));
    request.send(file);
  });
}
