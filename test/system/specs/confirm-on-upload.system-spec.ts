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
