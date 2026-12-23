import { status } from '@grpc/grpc-js';
import type { Metadata } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import {
  AiGenerationOutcome,
  DocumentFlagResolution,
  systemContext,
  type CallerContext,
} from '@synapsedesk/contracts';
import {
  AiModelTier as ProtoAiModelTier,
  AiGenerationOutcome as ProtoOutcome,
  DocumentFlagResolution as ProtoResolution,
  packRequestContext,
} from '@synapsedesk/grpc-proto';
import { AiLedgerGrpcController } from './ai-ledger/ai-ledger-grpc.controller';
import { GenerationIdTakenError } from './ai-ledger/ai-ledger.service';
import { DocumentsGrpcController } from './documents/documents-grpc.controller';
import { PlatformGrpcController } from './platform/platform-grpc.controller';

type Call = { dep: number; method: string; args: unknown[] };

/** A controller over recording fakes: every dependency answers any call. */
function build<T>(Controller: new (...deps: never[]) => T) {
  const calls: Call[] = [];
  const deps = Array.from(
    { length: Controller.length },
    (_, dep) =>
      new Proxy(
        {},
        {
          get:
            (_target, method: string) =>
            (...args: unknown[]) => {
              calls.push({ dep, method, args });
              return Promise.resolve(`answer:${method}`);
            },
        },
      ),
  );
  return { controller: new Controller(...(deps as never[])), calls };
}

const caller: CallerContext = {
  ip: '10.0.0.1',
  userAgent: 'jest',
  sub: 'u-1',
  organizationId: 'org-1',
  isSuperAdmin: false,
  departmentIds: [],
  permissionCodes: [],
  isEmailVerified: true,
};
const metadata = packRequestContext(caller);
const unpacked = expect.objectContaining({
  sub: 'u-1',
  organizationId: 'org-1',
});

const CONTROLLERS = {
  DocumentsGrpcController,
  AiLedgerGrpcController,
} as const;

/** The methods that are not "the service's same-named method, request and caller". */
const DIFFERENT: Record<
  string,
  {
    method: string;
    args: (request: {
      id: string;
      objectPath: string;
      mimeType: string;
    }) => unknown[];
  }
> = {
  getStorageUsage: { method: 'getStorageUsage', args: () => [unpacked] },
  extractAttachmentText: {
    method: 'extract',
    args: (r) => [r.objectPath, r.mimeType, 'org-1'],
  },
  getDocumentFlag: { method: 'getDocumentFlag', args: (r) => [r.id, unpacked] },
  deleteDocumentFlag: {
    method: 'deleteDocumentFlag',
    args: (r) => [r.id, unpacked],
  },
};
/** Their own rows below. */
const OWN_ROWS = new Set([
  'recordGeneration',
  'recordTranscription',
  'getAiEntitlement',
  'resolveDocumentFlag',
  'recordGenerationOutcome',
  'runAiRollup',
  'getAiJobHealth',
]);

const methodsOf = (Controller: { prototype: object }) =>
  Object.getOwnPropertyNames(Controller.prototype).filter(
    (name) =>
      name !== 'constructor' &&
      !OWN_ROWS.has(name) &&
      typeof (Controller.prototype as Record<string, unknown>)[name] ===
        'function' &&
      // Private helpers are named, not part of the service.
      name !== 'runOrBackfill',
  );

const GENERATION_ID = '6f1c2b1e-3a4d-4e5f-8a9b-0c1d2e3f4a5b';
const ORG_ID = '2f3e4d5c-6b7a-4899-8a0b-1c2d3e4f5a6b';

describe('the ingestion gRPC controllers', () => {
  const cases = Object.entries(CONTROLLERS).flatMap(([name, Controller]) =>
    methodsOf(Controller).map((method) => [name, method] as const),
  );

  it('reach every controller method (a control)', () => {
    expect(cases.length).toBeGreaterThan(20);
  });

  it.each(cases)(
    '**%s.%s hands its service the request and the unpacked caller, and answers with its answer**',
    async (name, method) => {
      const { controller, calls } = build(
        CONTROLLERS[name as keyof typeof CONTROLLERS] as never,
      );
      const request = {
        id: 'r-1',
        objectPath: 'o/p',
        mimeType: 'text/plain',
        marker: method,
      };
      const expected = DIFFERENT[method] ?? {
        method,
        args: (r: unknown) => [r, unpacked],
      };

      const answer = await (
        controller as Record<string, (r: unknown, m: Metadata) => unknown>
      )[method](request, metadata);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        dep: expect.any(Number),
        method: expected.method,
        args: expected.args(request),
      });
      expect(answer).toBe(`answer:${expected.method}`);
    },
  );
});

