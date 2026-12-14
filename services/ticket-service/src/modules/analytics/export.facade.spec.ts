import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import type { CallerContext } from '@synapsedesk/contracts';
import { ExportKind, ExportStatus } from '@synapsedesk/grpc-proto';
import { ExportFacade } from './export.facade';

describe('ExportFacade', () => {
  const context = { sub: 'u-1', organizationId: 'org-1' } as CallerContext;
  const T = new Date('2026-03-01T00:00:00Z');
  const wire = { seconds: 1772323200, nanos: 0 };
  const row = (overrides: object = {}) => ({
    id: 'e1',
    status: 'READY',
    kind: 'TICKET_DAILY',
    objectPath: 'organizations/org-1/exports/e1.csv',
    rowCount: 12,
    rollupComputedAt: T,
    errorLog: null,
    createdAt: T,
    completedAt: T,
    ...overrides,
  });
  const fakes = (stored = row()) => {
    const exports = {
      request: jest.fn().mockResolvedValue({ exportId: 'e1' }),
      get: jest.fn().mockResolvedValue(stored),
    };
    const storage = {
      resolveExportUrl: jest.fn().mockResolvedValue('https://signed'),
    };
    return {
      facade: new ExportFacade(exports as never, storage as never),
      exports,
      storage,
    };
  };

  it('**a ready export answers with a signed link for its file, in the caller’s tenant**', async () => {
    const { facade, storage } = fakes();

    await expect(facade.get('e1', context)).resolves.toEqual({
      id: 'e1',
      status: ExportStatus.EXPORT_STATUS_READY,
      kind: ExportKind.EXPORT_KIND_TICKET_DAILY,
      rowCount: 12,
      rollupComputedAt: wire,
      downloadUrl: 'https://signed',
      error: undefined,
      createdAt: wire,
      completedAt: wire,
    });
    expect(storage.resolveExportUrl).toHaveBeenCalledWith(
      'organizations/org-1/exports/e1.csv',
      'org-1',
    );
  });

  it('**no link until it is ready, nor for a ready row with no file**', async () => {
    for (const stored of [
      row({
        status: 'PENDING',
        completedAt: null,
        rowCount: null,
        rollupComputedAt: null,
      }),
      row({ objectPath: null }),
    ]) {
      const { facade, storage } = fakes(stored);

      const answer = await facade.get('e1', context);

      expect(answer.downloadUrl).toBeUndefined();
      expect(storage.resolveExportUrl).not.toHaveBeenCalled();
    }
  });

  it('a failed export carries its error, and its absent times stay absent', async () => {
    const { facade } = fakes(
      row({
        status: 'FAILED',
        errorLog: 'too many rows',
        completedAt: null,
        rollupComputedAt: null,
      }),
    );

    await expect(facade.get('e1', context)).resolves.toMatchObject({
      status: ExportStatus.EXPORT_STATUS_FAILED,
      error: 'too many rows',
      completedAt: undefined,
      rollupComputedAt: undefined,
    });
  });

  it('**creates with the parsed days, department and filters, then answers as a read**', async () => {
    const { facade, exports } = fakes();
    const filters = { status: 'OPEN' };

    await expect(
      facade.create(
        {
          kind: ExportKind.EXPORT_KIND_TICKET,
          from: '2026-03-01',
          to: '2026-03-04',
          departmentId: 'd-1',
          filters,
        } as never,
        context,
      ),
    ).resolves.toMatchObject({ id: 'e1', downloadUrl: 'https://signed' });
    expect(exports.request).toHaveBeenCalledWith(
      {
        kind: 'TICKET',
        from: new Date('2026-03-01T00:00:00.000Z'),
        to: new Date('2026-03-04T00:00:00.000Z'),
        departmentId: 'd-1',
        filters,
      },
      context,
    );
    expect(exports.get).toHaveBeenCalledWith('e1', context);
  });

  it('a malformed day is refused naming its field', async () => {
    const { facade } = fakes();
    const create = (from: string, to: string) =>
      facade.create(
        { kind: ExportKind.EXPORT_KIND_TICKET, from, to } as never,
        context,
      );

    await expect(create('March', '2026-03-04')).rejects.toMatchObject({
      error: { message: '`from` must be YYYY-MM-DD' },
    });
    await expect(create('2026-03-01', 'April')).rejects.toMatchObject({
      error: { message: '`to` must be YYYY-MM-DD' },
    });
  });

  it('**refuses an unknown kind before asking for anything**', async () => {
    const { facade, exports } = fakes();

    const refusal = await facade
      .create(
        {
          kind: ExportKind.EXPORT_KIND_UNSPECIFIED,
          from: '2026-03-01',
          to: '2026-03-04',
        } as never,
        context,
      )
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(RpcException);
    expect((refusal as RpcException).getError()).toEqual({
      code: status.INVALID_ARGUMENT,
      message: 'Unknown export kind',
    });
    expect(exports.request).not.toHaveBeenCalled();
  });
});
