'use client';

import {
  ticketsControllerConfirmAttachmentUploadV1,
  ticketsControllerPresignOpeningAttachmentV1,
  type PresignAttachmentResponseDto,
} from '@synapsedesk/api-client';
import {
  attachmentRoom,
  refusal,
  storedName,
  type AttachmentRefusal,
  isAttachmentMimeType,
  uploadRefusalReason,
} from '@synapsedesk/client-logic';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { announce } from '@/lib/toast';
import { sendFile } from '@/lib/upload';
import { type AllowedAttachmentMimeType } from '@synapsedesk/contracts';

export type Attachment = {
  key: string;
  file: File;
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
 * New ticket send with the create. The file is the caller's own until then.
 */
export const presignOpening: Presign = async (file) =>
  (
    await ticketsControllerPresignOpeningAttachmentV1({
      ...file,
    })
  ).data;

/** Where a create leaves the opening's skipped files for the ticket page. */
const SKIPPED = 'synapsedesk.opening-skipped';

/**
 * Leaves the files a create couldn't attach for the ticket page it opens,
 * which shows them under the description once.
 */
export function leaveOpeningSkipped(ticketId: string, names: string[]): void {
  if (names.length === 0) return;
  try {
    sessionStorage.setItem(SKIPPED, JSON.stringify({ ticketId, names }));
  } catch {
    // Storage blocked: the ticket opens without the notice.
  }
}

/** The files `leaveOpeningSkipped` left for this ticket, taken once. */
function takeOpeningSkipped(ticketId: string): string[] {
  try {
    const left = JSON.parse(sessionStorage.getItem(SKIPPED) ?? 'null') as {
      ticketId?: string;
      names?: string[];
    } | null;
    if (left?.ticketId !== ticketId || !Array.isArray(left.names)) return [];
    sessionStorage.removeItem(SKIPPED);
    return left.names;
  } catch {
    return [];
  }
}

/**
 * Files on their way to a message: each checked, then presigned, sent with
 * the method the presign names, and confirmed the moment its upload ends, so
 * the message (or the ticket) only binds it when sent. Up to five; a failed
 * one can be retried or removed.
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
        await sendFile(signed, item.file, (percent) =>
          patch(item.key, { percent }),
        );
        // Confirmed now, while the person is still writing: the path it
        // answers (out of `pending/`) is what the send carries.
        const confirmed = (
          await ticketsControllerConfirmAttachmentUploadV1({
            objectPath: signed.objectPath,
          })
        ).data;
        if (!confirmed) throw new Error('Not confirmed');
        patch(item.key, { state: 'done', objectPath: confirmed.objectPath });
        announce(`${item.name} attached`);
      } catch (error) {
        // A refusal says why (a file that isn't what it claims); anything else
        // is plain "failed". Retry stays either way.
        const reason = uploadRefusalReason(error) ?? undefined;
        patch(item.key, { state: 'failed', reason });
        announce(reason ? `${item.name}: ${reason}` : `${item.name} failed`);
      }
    },
    [presign, patch],
  );

  // A refused file takes no place: it's shown only to say why.
  const taken = items.filter(
    (item) => item.state !== 'too-large' && item.state !== 'unsupported',
  ).length;

  const add = useCallback(
    (files: File[]) => {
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
      if (added.length > 1) announce(`${added.length} files added`);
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
    full: attachmentRoom(taken) === 0,
    uploading: items.some((item) => item.state === 'uploading'),
    /** What the message binds: the files that finished uploading. */
    ready: items
      .filter((item) => item.state === 'done' && item.objectPath)
      .map((item) => ({ objectPath: item.objectPath!, fileName: item.name })),
  };
}

/** What this tab took for each ticket, so every render reads the same list. */
const taken = new Map<string, string[]>();
const NONE: string[] = [];
const noChanges = () => () => undefined;

/**
 * The files a create in this tab couldn't attach to the ticket's opening:
 * read from storage on the first render in the browser, none on the server.
 */
export function useOpeningSkipped(ticketId: string): string[] {
  return useSyncExternalStore(
    noChanges,
    () => {
      // Kept once found, so the notice stays for this tab; nothing found is
      // asked again, which costs one storage read.
      if (!taken.has(ticketId)) {
        const names = takeOpeningSkipped(ticketId);
        if (names.length > 0) taken.set(ticketId, names);
      }
      return taken.get(ticketId) ?? NONE;
    },
    () => NONE,
  );
}
