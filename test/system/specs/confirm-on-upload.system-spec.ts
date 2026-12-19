import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  uploadToPresigned,
  type SignedUpload,
} from '@synapsedesk/testing/upload';
import { Session, expectOk } from '../utils/client';
import { ticketDb } from '../utils/db';
import { DEMO_PASSWORD, seededActors } from '../utils/seeded-actor';

/**
 * A file confirmed the moment its upload ends, against the real gateway,
 * ticket-service, storage-service and the Storage emulator: the confirm moves
 * it out of `pending/` and keeps it, and the question that sends it binds the
 * kept file without asking storage again.
 */
const tickets = ticketDb();
const PNG = readFileSync(join(__dirname, '../../fixtures/images/avatar.png'));

afterAll(() => tickets.$disconnect());

/** The requester, signed in. */
async function requesterSession(): Promise<Session> {
  const { requester } = await seededActors();
  const session = new Session();
  expectOk(
    await session.post('/auth/login', {
      email: requester.email,
      password: DEMO_PASSWORD,
    }),
    'the requester signs in',
  );
  return session;
}

it('**a file that isn’t what it claims is refused with storage’s reason**, a 400, and nothing is kept', async () => {
  const session = await requesterSession();
  // A PDF's bytes, presigned and uploaded as a PNG.
  const pdf = Buffer.from(
    '%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n',
  );
  const signed = expectOk(
    await session.post<SignedUpload & { objectPath: string }>(
      '/tickets/attachments/upload-url',
      {
        fileName: 'quote.png',
        fileSizeBytes: pdf.length,
        mimeType: 'image/png',
      },
    ),
    'the presign',
  );
  expect((await uploadToPresigned(signed, new Uint8Array(pdf))).ok).toBe(true);

  const refused = await session.post('/tickets/attachments/confirm', {
    objectPath: signed.objectPath,
  });

  expect(refused.status).toBe(400);
  // Storage's words exactly: no "3 INVALID_ARGUMENT: " in front of them.
  expect((refused.body as { error?: string }).error).toBe(
    'File content does not match its declared type!',
  );
  expect(
    await tickets.confirmedAttachment.count({
      where: { uploadPath: signed.objectPath },
    }),
  ).toBe(0);
});

it('**an upload that was never presigned is a 404**, not a 500', async () => {
  const session = await requesterSession();
  const signed = expectOk(
    await session.post<{ objectPath: string }>(
      '/tickets/attachments/upload-url',
      {
        fileName: 'real.png',
        fileSizeBytes: PNG.length,
        mimeType: 'image/png',
      },
    ),
    'the presign',
  );
  // The caller's own prefix, a file name no presign gave: no pending record.
  const unknown = signed.objectPath.replace(
    /[^/]+\.png$/,
    '00000000-0000-4000-8000-000000000000.png',
  );

  const refused = await session.post('/tickets/attachments/confirm', {
    objectPath: unknown,
  });

  expect(refused.status).toBe(404);
});

it('**presigned, never uploaded is a 400**, the caller’s to fix, not storage being down', async () => {
  const session = await requesterSession();
  const signed = expectOk(
    await session.post<{ objectPath: string }>(
      '/tickets/attachments/upload-url',
      {
        fileName: 'never.png',
        fileSizeBytes: PNG.length,
        mimeType: 'image/png',
      },
    ),
    'the presign',
  );

  const refused = await session.post('/tickets/attachments/confirm', {
    objectPath: signed.objectPath,
  });

  expect(refused.status).toBe(400);
  expect((refused.body as { error?: string }).error).toBe(
    'No object was uploaded to that path!',
  );
});

it('**a file confirmed at upload is bound by the question that sends it**, under the path the confirm gave', async () => {
  const { requester } = await seededActors();
  const session = new Session();
  expectOk(
    await session.post('/auth/login', {
      email: requester.email,
      password: DEMO_PASSWORD,
    }),
    'the requester signs in',
  );

  const signed = expectOk(
    await session.post<SignedUpload & { objectPath: string }>(
      '/tickets/attachments/upload-url',
      {
        fileName: 'screen.png',
        fileSizeBytes: PNG.length,
        mimeType: 'image/png',
      },
    ),
    'the presign',
  );
  expect((await uploadToPresigned(signed, new Uint8Array(PNG))).ok).toBe(true);

  const confirmed = expectOk(
    await session.post<{
      objectPath: string;
      sizeBytes: number;
      contentType: string;
    }>('/tickets/attachments/confirm', { objectPath: signed.objectPath }),
    'the confirm at upload',
  );
  expect(confirmed).toEqual({
    objectPath: signed.objectPath.replace('/pending/', '/'),
    sizeBytes: PNG.length,
    contentType: 'image/png',
  });
  expect(
    await tickets.confirmedAttachment.count({
      where: { objectPath: confirmed.objectPath },
    }),
  ).toBe(1);

  // A committed path can't be confirmed again (its pending record is
  // consumed), so it binding at all is the binding having asked no one.
  const created = expectOk(
    await session.post<{ id: string; skippedAttachments: string[] }>(
      '/chat/conversations',
      {
        title: 'Why does this screen crash?',
        message: 'It crashes on this screen every time I open the report.',
        attachments: [
          { objectPath: confirmed.objectPath, fileName: 'screen.png' },
        ],
      },
    ),
    'the question',
  );

  expect(created.skippedAttachments).toEqual([]);
  expect(
    await tickets.messageAttachment.findMany({
      where: { ticketId: created.id },
      select: { fileUrl: true, fileName: true },
    }),
  ).toEqual([{ fileUrl: confirmed.objectPath, fileName: 'screen.png' }]);
  expect(
    await tickets.confirmedAttachment.count({
      where: { objectPath: confirmed.objectPath },
    }),
  ).toBe(0);
});
