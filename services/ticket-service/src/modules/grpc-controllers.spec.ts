import { status as GrpcStatus } from '@grpc/grpc-js';
import type { Metadata } from '@grpc/grpc-js';
import type { CallerContext } from '@synapsedesk/contracts';
import { packRequestContext } from '@synapsedesk/grpc-proto';
import { AiGrpcController } from './ai/ai-grpc.controller';
import { AnalyticsGrpcController } from './analytics/analytics-grpc.controller';
import { AssignmentsGrpcController } from './assignments/assignments-grpc.controller';
import { AuditGrpcController } from './audit/audit-grpc.controller';
import { FeedbackGrpcController } from './feedback/feedback-grpc.controller';
import { MessagesGrpcController } from './messages/messages-grpc.controller';
import { TicketsGrpcController } from './tickets/tickets-grpc.controller';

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
  AiGrpcController,
  AnalyticsGrpcController,
  AssignmentsGrpcController,
  AuditGrpcController,
  FeedbackGrpcController,
  MessagesGrpcController,
  TicketsGrpcController,
} as const;

/** The methods that are not "the service's same-named method, request and caller". */
const DIFFERENT: Record<
  string,
  {
    method: string;
    args: (request: {
      id?: string;
      messageId?: string;
      objectPath?: string;
    }) => unknown[];
  }
> = {
  createExport: { method: 'create', args: (r) => [r, unpacked] },
  getExport: { method: 'get', args: (r) => [r.id, unpacked] },
  reassignTicket: { method: 'assignTicket', args: (r) => [r, unpacked] },
  // The binder confirms by path; there is no message or ticket yet.
  confirmAttachmentUpload: {
    method: 'confirmUpload',
    args: (r) => [r.objectPath, unpacked],
  },
  // A platform read with no tenant: the request alone.
  listCitedDocumentFeedback: {
    method: 'listCitedDocumentFeedback',
    args: (r) => [r],
  },
  getAiAttachments: {
    method: 'forMessage',
    args: (r) => [r.messageId, unpacked],
  },
};
/** Their own rows below. */
const OWN_ROWS = new Set(['runRollup', 'getJobHealth']);

const methodsOf = (Controller: { prototype: object }) =>
  Object.getOwnPropertyNames(Controller.prototype).filter(
    (name) => name !== 'constructor' && !OWN_ROWS.has(name),
  );

describe('the gRPC controllers', () => {
  const cases = Object.entries(CONTROLLERS).flatMap(([name, Controller]) =>
    methodsOf(Controller).map((method) => [name, method] as const),
  );

  it('reach every controller method (a control)', () => {
    expect(cases.length).toBeGreaterThan(40);
  });

  it.each(cases)(
    '**%s.%s hands its service the request and the unpacked caller, and answers with its answer**',
    async (name, method) => {
      const { controller, calls } = build(
        CONTROLLERS[name as keyof typeof CONTROLLERS] as never,
      );
      const request = {
        id: 'r-1',
        messageId: 'm-1',
        objectPath: 'p-1',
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

describe('AnalyticsGrpcController: the rollup and job health', () => {
  const outcome = { tenants: 2, ticketRows: 3, agentRows: 4 };
  const fakes = () => {
    const rollup = {
      backfill: jest.fn().mockResolvedValue(outcome),
      run: jest.fn().mockResolvedValue(outcome),
    };
    const audit = { recordJobRun: jest.fn() };
    const jobHealth = { list: jest.fn() };
    const controller = new AnalyticsGrpcController(
      {} as never,
      rollup as never,
      {} as never,
      jobHealth as never,
      audit as never,
    );
    return { controller, rollup, audit, jobHealth };
  };

  it('**a range backfills those days for that organization**, and audits it', async () => {
    const { controller, rollup, audit } = fakes();
    const request = {
      from: '2026-03-01',
      to: '2026-03-04',
      organizationId: 'org-9',
      reason: 'fix',
    };

    await expect(
      controller.runRollup(request as never, metadata),
    ).resolves.toEqual(outcome);
    expect(rollup.backfill).toHaveBeenCalledWith(
      new Date('2026-03-01T00:00:00.000Z'),
      new Date('2026-03-04T00:00:00.000Z'),
      'org-9',
    );
    expect(rollup.run).not.toHaveBeenCalled();
    expect(audit.recordJobRun).toHaveBeenCalledWith(unpacked, {
      jobName: expect.any(String),
      reason: 'fix',
      from: '2026-03-01',
      to: '2026-03-04',
      organizationId: 'org-9',
      tenants: 2,
      rows: 7,
    });
  });

  it('**a day the calendar lacks, or a timestamp, is INVALID_ARGUMENT naming the field**', async () => {
    for (const from of ['2026-02-30', '2026-03-01T00:00:00Z']) {
      const { controller, rollup } = fakes();

      await expect(
        controller.runRollup({ from, to: '2026-03-04' } as never, metadata),
      ).rejects.toMatchObject({
        error: {
          code: GrpcStatus.INVALID_ARGUMENT,
          message: expect.stringContaining('`from`'),
        },
      });
      expect(rollup.backfill).not.toHaveBeenCalled();
    }
  });

  it('**without a whole range, it runs the trailing window instead**', async () => {
    for (const request of [{}, { from: '2026-03-01' }, { to: '2026-03-04' }]) {
      const { controller, rollup } = fakes();

      await controller.runRollup(request as never, metadata);

      expect(rollup.backfill).not.toHaveBeenCalled();
      expect(rollup.run).toHaveBeenCalledWith(
        expect.any(Date),
        expect.any(Number),
      );
    }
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

    await expect(controller.getJobHealth()).resolves.toEqual({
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
