import { randomUUID } from 'node:crypto';
import { systemContext } from '@synapsedesk/contracts';
import { TENANT_RULES } from '../../src/modules/prisma/prisma.service';
import { E2eFixture, bootstrapE2eTest } from '../utils';

/**
 * **Every tenant rule, held on its own.** Each service path loads the ticket
 * through the scoped client first and refuses there, so a rule behind it (a
 * message's, an attachment's) is reached by no path the tenant probe calls; a
 * path added later that skips the ticket would rest on that rule alone. Here
 * each tenant-owned model is read directly, as A and as B, over one row of each.
 */
describe('Every tenant rule of the scoped client (e2e)', () => {
  let fx: E2eFixture;
  const A = randomUUID();
  const B = randomUUID();

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  });

  afterAll(async () => fx.close());

  beforeEach(async () => fx.reset());

  /** One of each tenant-owned row for `organizationId`, unscoped. */
  const seed = async (organizationId: string) => {
    const db = fx.prisma;
    const user = randomUUID();
    const day = new Date('2026-12-01T00:00:00Z');
    const ticket = await db.ticket.create({
      data: { organizationId, authorId: user, title: 'T', description: 'D' },
    });
    const message = await db.ticketMessage.create({
      data: { ticketId: ticket.id, content: 'Hi', senderId: user },
    });
    const file = {
      fileName: 'a.png',
      fileUrl: `organizations/${organizationId}/a.png`,
      fileSizeBytes: BigInt(1),
      mimeType: 'image/png',
    };
    await db.messageAttachment.create({
      data: { ...file, messageId: message.id },
    });
    await db.messageAttachment.create({
      data: { ...file, ticketId: ticket.id },
    });
    await db.inboundEmail.create({
      data: { organizationId, messageId: `<${randomUUID()}@x>` },
    });
    await db.confirmedAttachment.create({
      data: {
        organizationId,
        actorId: user,
        uploadPath: `organizations/${organizationId}/pending/${randomUUID()}.png`,
        objectPath: `organizations/${organizationId}/${randomUUID()}.png`,
        fileSizeBytes: BigInt(1),
        mimeType: 'image/png',
      },
    });
    await db.ticketCreateClaim.create({
      data: {
        organizationId,
        authorId: user,
        clientRequestId: randomUUID(),
        ticketId: ticket.id,
      },
    });
    await db.ticketStatusChange.create({
      data: {
        ticketId: ticket.id,
        organizationId,
        toStatus: 'NEW',
        changedById: user,
      },
    });
    await db.ticketReadState.create({
      data: {
        ticketId: ticket.id,
        userId: user,
        organizationId,
        lastReadAt: day,
      },
    });
    await db.aiResponseFeedback.create({
      data: {
        ticketMessageId: message.id,
        userId: user,
        organizationId,
        rating: 1,
      },
    });
    await db.auditLog.create({
      data: { organizationId, action: 'TICKET_CREATED' },
    });
    await db.ticketDailyStat.create({ data: { organizationId, day } });
    await db.agentDailyStat.create({
      data: { organizationId, day, agentId: user },
    });
    await db.export.create({
      data: {
        organizationId,
        requestedById: user,
        kind: 'TICKETS',
        fromDay: day,
        toDay: day,
      },
    });
    await db.ticketAssignment.create({
      data: {
        ticketId: ticket.id,
        assignedToId: user,
        assignedById: user,
        departmentId: randomUUID(),
      },
    });
    await db.aiSummary.create({
      data: {
        ticketId: ticket.id,
        summaryText: 'S',
        suggestedAction: 'A',
        confidenceScore: 0.5,
        modelName: 'm',
      },
    });
  };

  /** The delegate name of each model with a tenant rule, and its row count per tenant. */
  const MODELS = {
    Ticket: 'ticket',
    InboundEmail: 'inboundEmail',
    TicketCreateClaim: 'ticketCreateClaim',
    ConfirmedAttachment: 'confirmedAttachment',
    TicketStatusChange: 'ticketStatusChange',
    TicketReadState: 'ticketReadState',
    AiResponseFeedback: 'aiResponseFeedback',
    AuditLog: 'auditLog',
    TicketDailyStat: 'ticketDailyStat',
    AgentDailyStat: 'agentDailyStat',
    Export: 'export',
    TicketAssignment: 'ticketAssignment',
    TicketMessage: 'ticketMessage',
    MessageAttachment: 'messageAttachment',
    AiSummary: 'aiSummary',
  } as const;
  const PER_TENANT: Partial<Record<keyof typeof MODELS, number>> = {
    // One on a message, one on the ticket's opening: the rule's two paths.
    MessageAttachment: 2,
  };

  type Counter = { count: () => Promise<number> };
  const count = (organizationId: string, model: keyof typeof MODELS) =>
    (
      fx.prisma.scoped(systemContext(organizationId)) as unknown as Record<
        string,
        Counter
      >
    )[MODELS[model]].count();

  it('every model with a tenant rule has a row here', () => {
    const ruled = Object.entries(TENANT_RULES)
      .filter(([, rule]) => rule.kind !== 'none')
      .map(([model]) => model)
      .sort();

    expect(ruled).toEqual(Object.keys(MODELS).sort());
  });

  it.each(Object.keys(MODELS) as (keyof typeof MODELS)[])(
    '**%s**: each tenant reads its own rows and none of the other’s',
    async (model) => {
      await seed(A);
      await seed(B);
      const own = PER_TENANT[model] ?? 1;

      await expect(count(A, model)).resolves.toBe(own);
      await expect(count(B, model)).resolves.toBe(own);
    },
  );

  it('**an attachment is A’s through either path**, the message’s or the opening’s', async () => {
    await seed(A);
    await seed(B);
    const db = fx.prisma.scoped(systemContext(B));

    await expect(
      db.messageAttachment.findMany({ where: { messageId: { not: null } } }),
    ).resolves.toHaveLength(1);
    await expect(
      db.messageAttachment.findMany({ where: { messageId: null } }),
    ).resolves.toHaveLength(1);
  });
});