describe('DocumentsGrpcController: resolving a flag', () => {
  it('**resolves with the resolution, the caller and the comment**', async () => {
    const { controller, calls } = build(DocumentsGrpcController);

    await controller.resolveDocumentFlag(
      {
        id: 'f-1',
        resolution: ProtoResolution.DOCUMENT_FLAG_RESOLUTION_FIXED,
        comment: 'ok',
      },
      metadata,
    );

    expect(calls).toEqual([
      {
        dep: expect.any(Number),
        method: 'resolve',
        args: ['f-1', DocumentFlagResolution.FIXED, unpacked, 'ok'],
      },
    ]);
  });

  it('**refuses a flag resolution without one**, asking nothing', async () => {
    const { controller, calls } = build(DocumentsGrpcController);

    await expect(
      controller.resolveDocumentFlag({ id: 'f-1', resolution: 0 }, metadata),
    ).rejects.toMatchObject({
      error: {
        code: status.INVALID_ARGUMENT,
        message: 'A resolution is required',
      },
    });
    expect(calls).toEqual([]);
  });

  it('**extracting text needs a tenant**', () => {
    const { controller } = build(DocumentsGrpcController);

    expect(() =>
      controller.extractAttachmentText(
        { objectPath: 'o', mimeType: 'text/plain' },
        packRequestContext({ ...caller, organizationId: null }),
      ),
    ).toThrow();
  });
});

