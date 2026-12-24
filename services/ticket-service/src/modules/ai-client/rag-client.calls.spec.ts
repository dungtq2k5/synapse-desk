import { status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { AnswerStatus } from '@synapsedesk/contracts';
import type { CallerContext } from '@synapsedesk/contracts';
import { RagClientService } from './rag-client.service';

/** What each call asks rag-service, what it hands back, and how a failure reads. */
describe('RagClientService: the calls', () => {
  const context = { sub: 'u-1', organizationId: 'org-1' } as CallerContext;
  const history = [{ role: 'user', content: 'Hi' }] as never;
  const build = (
    rag: Record<string, unknown> = {},
    url: string | null = 'rag:50055',
  ) => {
    const service = new RagClientService(
      { get: () => url ?? undefined } as never,
      { getService: () => rag } as never,
    );
    service.onModuleInit();
    return service;
  };
  afterEach(() => jest.restoreAllMocks());

  it('**unconfigured, it is unavailable, and each capability refuses by name**', async () => {
    const service = build({}, null);

    expect(service.isAvailable).toBe(false);
    for (const [call, capability] of [
      [
        () => service.generateReplyDraft('t', history, context),
        'AI reply drafting',
      ],
      [
        () => service.generateSummary('t', history, context),
        'AI summarization',
      ],
      [
        () =>
          service.getSuggestions('t', history, context, {
            title: 'a',
            body: 'b',
          }),
        'AI suggestions',
      ],
      [
        () => service.classifyTicket('t', 'a', 'b', [], context),
        'AI classification',
      ],
    ] as const) {
      await expect(call()).rejects.toMatchObject({
        error: {
          code: status.UNAVAILABLE,
          message: `[http:503] ${capability} is not yet available`,
        },
      });
    }
    expect(build().isAvailable).toBe(true);
    const get = jest.fn(() => 'rag:50055');
    new RagClientService({ get } as never, {} as never);
    expect(get).toHaveBeenCalledWith('RAG_SERVICE_URL');
  });

  it('**a draft asks with its defaults, and maps status and citations**', async () => {
    const draft = jest.fn(() =>
      of({
        draft: 'Reply',
        generationId: 'g-1',
        status: 1,
        citations: [
          {
            chunkId: 'c',
            documentId: 'd',
            documentTitle: 'T',
            vectorPointId: 'v',
          },
          {
            chunkId: 'c2',
            documentId: 'd',
            documentTitle: 'T',
            pageNumber: 3,
            vectorPointId: 'v2',
          },
        ],
      }),
    );

    const answer = await build({ draft }).generateReplyDraft(
      't-1',
      history,
      context,
    );

    expect(draft).toHaveBeenCalledWith(
      { ticketId: 't-1', history, maxRetries: 1, attachments: [] },
      expect.anything(),
    );
    expect(answer).toMatchObject({
      content: 'Reply',
      generationId: 'g-1',
      status: AnswerStatus.DOC_ANSWER,
      citations: [
        {
          chunkId: 'c',
          documentId: 'd',
          documentTitle: 'T',
          pageNumber: null,
          vectorPointId: 'v',
        },
        {
          chunkId: 'c2',
          documentId: 'd',
          documentTitle: 'T',
          pageNumber: 3,
          vectorPointId: 'v2',
        },
      ],
    });
  });

  it('**a summary asks whether escalation triggered it**, and maps every field', async () => {
    const summarize = jest.fn(() =>
      of({
        summaryText: 'S',
        suggestedAction: 'A',
        confidenceScore: 0.7,
        modelName: 'm',
        generationId: 'g-2',
      }),
    );

    await expect(
      build({ summarize }).generateSummary('t-1', history, context),
    ).resolves.toEqual({
      summaryText: 'S',
      suggestedAction: 'A',
      confidenceScore: 0.7,
      modelName: 'm',
      generationId: 'g-2',
    });
    expect(summarize).toHaveBeenCalledWith(
      { ticketId: 't-1', history, triggeredByEscalation: false },
      expect.anything(),
    );
  });

  it('**suggestions ask with the subject**, and map items and articles', async () => {
    const suggest = jest.fn(() =>
      of({
        suggestions: [{ title: 'a', body: 'b', confidenceScore: 0.5 }],
        articles: [
          { documentId: 'd', documentTitle: 'T', score: 0.9 },
          { documentId: 'd2', documentTitle: 'T2', pageNumber: 2, score: 0.8 },
        ],
        degraded: 0,
      }),
    );

    await expect(
      build({ suggest }).getSuggestions('t-1', history, context, {
        title: 'Ti',
        body: 'Bo',
      }),
    ).resolves.toEqual({
      items: [{ title: 'a', body: 'b', confidenceScore: 0.5 }],
      articles: [
        { documentId: 'd', documentTitle: 'T', pageNumber: null, score: 0.9 },
        { documentId: 'd2', documentTitle: 'T2', pageNumber: 2, score: 0.8 },
      ],
      degraded: null,
    });
    expect(suggest).toHaveBeenCalledWith(
      { ticketId: 't-1', history, title: 'Ti', body: 'Bo' },
      expect.anything(),
    );
  });

  it('**classification asks with the departments**, and reads only a known priority', async () => {
    const departments = [{ id: 'd-1', name: 'IT' }];
    const answer = (suggestedPriority: string) =>
      jest.fn(() =>
        of({
          suggestedDepartmentId: 'd-1',
          suggestedPriority,
          confidenceScore: 0.6,
        }),
      );
    const classify = answer('HIGH');

    await expect(
      build({ classify }).classifyTicket(
        't-1',
        'Ti',
        'Bo',
        departments,
        context,
      ),
    ).resolves.toEqual({
      suggestedDepartmentId: 'd-1',
      suggestedPriority: 'HIGH',
      confidenceScore: 0.6,
    });
    expect(classify).toHaveBeenCalledWith(
      {
        ticketId: 't-1',
        title: 'Ti',
        body: 'Bo',
        departments,
        attachments: [],
      },
      expect.anything(),
    );
    await expect(
      build({ classify: answer('SOMEDAY') }).classifyTicket(
        't',
        'a',
        'b',
        [],
        context,
      ),
    ).resolves.toMatchObject({ suggestedPriority: null });
  });

  it('similar-ticket search is refused as not yet available', async () => {
    await expect(build().listSimilarTickets()).rejects.toMatchObject({
      error: {
        code: status.UNAVAILABLE,
        message: '[http:503] Similar-ticket search is not yet available',
      },
    });
  });

  describe('a failed call', () => {
    const failing = (error: unknown) =>
      build({ summarize: () => throwError(() => error) }).generateSummary(
        't',
        history,
        context,
      );

    it('**keeps rag-service’s own refusal as it came**', async () => {
      const refusal = new RpcException({
        code: status.FAILED_PRECONDITION,
        message: 'no',
      });

      await expect(failing(refusal)).rejects.toBe(refusal);
    });

    it('**keeps a gRPC code and its details**, or says the request failed', async () => {
      await expect(
        failing(
          Object.assign(new Error('x'), {
            code: status.RESOURCE_EXHAUSTED,
            details: 'quota',
          }),
        ),
      ).rejects.toMatchObject({
        error: { code: status.RESOURCE_EXHAUSTED, message: 'quota' },
      });
      await expect(
        failing(Object.assign(new Error('x'), { code: status.INTERNAL })),
      ).rejects.toMatchObject({
        error: { code: status.INTERNAL, message: 'The AI request failed' },
      });
      await expect(
        failing(
          Object.assign(new Error('x'), { code: status.INTERNAL, details: '' }),
        ),
      ).rejects.toMatchObject({
        error: { code: status.INTERNAL, message: 'The AI request failed' },
      });
    });

    it('**anything else is the AI service not responding, logged**', async () => {
      const logged = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => {});

      await expect(failing(new Error('socket hang up'))).rejects.toMatchObject({
        error: {
          code: status.UNAVAILABLE,
          message: '[http:503] The AI service is not responding',
        },
      });
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining('rag-service call failed: socket hang up'),
      );
    });
  });
});
