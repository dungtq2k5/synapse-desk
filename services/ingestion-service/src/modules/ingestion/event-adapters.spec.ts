import { Logger } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { DocumentEventPublisher } from '../events/document-event.publisher';
import { EntitlementsConsumer } from '../ai-settings/entitlements.consumer';
import { DocumentUploadedConsumer } from './document-uploaded.consumer';
import { ScopeChangedConsumer } from './scope-changed.consumer';
import { ScopeFanoutProcessor } from './scope-fanout.processor';
import { SCOPE_FANOUT_JOB_NAME } from '@synapsedesk/contracts';

afterEach(() => jest.restoreAllMocks());
const quiet = (level: 'error' | 'warn') =>
  jest.spyOn(Logger.prototype, level).mockImplementation(() => {});

describe('ScopeFanoutProcessor', () => {
  const scope = {
    departmentIds: ['d-1'],
    isOrganizationWide: false,
    isDeleted: false,
  };
  const event = (restricting: boolean) => ({
    documentId: 'doc-1',
    organizationId: 'org-1',
    restricting,
  });
  const build = (drift: unknown[] = [], current: unknown = scope) => {
    const order: string[] = [];
    const writer = {
      currentScope: jest.fn().mockResolvedValue(current),
      writeQdrant: jest.fn(() => {
        order.push('qdrant');
        return Promise.resolve();
      }),
      writeChunks: jest.fn(() => {
        order.push('chunks');
        return Promise.resolve();
      }),
      findScopeDrift: jest.fn().mockResolvedValue(drift),
    };
    const conflicts = {
      retestAudience: jest.fn(() => {
        order.push('retest');
        return Promise.resolve();
      }),
    };
    return {
      processor: new ScopeFanoutProcessor(writer as never, conflicts as never),
      writer,
      conflicts,
      order,
    };
  };
  const job = (data: unknown, name = SCOPE_FANOUT_JOB_NAME) =>
    ({ name, data }) as never;

  it('**a restriction narrows the vector store first, then the rows**, fatally, then retests conflicts', async () => {
    const { processor, writer, order } = build();

    await processor.process(job(event(true)));

    expect(order).toEqual(['qdrant', 'chunks', 'retest']);
    expect(writer.writeQdrant).toHaveBeenCalledWith('doc-1', 'org-1', scope, {
      fatal: true,
    });
    expect(writer.writeChunks).toHaveBeenCalledWith('doc-1', scope);
  });

  it('**a widening writes the rows first, then the vector store**, fatally', async () => {
    const { processor, writer, order } = build();

    await processor.process(job(event(false)));

    expect(order).toEqual(['chunks', 'qdrant', 'retest']);
    expect(writer.writeQdrant).toHaveBeenCalledWith('doc-1', 'org-1', scope, {
      fatal: true,
    });
  });

  it('**drift left after the writes fails the job, so BullMQ retries it**', async () => {
    const { processor } = build([{ id: 'c-1' }, { id: 'c-2' }]);

    await expect(processor.process(job(event(true)))).rejects.toThrow(
      '2 chunk row(s) of doc-1 still disagree with their document',
    );
  });

  it('a document gone before pickup is skipped with a warning', async () => {
    const warn = quiet('warn');
    const { processor, writer } = build([], null);

    await processor.process(job(event(true)));

    expect(writer.writeQdrant).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Document doc-1 no longer exists; skipping fan-out',
    );
  });

  it('an unknown job is ignored with a warning', async () => {
    const warn = quiet('warn');
    const { processor, writer } = build();

    await processor.process(job(event(true), 'other'));

    expect(writer.currentScope).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "Ignoring unknown job 'other' on this queue",
    );
  });
});

describe('DocumentUploadedConsumer', () => {
  const uploaded = {
    organizationId: 'org-1',
    documentId: 'doc-1',
    ingestionJobId: 'j-1',
    objectPath: 'organizations/org-1/doc.pdf',
    fileType: 'pdf',
    ocrLanguages: ['eng'],
    extra: 'ignored',
  };

  it('**queues the ingestion the event names**', async () => {
    const enqueue = jest.fn().mockResolvedValue(undefined);

    await new DocumentUploadedConsumer({ enqueue } as never).handle(
      uploaded as never,
    );

    expect(enqueue).toHaveBeenCalledWith({
      organizationId: 'org-1',
      documentId: 'doc-1',
      ingestionJobId: 'j-1',
      objectPath: 'organizations/org-1/doc.pdf',
      fileType: 'pdf',
      ocrLanguages: ['eng'],
    });
  });

  it.each(['documentId', 'ingestionJobId', 'objectPath'])(
    '**drops an event without its %s, as an error**',
    async (field) => {
      const error = quiet('error');
      const enqueue = jest.fn();

      await new DocumentUploadedConsumer({ enqueue } as never).handle({
        ...uploaded,
        [field]: '',
      } as never);

      expect(enqueue).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('arrived incomplete; dropping it'),
      );
    },
  );

  it('**a queue that refuses is logged as an error naming the document**, not thrown', async () => {
    const error = quiet('error');
    const enqueue = jest.fn().mockRejectedValue(new Error('redis down'));

    await new DocumentUploadedConsumer({ enqueue } as never).handle(
      uploaded as never,
    );

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Could not queue ingestion for doc-1: redis down',
      ),
    );
  });
});

describe('ScopeChangedConsumer and EntitlementsConsumer', () => {
  it('**queues the scope change as it came**; drops one with no document', async () => {
    const error = quiet('error');
    const enqueue = jest.fn().mockResolvedValue(undefined);
    const consumer = new ScopeChangedConsumer({ enqueue } as never);
    const event = { documentId: 'doc-1', restricting: true };

    await consumer.handle(event as never);
    await consumer.handle({ restricting: true } as never);

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(event);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('arrived with no documentId'),
    );
  });

  it('**an entitlements change drops that tenant’s cached AI settings**; drops one with no tenant', () => {
    const error = quiet('error');
    const invalidate = jest.fn();
    const consumer = new EntitlementsConsumer({ invalidate } as never);

    consumer.handle({ organizationId: 'org-1' } as never);
    consumer.handle({} as never);

    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith('org-1');
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('arrived with no organizationId'),
    );
  });
});

describe('DocumentEventPublisher', () => {
  it('**emits the event on its own subject**', () => {
    const emit = jest.fn(() => of(undefined));
    const event = { pattern: 'document.updated', documentId: 'doc-1' };

    new DocumentEventPublisher({ emit } as never).publish(event as never);

    expect(emit).toHaveBeenCalledWith('document.updated', event);
  });

  it('a failed publish is logged as an error naming the subject and document', () => {
    const error = quiet('error');
    const emit = jest.fn(() => throwError(() => new Error('nats down')));

    new DocumentEventPublisher({ emit } as never).publish({
      pattern: 'document.updated',
      documentId: 'doc-1',
    } as never);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to publish document.updated for document doc-1: nats down',
      ),
    );
  });
});