describe('AiLedgerGrpcController: outcomes, the rollup and job health', () => {
  const fakes = () => {
    const ledger = {
      recordOutcome: jest.fn().mockResolvedValue(AiGenerationOutcome.EDITED),
    };
    const rollup = {
      backfill: jest.fn().mockResolvedValue({ tenants: 2, rows: 5 }),
    };
    const sequence = {
      run: jest.fn().mockResolvedValue({ tenants: 3, rows: 6, failed: [] }),
    };
    const modules = { get: jest.fn(() => sequence) };
    const jobHealth = { list: jest.fn() };
    const audit = { recordJobRun: jest.fn() };
    const controller = new AiLedgerGrpcController(
      ledger as never,
      {} as never,
      rollup as never,
      jobHealth as never,
      modules as never,
      audit as never,
    );
    return { controller, ledger, rollup, sequence, jobHealth, audit };
  };
  const outcome = {
    generationId: 'g-1',
    resultingMessageId: 'm-1',
    ticketId: 't-1',
    sentText: 'Hi',
  };

  describe("a tenant's AI entitlement", () => {
    const system = packRequestContext(systemContext('org-1'));
    const answering = (outcome: Promise<unknown>) => {
      const entitlement = jest.fn(() => outcome);
      const controller = new AiLedgerGrpcController(
        { entitlement } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      return { controller, entitlement };
    };
    afterEach(() => jest.restoreAllMocks());

    it("**answers a background caller with the tenant's budget, cycle start and tier**", async () => {
      const { controller, entitlement } = answering(
        Promise.resolve({
          budgetMicros: 5_000_000n,
          billingCycleStart: new Date('2026-11-17T09:30:00.000Z'),
          aiModelTier: 'QUALITY',
        }),
      );

      await expect(
        controller.getAiEntitlement({ organizationId: 'org-1' }, system),
      ).resolves.toEqual({
        budgetMicros: 5_000_000,
        billingCycleStart: { seconds: 1_794_907_800, nanos: 0 },
        aiModelTier: ProtoAiModelTier.AI_MODEL_TIER_QUALITY,
      });
      expect(entitlement).toHaveBeenCalledWith('org-1');
    });

    it('**refuses a caller that is not a background job**, reading nothing', async () => {
      const { controller, entitlement } = answering(Promise.resolve({}));

      await expect(
        controller.getAiEntitlement({ organizationId: 'org-1' }, metadata),
      ).rejects.toThrow('This lookup is for background jobs only');
      expect(entitlement).not.toHaveBeenCalled();
    });

    it("**passes an unreadable allowance on as auth's refusal**, never a default", async () => {
      const refusal = new Error('Could not verify the AI allowance');
      const { controller } = answering(Promise.reject(refusal));

      await expect(
        controller.getAiEntitlement({ organizationId: 'org-1' }, system),
      ).rejects.toBe(refusal);
    });
  });

  describe('recording a generation', () => {
    const generation = {
      organizationId: ORG_ID,
      userId: '8d1c2b3a-4f5e-4d6c-9b7a-0e1f2a3b4c5d',
      ticketId: '9e2d3c4b-5a6f-4e7d-8c8b-1f2a3b4c5d6e',
      purpose: 'DRAFT',
      modelName: 'm',
      promptTokens: 10,
      completionTokens: 5,
      latencyMs: 300,
      status: 'SUCCESS',
      content: 'Reply',
      retrievedChunkIds: ['af3e4d5c-6b7a-4f8e-9d9c-2a3b4c5d6e7f'],
      citedChunkIds: ['af3e4d5c-6b7a-4f8e-9d9c-2a3b4c5d6e7f'],
      attachmentCount: 2,
      generationId: GENERATION_ID,
      occurredAt: { seconds: 1_700_000_000, nanos: 5_000_000 },
    };
    // What `record` receives: the caller's id and time, as the row's.
    const { generationId, occurredAt, ...fields } = generation;
    const recorded = {
      ...fields,
      id: generationId,
      occurredAt: new Date(occurredAt.seconds * 1000 + occurredAt.nanos / 1e6),
    };
    const system = packRequestContext(systemContext(ORG_ID));
    const recording = () => {
      const record = jest.fn(() => 'gen-1');
      const controller = new AiLedgerGrpcController(
        {
          record,
          alertOnCounter: jest.fn().mockResolvedValue(undefined),
        } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      return { controller, record };
    };
    afterEach(() => jest.restoreAllMocks());

    it('**records every field for a background caller and answers its id**', async () => {
      const { controller, record } = recording();

      await expect(
        controller.recordGeneration(generation as never, system),
      ).resolves.toEqual({
        generationId: 'gen-1',
      });
      expect(record).toHaveBeenCalledWith(recorded);
    });

    it.each([
      ['absent', undefined],
      ['not a UUID', 'gen-1'],
    ])(
      '**refuses a generation id that is %s**, recording nothing',
      async (_, id) => {
        const { controller, record } = recording();

        await expect(
          controller.recordGeneration(
            { ...generation, generationId: id } as never,
            system,
          ),
        ).rejects.toThrow("in field 'generation_id' is not a UUID");
        expect(record).not.toHaveBeenCalled();
      },
    );

    it('**refuses an occurred_at more than 5 minutes ahead**, naming both times', async () => {
      const { controller, record } = recording();
      const ahead = new Date(Date.now() + 6 * 60 * 1000);

      await expect(
        controller.recordGeneration(
          {
            ...generation,
            occurredAt: {
              seconds: Math.floor(ahead.getTime() / 1000),
              nanos: 0,
            },
          },
          system,
        ),
      ).rejects.toThrow(
        /^Field 'occurred_at' \(\S+\) is more than 5 minutes ahead of the ledger's clock \(\S+\)$/,
      );
      expect(record).not.toHaveBeenCalled();
    });

    it('accepts an occurred_at a little ahead, and any in the past', async () => {
      const { controller, record } = recording();
      const slightlyAhead = Math.floor((Date.now() + 4 * 60 * 1000) / 1000);

      await controller.recordGeneration(
        {
          ...generation,
          occurredAt: { seconds: slightlyAhead, nanos: 0 },
        },
        system,
      );

      // The fixture's own time is in 2023.
      expect(record).toHaveBeenCalledTimes(1);
      await controller.recordGeneration(generation, system);
      expect(record).toHaveBeenCalledTimes(2);
    });

    it('**refuses a request without occurred_at**, recording nothing', async () => {
      const { controller, record } = recording();

      await expect(
        controller.recordGeneration(
          { ...generation, occurredAt: undefined },
          system,
        ),
      ).rejects.toThrow("Field 'occurred_at' is required");
      expect(record).not.toHaveBeenCalled();
    });

    it('records an absent user, ticket and content as null', async () => {
      const { controller, record } = recording();

      await controller.recordGeneration(
        {
          ...generation,
          userId: undefined,
          ticketId: undefined,
          content: undefined,
        },
        system,
      );

      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: null,
          ticketId: null,
          content: null,
        }),
      );
    });

    it('**refuses a caller that is not a background job**, recording nothing', async () => {
      const { controller, record } = recording();

      await expect(
        controller.recordGeneration(generation as never, metadata),
      ).rejects.toThrow('This lookup is for background jobs only');
      expect(record).not.toHaveBeenCalled();
    });

    it('**refuses an unknown status by name**', async () => {
      const { controller, record } = recording();

      await expect(
        controller.recordGeneration({ ...generation, status: 'DONE' }, system),
      ).rejects.toThrow("Unknown generation status 'DONE' in field 'status'");
      expect(record).not.toHaveBeenCalled();
    });

    it('**records an unknown purpose as sent, and logs an error naming it**', async () => {
      const { controller, record } = recording();
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => {});

      await controller.recordGeneration(
        { ...generation, purpose: 'POEM' },
        system,
      );

      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: 'POEM' }),
      );
      expect(error).toHaveBeenCalledWith(
        `Unknown generation purpose 'POEM' for ${ORG_ID}; recorded as sent`,
      );
      error.mockClear();
      await controller.recordGeneration(generation, system);
      expect(error).not.toHaveBeenCalled();
    });
  });

  describe('recording a transcription', () => {
    const TRANSCRIPTION_ID = '0d9a7c2e-1b3f-4c5d-9e8f-7a6b5c4d3e2f';
    const USER_ID = '1e2d3c4b-5a69-4788-9a1b-2c3d4e5f6a7b';
    const transcription = {
      organizationId: ORG_ID,
      userId: USER_ID,
      surface: 'TICKET_REPLY',
      durationMs: 3_120,
      language: 'vi',
      transcriptionId: TRANSCRIPTION_ID,
      occurredAt: { seconds: 1_700_000_000, nanos: 5_000_000 },
    };
    const system = packRequestContext(systemContext(ORG_ID));
    const recording = (
      recordTranscription = jest.fn().mockResolvedValue(TRANSCRIPTION_ID),
    ) => {
      const controller = new AiLedgerGrpcController(
        { recordTranscription } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      return { controller, recordTranscription };
    };

    it('**records every field for a background caller and answers its id**', async () => {
      const { controller, recordTranscription } = recording();

      await expect(
        controller.recordTranscription(transcription, system),
      ).resolves.toEqual({ transcriptionId: TRANSCRIPTION_ID });
      expect(recordTranscription).toHaveBeenCalledWith({
        id: TRANSCRIPTION_ID,
        occurredAt: new Date(1_700_000_000_005),
        organizationId: ORG_ID,
        userId: USER_ID,
        surface: 'TICKET_REPLY',
        durationMs: 3_120,
        language: 'vi',
      });
    });

    it('**refuses a caller that is not a background job**, recording nothing', async () => {
      const { controller, recordTranscription } = recording();

      await expect(
        controller.recordTranscription(transcription, metadata),
      ).rejects.toThrow('This lookup is for background jobs only');
      expect(recordTranscription).not.toHaveBeenCalled();
    });

    it('**a write the ledger could not make is UNAVAILABLE**, for the caller to retry', async () => {
      const { controller } = recording(
        jest.fn().mockRejectedValue(new Error('connection lost')),
      );

      await expect(
        controller.recordTranscription(transcription, system),
      ).rejects.toMatchObject({
        error: {
          code: status.UNAVAILABLE,
          message: `The ledger could not record transcription ${TRANSCRIPTION_ID}; retry it`,
        },
      });
    });

    it("**another tenant's id is ALREADY_EXISTS**", async () => {
      const { controller } = recording(
        jest
          .fn()
          .mockRejectedValue(
            new GenerationIdTakenError(
              TRANSCRIPTION_ID,
              ORG_ID,
              'Transcription',
            ),
          ),
      );

      await expect(
        controller.recordTranscription(transcription, system),
      ).rejects.toMatchObject({
        error: {
          code: status.ALREADY_EXISTS,
          message: `Transcription id ${TRANSCRIPTION_ID} is already recorded for another tenant, not ${ORG_ID}`,
        },
      });
    });
  });

  it('**records an outcome with the caller and answers it on the wire**', async () => {
    const { controller, ledger } = fakes();

    await expect(
      controller.recordGenerationOutcome(outcome as never, metadata),
    ).resolves.toEqual({
      outcome: ProtoOutcome.AI_GENERATION_OUTCOME_EDITED,
    });
    expect(ledger.recordOutcome).toHaveBeenCalledWith(outcome, unpacked);
  });

  it.each(['generationId', 'resultingMessageId', 'ticketId'])(
    '**refuses an outcome without its %s**, recording nothing',
    async (field) => {
      const { controller, ledger } = fakes();

      await expect(
        controller.recordGenerationOutcome(
          { ...outcome, [field]: '' },
          metadata,
        ),
      ).rejects.toMatchObject({
        error: {
          code: status.INVALID_ARGUMENT,
          message:
            'A generation id, a resulting message id and a ticket id are all required',
        },
      });
      expect(ledger.recordOutcome).not.toHaveBeenCalled();
    },
  );

  it('**a range backfills those days for that organization**, and audits it', async () => {
    const { controller, rollup, sequence, audit } = fakes();
    const request = {
      from: '2026-03-01',
      to: '2026-03-04',
      organizationId: 'org-9',
      reason: 'fix',
    };

    await expect(
      controller.runAiRollup(request as never, metadata),
    ).resolves.toEqual({ tenants: 2, rows: 5 });
    expect(rollup.backfill).toHaveBeenCalledWith(
      new Date('2026-03-01T00:00:00.000Z'),
      new Date('2026-03-04T00:00:00.000Z'),
      'org-9',
    );
    expect(sequence.run).not.toHaveBeenCalled();
    expect(audit.recordJobRun).toHaveBeenCalledWith(unpacked, {
      jobName: expect.any(String),
      reason: 'fix',
      from: '2026-03-01',
      to: '2026-03-04',
      organizationId: 'org-9',
      tenants: 2,
      rows: 5,
    });
  });

  it('**a day the calendar lacks, or a timestamp, is INVALID_ARGUMENT naming the field**', async () => {
    for (const from of ['2026-02-30', '2026-03-01T00:00:00Z']) {
      const { controller, rollup } = fakes();

      await expect(
        controller.runAiRollup({ from, to: '2026-03-04' } as never, metadata),
      ).rejects.toMatchObject({
        error: {
          code: status.INVALID_ARGUMENT,
          message: expect.stringContaining('`from`'),
        },
      });
      expect(rollup.backfill).not.toHaveBeenCalled();
    }
  });

  it('**without a whole range, it runs the daily sequence with the cursor seeded**', async () => {
    for (const request of [{}, { from: '2026-03-01' }, { to: '2026-03-04' }]) {
      const { controller, rollup, sequence } = fakes();

      await expect(
        controller.runAiRollup(request as never, metadata),
      ).resolves.toEqual({ tenants: 3, rows: 6 });
      expect(rollup.backfill).not.toHaveBeenCalled();
      expect(sequence.run).toHaveBeenCalledWith({ seedCursor: true });
    }
  });

  it('**a sequence with failed steps is INTERNAL naming them**, and is not audited', async () => {
    const { controller, sequence, audit } = fakes();
    sequence.run.mockResolvedValue({
      tenants: 1,
      rows: 1,
      failed: ['rollup', 'flags'],
    });

    await expect(
      controller.runAiRollup({} as never, metadata),
    ).rejects.toMatchObject({
      error: {
        code: status.INTERNAL,
        message: 'ledger.daily ran, and these steps failed: rollup, flags',
      },
    });
    expect(audit.recordJobRun).not.toHaveBeenCalled();
  });

  it('maps each job’s health, an absent time or error as absent', async () => {
    const { controller, jobHealth } = fakes();
    jobHealth.list.mockResolvedValue([
      {
        jobName: 'a',
        lastStartedAt: new Date('2026-03-01T00:00:00Z'),
        lastSucceededAt: new Date('2026-03-01T00:00:01Z'),
        lastDurationMs: 1000,
        lastError: 'boom',
        consecutiveFailures: 2,
      },
      {
        jobName: 'b',
        lastStartedAt: null,
        lastSucceededAt: null,
        lastDurationMs: null,
        lastError: null,
        consecutiveFailures: 0,
      },
    ]);

    await expect(controller.getAiJobHealth()).resolves.toEqual({
      items: [
        {
          jobName: 'a',
          lastStartedAt: { seconds: 1772323200, nanos: 0 },
          lastSucceededAt: { seconds: 1772323201, nanos: 0 },
          lastDurationMs: 1000,
          lastError: 'boom',
          consecutiveFailures: 2,
        },
        {
          jobName: 'b',
          lastStartedAt: undefined,
          lastSucceededAt: undefined,
          lastDurationMs: undefined,
          lastError: undefined,
          consecutiveFailures: 0,
        },
      ],
    });
  });
});

describe('PlatformGrpcController', () => {
  it('**answers platform usage to a Super Admin only**', async () => {
    const usage = { getPlatformUsage: jest.fn().mockResolvedValue('usage') };
    const controller = new PlatformGrpcController(usage as never);
    const request = { marker: 1 };

    expect(() =>
      controller.getPlatformUsage(request as never, metadata),
    ).toThrow('This operation is for platform Super Admins only');
    expect(usage.getPlatformUsage).not.toHaveBeenCalled();
    await expect(
      controller.getPlatformUsage(
        request as never,
        packRequestContext({ ...caller, isSuperAdmin: true }),
      ),
    ).resolves.toBe('usage');
    expect(usage.getPlatformUsage).toHaveBeenCalledWith(request);
  });
});
