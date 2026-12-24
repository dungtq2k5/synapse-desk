import {
  ticketsControllerConfirmAttachmentUploadV1,
  ticketsControllerPresignOpeningAttachmentV1,
  type PresignAttachmentResponseDto,
} from '@synapsedesk/api-client';
import {
  attachmentRoom,
  refusal,
  storedName,
  isAttachmentMimeType,
  type AttachmentFile,
  type AttachmentRefusal,
  uploadRefusalReason,
} from '@synapsedesk/client-logic';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  type AllowedAttachmentMimeType,
} from '@synapsedesk/contracts';
import {
  getDocumentAsync,
  type DocumentPickerAsset,
} from 'expo-document-picker';
import { File, UploadType } from 'expo-file-system';
import {
  launchCameraAsync,
  launchImageLibraryAsync,
  requestCameraPermissionsAsync,
  type ImagePickerAsset,
} from 'expo-image-picker';
import { useCallback, useRef, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

/** A file chosen on the phone: what the rules read, and where it lives. */
export type Picked = AttachmentFile & { uri: string };

export type Attachment = {
  key: string;
  file: Picked;
  /** The name it's stored under: the file's, shortened to the limit. */
  name: string;
  state: 'uploading' | 'done' | 'failed' | AttachmentRefusal;
  percent: number;
  objectPath?: string;
  /** Why the server refused it, for a failed one; absent when retrying may help. */
  reason?: string;
};

/** What the server asks for a file, and how a presign is had for it. */
export type Presign = (file: {
  fileName: string;
  mimeType: AllowedAttachmentMimeType;
  fileSizeBytes: number;
}) => Promise<PresignAttachmentResponseDto | null | undefined>;

/**
 * A presign for a ticket that doesn't exist yet: its opening, which Ask and
 * New ticket send with the create.
 */
export const presignOpening: Presign = async (file) =>
  (await ticketsControllerPresignOpeningAttachmentV1(file)).data;

/**
 * Sends a file's bytes as the raw body to a presigned storage URL, with the
 * method the presign named (`PUT` to a signed URL, `POST` to the local Storage
 * emulator) and its headers exactly as given: on a real bucket they include
 * the signed size range, without which Google refuses the PUT. Reports
 * progress as a whole percent.
 *
 * @example await sendFile(signed, picked.uri, setPercent);
 */
export async function sendFile(
  signed: Pick<
    PresignAttachmentResponseDto,
    'uploadUrl' | 'uploadMethod' | 'uploadHeaders'
  >,
  uri: string,
  onProgress: (percent: number) => void,
): Promise<void> {
  const answer = await new File(uri).upload(signed.uploadUrl, {
    httpMethod: signed.uploadMethod,
    uploadType: UploadType.BINARY_CONTENT,
    headers: signed.uploadHeaders,
    onProgress: ({ bytesSent, totalBytes }) => {
      if (totalBytes > 0)
        onProgress(Math.round((bytesSent / totalBytes) * 100));
    },
  });
  if (answer.status >= 300) {
    throw new Error(`Storage answered ${answer.status}`);
  }
}

/**
 * Files from Android's file picker, limited to the types a message takes,
 * copied to the app's cache and named as the picker shows them.
 */
export async function pickFiles(): Promise<Picked[]> {
  const chosen = await getDocumentAsync({
    multiple: true,
    type: [...ALLOWED_ATTACHMENT_MIME_TYPES],
  });
  return chosen.canceled
    ? []
    : chosen.assets.map((asset: DocumentPickerAsset) =>
        picked(asset.uri, asset.name, asset.mimeType, asset.size),
      );
}

/** A picked file, read from the file where the picker leaves no detail. */
function picked(
  uri: string,
  name: string | null | undefined,
  type: string | undefined,
  size: number | undefined,
): Picked {
  const file = new File(uri);
  return {
    uri,
    name: name ?? file.name,
    type: type ?? file.type,
    size: size ?? file.size,
  };
}

const two = (n: number) => String(n).padStart(2, '0');

/**
 * A photo's name, since Android gives none worth showing (the photo picker
 * names it by its media id, the camera by a random one): "Photo", the phone's
 * local date and time it was picked (dots in the time, which every system
 * allows in a file name), a number when one pick holds several, and the
 * extension its type has.
 *
 * @example photoName(new Date(2026, 11, 8, 21, 5, 9), 'image/jpeg') // 'Photo 2026-12-08 21.05.09.jpg'
 */
export function photoName(at: Date, type: string, nth = 1): string {
  const date = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  const time = `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`;
  const subtype = type.split('/')[1] ?? '';
  const extension = subtype === 'jpeg' ? 'jpg' : subtype;
  return `Photo ${date} ${time}${nth > 1 ? ` (${nth})` : ''}.${extension}`;
}

/** Picked photos, each named by `photoName` at the moment they were picked. */
function fromImages(assets: ImagePickerAsset[]): Picked[] {
  const at = new Date();
  return assets.map((asset, index) => {
    const file = picked(asset.uri, null, asset.mimeType, asset.fileSize);
    return { ...file, name: photoName(at, file.type, index + 1) };
  });
}

/** Images from Android's photo picker, up to `room` of them. */
export async function pickPhotos(room: number): Promise<Picked[]> {
  const chosen = await launchImageLibraryAsync({
    mediaTypes: 'images',
    allowsMultipleSelection: true,
    selectionLimit: room,
  });
  return chosen.canceled ? [] : fromImages(chosen.assets);
}

/**
 * A photo from the camera, once the camera is allowed: `'denied'` when it
 * isn't, and no camera opens.
 */
export async function takePhoto(): Promise<Picked[] | 'denied'> {
  const permission = await requestCameraPermissionsAsync();
  if (!permission.granted) return 'denied';
  const taken = await launchCameraAsync({ mediaTypes: 'images' });
  return taken.canceled ? [] : fromImages(taken.assets);
}

/**
 * Files on their way to a message, as the web's: each checked, then
 * presigned, sent with the method and headers the presign names, and
 * confirmed the moment its upload ends, so the message (or the ticket) only
 * binds it when sent. Up to five; a failed one can be retried or removed.
 */
export function useAttachments(presign: Presign) {
  const [items, setItems] = useState<Attachment[]>([]);
  const counter = useRef(0);

  const patch = useCallback(
    (key: string, change: Partial<Attachment>) =>
      setItems((current) =>
        current.map((item) =>
          item.key === key ? { ...item, ...change } : item,
        ),
      ),
    [],
  );

  const upload = useCallback(
    async (item: Attachment) => {
      patch(item.key, { state: 'uploading', percent: 0, reason: undefined });
      try {
        // `refusal` kept every other type from reaching an upload.
        const mimeType = item.file.type;
        if (!isAttachmentMimeType(mimeType)) {
          throw new Error(`Not an attachment type: ${mimeType}`);
        }
        const signed = await presign({
          fileName: item.name,
          mimeType,
          fileSizeBytes: item.file.size,
        });
        if (!signed) throw new Error('No upload URL');
        await sendFile(signed, item.file.uri, (percent) =>
          patch(item.key, { percent }),
        );
        // Confirmed now, while the person is still writing: the path it
        // answers (out of `pending/`) is what the send carries, so sending
        // binds the file without waiting on storage.
        const confirmed = (
          await ticketsControllerConfirmAttachmentUploadV1({
            objectPath: signed.objectPath,
          })
        ).data;
        if (!confirmed) throw new Error('Not confirmed');
        patch(item.key, { state: 'done', objectPath: confirmed.objectPath });
        AccessibilityInfo.announceForAccessibility(`${item.name} attached`);
      } catch (error) {
        console.warn(`Uploading ${item.name} failed`, error);
        // A refusal says why (a file that isn't what it claims); anything else
        // is plain "failed". Retry stays either way.
        const reason = uploadRefusalReason(error) ?? undefined;
        patch(item.key, { state: 'failed', reason });
        AccessibilityInfo.announceForAccessibility(
          reason ? `${item.name}: ${reason}` : `${item.name} failed`,
        );
      }
    },
    [presign, patch],
  );

  // A refused file takes no place: it's shown only to say why.
  const taken = items.filter(
    (item) => item.state !== 'too-large' && item.state !== 'unsupported',
  ).length;

  const add = useCallback(
    (files: Picked[]) => {
      const added = files
        .slice(0, attachmentRoom(taken))
        .map((file): Attachment => ({
          key: `file-${++counter.current}`,
          file,
          name: storedName(file.name),
          state: refusal(file) ?? 'uploading',
          percent: 0,
        }));
      if (added.length === 0) return;
      setItems((current) => [...current, ...added]);
      if (added.length > 1)
        AccessibilityInfo.announceForAccessibility(
          `${added.length} files added`,
        );
      for (const item of added) {
        if (item.state === 'uploading') void upload(item);
      }
    },
    [taken, upload],
  );

  const remove = useCallback(
    (key: string) =>
      setItems((current) => current.filter((item) => item.key !== key)),
    [],
  );

  const retry = useCallback(
    (key: string) => {
      const item = items.find((each) => each.key === key);
      if (item) void upload(item);
    },
    [items, upload],
  );

  return {
    items,
    add,
    remove,
    retry,
    clear: useCallback(() => setItems([]), []),
    room: attachmentRoom(taken),
    full: attachmentRoom(taken) === 0,
    uploading: items.some((item) => item.state === 'uploading'),
    /** What the message binds: the files that finished uploading. */
    ready: items
      .filter((item) => item.state === 'done' && item.objectPath)
      .map((item) => ({ objectPath: item.objectPath!, fileName: item.name })),
  };
}

export type Attachments = ReturnType<typeof useAttachments>;

/**
 * The files a create couldn't attach to a ticket's opening, by ticket, for
 * the ticket to name under its description while the app runs, as the web
 * keeps them for its tab.
 */
const openingSkipped = new Map<string, string[]>();

/** Leaves the files a create couldn't attach for the ticket it opens. */
export function leaveOpeningSkipped(ticketId: string, names: string[]): void {
  if (names.length > 0) openingSkipped.set(ticketId, names);
}

/** The files `leaveOpeningSkipped` left for this ticket, none otherwise. */
export function useOpeningSkipped(ticketId: string): string[] {
  const [names] = useState(() => openingSkipped.get(ticketId) ?? []);
  return names;
}
