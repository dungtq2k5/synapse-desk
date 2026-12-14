import { Logger } from '@nestjs/common';
import type { ClientGrpc } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import type { CallerContext } from '@synapsedesk/grpc-proto';
import { AttachmentExtractorClient } from './attachment-extractor.client';

describe('AttachmentExtractorClient', () => {
  const context = { sub: 'u1', organizationId: 'o1' } as CallerContext;
  const client = (extractAttachmentText: () => unknown) => {
    const extractor = new AttachmentExtractorClient({
      getService: () => ({ extractAttachmentText }),
    } as unknown as ClientGrpc);
    extractor.onModuleInit();
    return extractor;
  };
  afterEach(() => jest.restoreAllMocks());

  it('**asks ingestion for the file’s text, and returns it**', async () => {
    const extract = jest.fn(() => of({ markdown: '# Invoice' }));

    await expect(
      client(extract).extract('o1/a.pdf', 'application/pdf', context),
    ).resolves.toBe('# Invoice');
    expect(extract).toHaveBeenCalledWith(
      { objectPath: 'o1/a.pdf', mimeType: 'application/pdf' },
      expect.anything(),
    );
  });

  it('**a failure is no text, with its gRPC code kept and a warning naming the file**', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const failing = client(() =>
      throwError(() => Object.assign(new Error('too big'), { code: 8 })),
    );

    await expect(
      failing.attempt('o1/a.pdf', 'application/pdf', context),
    ).resolves.toEqual({
      ok: false,
      code: 8,
    });
    await expect(
      failing.extract('o1/a.pdf', 'application/pdf', context),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Could not extract text from 'o1/a.pdf' (application/pdf)",
      ),
    );
  });

  it('a failure with no gRPC code keeps none', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});

    await expect(
      client(() => throwError(() => new Error('boom'))).attempt(
        'p',
        'text/plain',
        context,
      ),
    ).resolves.toEqual({ ok: false, code: null });
  });
});
