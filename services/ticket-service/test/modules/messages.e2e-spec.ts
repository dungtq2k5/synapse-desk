import { backgroundWorkDone } from '@synapsedesk/nest-common';
import { Logger } from '@nestjs/common';
import { expectRpc } from '@synapsedesk/testing/rpc';
import { status } from '@grpc/grpc-js';
import { faker } from '@faker-js/faker';
import {
  ANSWER_LOST_MS,
  ANSWER_LOST_WINDOW_MS,
  MAX_ATTACHMENTS_PER_MESSAGE,
  REDACTED_MESSAGE_PLACEHOLDER,
  SupersededReason,
  TICKET_PATTERNS,
  ticketMessageGroupKey,
  TicketStatus,
  AnswerStatus,
  AiGenerationOutcome as Outcome,
} from '@synapsedesk/contracts';
import {
  E2eFixture,
  bootstrapE2eTest,
  memberContext,
  pageRequest,
  createTestMessage,
} from '../utils';
import {
  buildTenant,
  createAiMessage,
  createAttachment,
  createMessage,
  createAssignedTicket,
  createTicket,
  TenantFixture,
} from '../factories';
import {
  MessagesService,
  HAND_OVER,
  HAND_OVER_REASON,
} from '../../src/modules/messages/messages.service';
import { AuthReferenceService } from '../../src/modules/auth-client/auth-reference.service';
import { TicketsService } from '../../src/modules/tickets/tickets.service';
import { TicketEventPublisher } from '../../src/modules/events/ticket-event.publisher';
import { RagClientService } from '../../src/modules/ai-client/rag-client.service';
import { StorageReferenceService } from '../../src/modules/storage-client/storage-reference.service';
import { LedgerClientService } from '../../src/modules/ai-client/ledger-client.service';
import { OutageRetries } from '../../src/modules/scheduler/outage-retries';
import { of, throwError } from 'rxjs';
import {
  AiGenerationOutcome,
  fromProtoTimestamp,
} from '@synapsedesk/grpc-proto';
import { signedUploadHeaders } from '@synapsedesk/testing/upload';

describe('Ticket messages & attachments (e2e)', () => {
  let fx: E2eFixture;
  let messages: MessagesService;
  let events: TicketEventPublisher;
  let rag: RagClientService;

  let publish: jest.SpyInstance;
  let publishConfirmed: jest.SpyInstance;
  let oldestDepartmentId: jest.SpyInstance;
  let isAvailable: jest.SpyInstance;
  let generateReplyDraft: jest.SpyInstance;

  let tenant: TenantFixture;

  /** The organization's oldest, where an escalation with none goes. */
  const DEPARTMENT = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';

  /** The ticket's author: an end user, no permissions at all. */
  const author = (t = tenant) =>
    memberContext({ id: t.userId, organizationId: t.organizationId });

  /** An agent: queue access, so internal notes are visible. */
  const agent = (t = tenant) =>
    memberContext({ id: t.agentId, organizationId: t.organizationId }, [
      'ticket.read.all',
    ]);

  /** An agent who may also redact. */
  const moderator = (t = tenant) =>
    memberContext({ id: t.agentId, organizationId: t.organizationId }, [
      'ticket.read.all',
      'ticket.message.moderate',
    ]);

  const listRequest = (ticketId: string) => ({
    ticketId,
    page: pageRequest(),
  });

  const statusOf = async (id: string) =>
    (await fx.prisma.ticket.findUniqueOrThrow({ where: { id } })).status;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    messages = fx.moduleRef.get(MessagesService);
    events = fx.moduleRef.get(TicketEventPublisher);
    rag = fx.moduleRef.get(RagClientService);

    publish = jest.spyOn(events, 'publish').mockImplementation(() => {});
    publishConfirmed = jest.spyOn(events, 'publishConfirmed');
    oldestDepartmentId = jest.spyOn(
      fx.moduleRef.get(AuthReferenceService),
      'oldestDepartmentId',
    );

    // Spied once and RE-STATED every test below. `clearAllMocks` resets call
    // records but keeps implementations, so a suite that mocked availability to
    // true would leak it into every later test — including the one asserting
    // the opposite.
    isAvailable = jest.spyOn(rag, 'isAvailable', 'get');
    generateReplyDraft = jest.spyOn(rag, 'generateReplyDraft');
  });

  beforeEach(async () => {
    await fx.reset();
    jest.clearAllMocks();

    // The real default in .env.test: RAG_SERVICE_URL is unset, so rag-service
    // is unavailable unless a test says otherwise.
    isAvailable.mockReturnValue(false);
    publishConfirmed.mockResolvedValue(undefined);
    oldestDepartmentId.mockResolvedValue(DEPARTMENT);
    generateReplyDraft.mockRejectedValue(
      new Error('rag-service is not configured'),
    );

    tenant = buildTenant();
  });

  afterAll(() => fx.close());

  // -------------------------------------------------------- internal notes

  describe('internal note visibility', () => {
    it('1. strips notes from a NON-AGENT thread fetch', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id, { content: 'Public reply' });
      await createMessage(fx.prisma, ticket.id, {
        content: 'Watch this one, possible refund abuse',
        isInternalNote: true,
      });

      const { items } = await messages.listMessages(
        listRequest(ticket.id),
        author(),
      );

      expect(items).toHaveLength(1);
      expect(items[0].content).toBe('Public reply');
    });

    it('2. shows notes to an AGENT', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id);
      await createMessage(fx.prisma, ticket.id, { isInternalNote: true });

      const { items } = await messages.listMessages(
        listRequest(ticket.id),
        agent(),
      );

      expect(items).toHaveLength(2);
    });

    it("**a deleted ticket's thread reads only for whoever can restore it**", async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id);
      await fx.prisma.ticket.update({
        where: { id: ticket.id },
        data: { deletedAt: new Date(), deletedById: tenant.agentId },
      });
      const restorer = memberContext(
        { id: tenant.agentId, organizationId: tenant.organizationId },
        ['ticket.read.all', 'ticket.delete'],
      );

      await expectRpc(
        messages.listMessages(listRequest(ticket.id), agent()),
        status.NOT_FOUND,
      );
      const { items } = await messages.listMessages(
        listRequest(ticket.id),
        restorer,
      );
      expect(items).toHaveLength(1);
    });

    it('3. excludes notes from the non-agent COUNT, not just the rows', async () => {
      // The test that matters: a filter applied at serialization
      // leaves the count intact, and `totalItems` would then tell an end user
      // exactly how many notes exist about their ticket — the notes' existence
      // leaked through the pagination meta while their content stayed hidden.
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id);
      for (let i = 0; i < 4; i++) {
        await createMessage(fx.prisma, ticket.id, { isInternalNote: true });
      }

      const { meta } = await messages.listMessages(
        listRequest(ticket.id),
        author(),
      );

      expect(meta!.totalItems).toBe(1);
    });

    it('4. hides a note from a non-agent fetching it DIRECTLY by id', async () => {
      // The list filter undone by a different route would be no filter at all.
      const ticket = await createTicket(fx.prisma, tenant);
      const note = await createMessage(fx.prisma, ticket.id, {
        isInternalNote: true,
        senderId: tenant.agentId,
      });

      await expectRpc(
        messages.updateMessage(
          { ticketId: ticket.id, messageId: note.id, content: 'edited' },
          author(),
        ),
        status.NOT_FOUND,
      );
    });

    it('5. REFUSES a non-agent posting an internal note', async () => {
      // Otherwise the author would create a message invisible to themselves.
      const ticket = await createTicket(fx.prisma, tenant);

      await expectRpc(
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'sneaky',
            isInternalNote: true,
            invokeAi: false,
          },
          author(),
        ),
        status.PERMISSION_DENIED,
      );
    });
  });

  // --------------------------------------------------------------- create

  describe('searchTerm', () => {
    it('1. **filters on `content`, case-insensitively, and the COUNT agrees**', async () => {
      // `?searchTerm=` was on `ListMessagesQueryDto` and honored by nobody:
      // an agent narrowing a long thread got the whole thread back and read it
      // as "nothing else matched" (known-gaps #6).
      //
      // `totalItems` is asserted because `listMessages` builds ONE `where` and
      // hands it to both `findMany` and `count` — a filter applied to the rows
      // alone would leave the meta describing a different query.
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id, {
        content: 'Please issue a REFUND for order 12',
      });
      await createMessage(fx.prisma, ticket.id, {
        content: 'Shipping address updated',
      });

      const { items, meta } = await messages.listMessages(
        {
          ticketId: ticket.id,
          // Lower case against upper-case content: the filter is
          // `mode: 'insensitive'`, and a caller does not know how the text was
          // typed.
          page: pageRequest({ searchTerm: 'refund' }),
        },
        agent(),
      );

      expect(items).toHaveLength(1);
      expect(items[0].content).toContain('REFUND');
      expect(meta!.totalItems).toBe(1);
    });

    it('2. **composes with the internal-note scope rather than replacing it**', async () => {
      // The failure worth pre-empting: a `where` rebuilt around the search term
      // would drop `internalNoteScope`, and a non-agent searching a thread
      // would be handed the agent-only notes that matched. Search is a filter
      // ON TOP of the visibility boundary, never instead of it.
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id, {
        content: 'Refund requested by the customer',
      });
      await createMessage(fx.prisma, ticket.id, {
        content: 'Refund abuse suspected on this account',
        isInternalNote: true,
      });

      const asAuthor = await messages.listMessages(
        { ticketId: ticket.id, page: pageRequest({ searchTerm: 'refund' }) },
        author(),
      );
      const asAgent = await messages.listMessages(
        { ticketId: ticket.id, page: pageRequest({ searchTerm: 'refund' }) },
        agent(),
      );

      expect(asAuthor.items).toHaveLength(1);
      expect(asAuthor.items[0].content).not.toContain('abuse');
      expect(asAuthor.meta!.totalItems).toBe(1);

      // Both matched the term; only one caller may see both.
      expect(asAgent.items).toHaveLength(2);
    });

    it('3. a BLANK term is not a filter', async () => {
      // `toSearchFilter` returns `undefined` for blank input, so an unfiltered
      // list stays index-friendly instead of becoming a full-table `contains`
      // on the empty string.
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id);
      await createMessage(fx.prisma, ticket.id);

      const { items } = await messages.listMessages(
        { ticketId: ticket.id, page: pageRequest({ searchTerm: '   ' }) },
        agent(),
      );

      expect(items).toHaveLength(2);
    });
  });

  describe('createMessage', () => {
    it('1. posts and publishes ticket.message_created', async () => {
      const ticket = await createTicket(fx.prisma, tenant);

      const message = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: '  My printer is still on fire  ',
          isInternalNote: false,
          invokeAi: false,
        },
        author(),
      );

      expect(message.content).toBe('My printer is still on fire');
      expect(message.senderId).toBe(tenant.userId);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          pattern: TICKET_PATTERNS.messageCreated,
          ticketId: ticket.id,
          messageId: message.id,
          isAiGenerated: false,
        }),
      );
    });

    it('2. carries the EXACT group key Domain E will group on', async () => {
      // Byte-exact, not "similar enough". Domain E groups on string equality,
      // and `ticket:{id}:messages` would silently open a second notification
      // group nobody notices until a user reports duplicates.
      const ticket = await createTicket(fx.prisma, tenant);

      await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'hello',
          isInternalNote: false,
          invokeAi: false,
        },
        author(),
      );

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          groupKey: ticketMessageGroupKey(ticket.id),
        }),
      );
    });

    it('3. REFUSES empty and whitespace-only content', async () => {
      const ticket = await createTicket(fx.prisma, tenant);

      await expectRpc(
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: '   ',
            isInternalNote: false,
            invokeAi: false,
          },
          author(),
        ),
        status.INVALID_ARGUMENT,
      );
    });

    it('4. answers NOT_FOUND for another tenant’s ticket', async () => {
      const ticket = await createTicket(fx.prisma, tenant);

      await expectRpc(
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'hi',
            isInternalNote: false,
            invokeAi: false,
          },
          author(buildTenant()),
        ),
        status.NOT_FOUND,
      );
    });

    it('5. answers NOT_FOUND to a BYSTANDER in the same tenant', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const bystander = memberContext({
        id: faker.string.uuid(),
        organizationId: tenant.organizationId,
      });

      await expectRpc(
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'hi',
            isInternalNote: false,
            invokeAi: false,
          },
          bystander,
        ),
        status.NOT_FOUND,
      );
    });

    it('6. **REFUSES an overseer who neither raised nor holds the ticket**', async () => {
      // `ticket.read.all` shows them the thread; it doesn't let them answer in
      // it as the organization. Replies and notes alike.
      const ticket = await createTicket(fx.prisma, tenant);

      for (const isInternalNote of [false, true]) {
        await expectRpc(
          createTestMessage(
            messages,
            {
              ticketId: ticket.id,
              content: 'hi',
              isInternalNote,
              invokeAi: false,
            },
            agent(),
          ),
          status.PERMISSION_DENIED,
        );
      }
      expect(await fx.prisma.ticketMessage.count()).toBe(0);
    });

    it('7. lets the ASSIGNEE post a reply and a note', async () => {
      const { ticket } = await createAssignedTicket(fx.prisma, tenant);

      for (const isInternalNote of [false, true]) {
        const message = await createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'on it',
            isInternalNote,
            invokeAi: false,
          },
          agent(),
        );
        expect(message.senderId).toBe(tenant.agentId);
      }
    });

    it('8. REFUSES a CLOSED ticket, even to its author', async () => {
      const ticket = await createTicket(fx.prisma, tenant, {
        status: TicketStatus.CLOSED,
      });

      await expectRpc(
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'hello?',
            isInternalNote: false,
            invokeAi: false,
          },
          author(),
        ),
        status.FAILED_PRECONDITION,
      );
    });
  });

  // ---------------------------------------------------------------- invokeAi

  /**
   * Idempotency for the WebSocket transport.
   *
   * **The shape of the transport creates the requirement.** A user clicks Send
   * once; a socket reconnects, and a client holding an unacked message re-emits
   * it. That is correct client behavior and it double-posts. HTTP clients do
   * not do this, which is exactly why it is easy to miss.
   */
  describe('ClientMessageId idempotency', () => {
    it('20. **a repeated clientMessageId yields ONE row and the ORIGINAL id**', async () => {
      // Returning the original rather than an error is deliberate: the client's
      // intent was satisfied, and an error would make it retry again.
      const ticket = await createTicket(fx.prisma, tenant);
      const clientMessageId = faker.string.uuid();

      const first = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Sent once, emitted twice',
          isInternalNote: false,
          invokeAi: false,
          clientMessageId,
        },
        author(),
      );
      const second = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Sent once, emitted twice',
          isInternalNote: false,
          invokeAi: false,
          clientMessageId,
        },
        author(),
      );

      expect(second.id).toBe(first.id);
      await expect(
        fx.prisma.ticketMessage.count({ where: { ticketId: ticket.id } }),
      ).resolves.toBe(1);
    });

    it('21. the duplicate publishes NO second message_created event', async () => {
      // Otherwise Domain E notifies twice and every socket in the room sees the
      // message appear again — the dedup would be invisible where it matters.
      const ticket = await createTicket(fx.prisma, tenant);
      const clientMessageId = faker.string.uuid();
      const send = () =>
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'Once',
            isInternalNote: false,
            invokeAi: false,
            clientMessageId,
          },
          author(),
        );

      await send();
      publish.mockClear();
      await send();

      expect(publish).not.toHaveBeenCalled();
    });

    it('22. CONCURRENT re-emits still produce one row — the index, not the read', async () => {
      // The check and the insert are two statements, so two concurrent
      // re-emits both read "not seen" and both write. Only
      // `ticket_messages_client_key` makes one of them lose, and the catch
      // turns that loss into the same answer.
      const ticket = await createTicket(fx.prisma, tenant);
      const clientMessageId = faker.string.uuid();
      const send = () =>
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'Racing',
            isInternalNote: false,
            invokeAi: false,
            clientMessageId,
          },
          author(),
        );

      const [a, b] = await Promise.all([send(), send()]);

      expect(a.id).toBe(b.id);
      await expect(
        fx.prisma.ticketMessage.count({ where: { ticketId: ticket.id } }),
      ).resolves.toBe(1);
    });

    it('23. the SAME id in a DIFFERENT ticket is two messages, not a collision', async () => {
      // Uniqueness is per ticket, matching the index. Two threads are two
      // intents, and collapsing them would silently drop a real message.
      const first = await createTicket(fx.prisma, tenant);
      const second = await createTicket(fx.prisma, tenant);
      const clientMessageId = faker.string.uuid();

      const body = {
        content: 'Same id',
        isInternalNote: false,
        invokeAi: false,
      };
      const a = await createTestMessage(
        messages,
        { ...body, ticketId: first.id, clientMessageId },
        author(),
      );
      const b = await createTestMessage(
        messages,
        { ...body, ticketId: second.id, clientMessageId },
        author(),
      );

      expect(a.id).not.toBe(b.id);
    });

    it('**23b. a question posted again with its id is one message and one answer**', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockResolvedValue({
        content: 'An answer',
        modelName: 'test-model-v1',
        promptTokens: 10,
        completionTokens: 20,
        generationId: 'gen-auto-reply',
        citations: [],
      });
      const ticket = await createTicket(fx.prisma, tenant);
      const clientMessageId = faker.string.uuid();
      const post = async () => {
        const message = await createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'Please help',
            isInternalNote: false,
            invokeAi: true,
            clientMessageId,
          },
          author(),
        );
        await backgroundWorkDone();
        return message.id;
      };

      expect(await post()).toBe(await post());
      await expect(
        fx.prisma.ticketMessage.count({ where: { ticketId: ticket.id } }),
      ).resolves.toBe(2);
    });

    it('**23c. a stored question can be answered again**, and only a message its caller sent', async () => {
      isAvailable.mockReturnValue(true);
      const ticket = await createTicket(fx.prisma, tenant);
      const request = {
        ticketId: ticket.id,
        content: 'Please help',
        isInternalNote: false,
        invokeAi: false,
        // The gateway's stream, cut off before its answer was stored.
        answerStreams: true,
        clientMessageId: faker.string.uuid(),
        attachments: [],
      };
      const first = await messages.createMessage(request, author());
      const again = await messages.createMessage(request, author());
      await backgroundWorkDone();
      expect([first.alreadyStored, again.alreadyStored]).toEqual([false, true]);
      const messageId = again.message!.id;

      generateReplyDraft.mockResolvedValue({
        content: 'An answer',
        modelName: 'test-model-v1',
        promptTokens: 10,
        completionTokens: 20,
        generationId: 'gen-auto-reply',
        citations: [],
      });
      await messages.answerMessage(
        { ticketId: ticket.id, messageId },
        author(),
      );
      await backgroundWorkDone();
      const thread = await fx.prisma.ticketMessage.findMany({
        where: { ticketId: ticket.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(thread.map(({ content }) => content)).toEqual([
        'Please help',
        'An answer',
      ]);

      // The assistant's own message is nobody's question.
      await expectRpc(
        messages.answerMessage(
          { ticketId: ticket.id, messageId: thread[1].id },
          author(),
        ),
        status.NOT_FOUND,
      );
    });

    it('**its sender reads its clientMessageId back, and nobody else does**', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const clientMessageId = faker.string.uuid();
      const { message } = await messages.createMessage(
        {
          ticketId: ticket.id,
          content: 'Sent once',
          isInternalNote: false,
          invokeAi: false,
          attachments: [],
          clientMessageId,
        },
        author(),
      );
      const readBy = async (context: ReturnType<typeof author>) =>
        (
          await messages.listMessages(listRequest(ticket.id), context)
        ).items.map((item) => [item.id, item.clientMessageId]);

      expect(message!.clientMessageId).toBe(clientMessageId);
      await expect(readBy(author())).resolves.toEqual([
        [message!.id, clientMessageId],
      ]);
      await expect(readBy(agent())).resolves.toEqual([
        [message!.id, undefined],
      ]);
    });

    it('24. an HTTP-style call with NO clientMessageId is never deduped', async () => {
      // The column is NULL for every HTTP message, and the partial index
      // excludes NULLs — otherwise two ordinary replies would collide.
      const ticket = await createTicket(fx.prisma, tenant);
      const body = {
        ticketId: ticket.id,
        content: 'Ordinary reply',
        isInternalNote: false,
        invokeAi: false,
      };

      await createTestMessage(messages, body, author());
      await createTestMessage(messages, body, author());

      await expect(
        fx.prisma.ticketMessage.count({ where: { ticketId: ticket.id } }),
      ).resolves.toBe(2);
    });
  });

  describe('invokeAi', () => {
    it('1. KEEPS the user message when the AI call fails', async () => {
      // The second test, and the reason the two writes are separate. A
      // rollback here would throw away what a human typed because a machine
      // could not answer them.
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockRejectedValue(new Error('rag-service is down'));

      const ticket = await createTicket(fx.prisma, tenant);

      const message = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Please help',
          isInternalNote: false,
          invokeAi: true,
        },
        author(),
      );
      await backgroundWorkDone();

      const rows = await fx.prisma.ticketMessage.findMany({
        where: { ticketId: ticket.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(rows.map(({ id }) => id)).toContain(message.id);
      expect(rows.map(({ content }) => content)).toEqual([
        'Please help',
        HAND_OVER,
      ]);
      await expect(statusOf(ticket.id)).resolves.toBe('ESCALATED');
    });

    it('**says nothing when a person already has the ticket**', async () => {
      const ticket = await createTicket(fx.prisma, tenant, {
        status: 'ESCALATED',
      });
      await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Any news?',
          isInternalNote: false,
          invokeAi: true,
        },
        author(),
      );
      await backgroundWorkDone();

      expect(
        await fx.prisma.ticketMessage.count({ where: { ticketId: ticket.id } }),
      ).toBe(1);
    });

    it('2. does not FAIL the request when the AI call fails', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockRejectedValue(new Error('rag-service is down'));

      const ticket = await createTicket(fx.prisma, tenant);

      await expect(
        createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content: 'Please help',
            isInternalNote: false,
            invokeAi: true,
          },
          author(),
        ),
      ).resolves.toBeDefined();
    });

    it('3. appends a SECOND message with no sender when the AI answers', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockResolvedValue({
        content: 'Have you tried turning it off and on again?',
        modelName: 'test-model-v1',
        promptTokens: 120,
        completionTokens: 80,
        // The whole `AiReplyDraft`: the reply now persists its citations,
        // so a mock without them fails the append rather than the assertion.
        generationId: 'gen-auto-reply',
        citations: [],
      });

      const ticket = await createTicket(fx.prisma, tenant);
      await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Please help',
          isInternalNote: false,
          invokeAi: true,
        },
        author(),
      );
      await backgroundWorkDone();

      const rows = await fx.prisma.ticketMessage.findMany({
        where: { ticketId: ticket.id },
        orderBy: { createdAt: 'asc' },
      });

      expect(rows).toHaveLength(2);
      // Absent on purpose: attributing generated words to a real person would
      // put them in that person's mouth in a permanent record.
      expect(rows[1].senderId).toBeNull();
      expect(rows[1].isAiGenerated).toBe(true);
      expect(rows[1].modelName).toBe('test-model-v1');
      expect(rows[1].promptTokens).toBe(120);
    });

    it('4. publishes TWO message_created events when the AI answers', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockResolvedValue({
        content: 'A generated reply',
        modelName: 'test-model-v1',
        promptTokens: 10,
        completionTokens: 20,
        // The whole `AiReplyDraft`: the reply now persists its citations,
        // so a mock without them fails the append rather than the assertion.
        generationId: 'gen-auto-reply',
        citations: [],
      });

      const ticket = await createTicket(fx.prisma, tenant);
      await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Please help',
          isInternalNote: false,
          invokeAi: true,
        },
        author(),
      );
      await backgroundWorkDone();

      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ isAiGenerated: true, senderId: null }),
      );
    });

    it('**4b. posting returns before the answer exists**, and the answer follows', async () => {
      isAvailable.mockReturnValue(true);
      let answer!: (draft: object) => void;
      generateReplyDraft.mockReturnValue(
        new Promise((resolve) => (answer = resolve)),
      );
      const ticket = await createTicket(fx.prisma, tenant);

      const posted = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Please help',
          isInternalNote: false,
          invokeAi: true,
        },
        author(),
      );
      const thread = () =>
        fx.prisma.ticketMessage.findMany({
          where: { ticketId: ticket.id },
          orderBy: { createdAt: 'asc' },
        });
      expect((await thread()).map(({ id }) => id)).toEqual([posted.id]);

      answer({
        content: 'A slow answer',
        modelName: 'test-model-v1',
        promptTokens: 10,
        completionTokens: 20,
        generationId: 'gen-auto-reply',
        citations: [],
      });
      await backgroundWorkDone();

      expect((await thread()).map(({ content }) => content)).toEqual([
        'Please help',
        'A slow answer',
      ]);
    });

    it('5. SKIPS the AI call entirely when rag-service is unconfigured', async () => {
      // The default in this repo today. Skipping rather than calling-and-
      // catching keeps a guaranteed failure out of the error log, where it
      // would be noise that trains people to ignore it.
      const ticket = await createTicket(fx.prisma, tenant);

      await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Please help',
          isInternalNote: false,
          invokeAi: true,
        },
        author(),
      );
      await backgroundWorkDone();

      expect(generateReplyDraft).not.toHaveBeenCalled();
      // Nothing else would ever answer it, so a person does.
      await expect(statusOf(ticket.id)).resolves.toBe('ESCALATED');
    });
  });

  describe('a lost answer', () => {
    const ago = (ms: number) => new Date(Date.now() - ms);
    const LOST = ago(ANSWER_LOST_MS + 60_000);

    /** A question asked `at`, on its own ticket. */
    const asked = async (
      at: Date | null = LOST,
      ticketOver: Record<string, unknown> = {},
    ) => {
      const ticket = await createTicket(fx.prisma, tenant, ticketOver);
      const message = await fx.prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: tenant.userId,
          content: 'Can I carry over leave?',
          createdAt: at ?? LOST,
          answerAskedAt: at,
        },
      });
      return { ticket, message };
    };
    const reply = (ticketId: string, over: Record<string, unknown> = {}) =>
      fx.prisma.ticketMessage.create({
        data: {
          ticketId,
          senderId: faker.string.uuid(),
          content: 'Reply',
          ...over,
        },
      });
    const notices = (ticketId: string) =>
      fx.prisma.ticketMessage.count({
        where: { ticketId, content: HAND_OVER },
      });

    /** Every event the broker confirmed or was asked to, in order. */
    const announced = () =>
      publishConfirmed.mock.calls.flatMap(([events]) => events as object[]);
    const waiting = () =>
      fx.prisma.ticketStatusChange.count({
        where: { unannouncedSince: { not: null } },
      });
    /** As if the first announcement failed a while ago. */
    const aMinuteLater = () =>
      fx.prisma.ticketStatusChange.updateMany({
        where: { unannouncedSince: { not: null } },
        data: { unannouncedSince: ago(61_000) },
      });

    it('**is handed to a person, once**: said in the thread, escalated, announced', async () => {
      const { ticket, message } = await asked();

      await expect(messages.handOverLost()).resolves.toBe(1);
      await expect(messages.handOverLost()).resolves.toBe(0);

      await expect(notices(ticket.id)).resolves.toBe(1);
      // Its asker's history names the message that told them.
      const notice = await fx.prisma.ticketMessage.findFirstOrThrow({
        where: { ticketId: ticket.id, content: HAND_OVER },
      });
      const { items } = await fx.moduleRef
        .get(TicketsService)
        .listTicketStatusChanges({ id: ticket.id }, author());
      expect(items.map(({ noticeId }) => noticeId)).toEqual([notice.id]);
      expect(
        await fx.prisma.ticketStatusChange.findMany({
          where: { ticketId: ticket.id },
          select: { toStatus: true, reason: true, changedById: true },
        }),
      ).toEqual([
        {
          toStatus: 'ESCALATED',
          reason: HAND_OVER_REASON,
          changedById: tenant.userId,
        },
      ]);
      expect(announced()).toEqual([
        expect.objectContaining({
          pattern: TICKET_PATTERNS.messageCreated,
          isAiGenerated: true,
          requesterId: tenant.userId,
          ticketNumber: Number(ticket.ticketNumber),
        }),
        expect.objectContaining({
          pattern: TICKET_PATTERNS.statusChanged,
          fromStatus: 'NEW',
          toStatus: 'ESCALATED',
          changedById: tenant.userId,
        }),
        expect.objectContaining({
          pattern: TICKET_PATTERNS.escalated,
          departmentId: DEPARTMENT,
        }),
      ]);
      expect(
        await fx.prisma.ticketMessage.findUniqueOrThrow({
          where: { id: message.id },
        }),
      ).toMatchObject({ answerAskedAt: null });
    });

    it('**the opening’s is too**, and it is not answered again afterwards', async () => {
      const ticket = await createTicket(fx.prisma, tenant, {
        openingAnswerRequestedAt: LOST,
      });

      await expect(messages.handOverLost()).resolves.toBe(1);
      await expect(messages.handOverLost()).resolves.toBe(0);

      await expect(notices(ticket.id)).resolves.toBe(1);
      await expect(statusOf(ticket.id)).resolves.toBe('ESCALATED');
      await expectRpc(
        messages.answerOpening({ ticketId: ticket.id }, author()),
        status.FAILED_PRECONDITION,
      );
    });

    it.each([
      ['still in time', ago(ANSWER_LOST_MS - 30_000), {}],
      ['a day old', ago(ANSWER_LOST_WINDOW_MS + 60_000), {}],
      ['never asked', null, {}],
      ['with a person already', LOST, { status: 'ESCALATED' }],
      ['on a closed ticket', LOST, { status: 'CLOSED' }],
      ['on a deleted ticket', LOST, { deletedAt: new Date() }],
    ])('leaves a question %s', async (_what, at, over) => {
      const { ticket } = await asked(at, over);
      await createTicket(fx.prisma, tenant, {
        openingAnswerRequestedAt: at,
        ...over,
      });

      await expect(messages.handOverLost()).resolves.toBe(0);
      await expect(notices(ticket.id)).resolves.toBe(0);
    });

    it.each([
      ['the assistant answered', { senderId: null, isAiGenerated: true }, 0],
      ['an agent replied', {}, 0],
      ['an agent only left a note', { isInternalNote: true }, 1],
    ])('when %s', async (_what, over, handedOver) => {
      const { ticket } = await asked();
      await reply(ticket.id, over);

      await expect(messages.handOverLost()).resolves.toBe(handedOver);
    });

    it('when only the asker wrote again: still lost', async () => {
      const { ticket } = await asked();
      await reply(ticket.id, { senderId: tenant.userId });

      await expect(messages.handOverLost()).resolves.toBe(1);
    });

    it('an answer from before the question doesn’t count', async () => {
      const { ticket } = await asked();
      await reply(ticket.id, {
        senderId: null,
        isAiGenerated: true,
        createdAt: ago(ANSWER_LOST_MS * 3),
      });

      await expect(messages.handOverLost()).resolves.toBe(1);
    });

    it.each(['message', 'opening'])(
      '**a reply that lands after a lost %s is found is not talked over**',
      async (kind) => {
        const ticket =
          kind === 'message'
            ? (await asked()).ticket
            : await createTicket(fx.prisma, tenant, {
                openingAnswerRequestedAt: LOST,
              });
        const db = fx.prisma.unscoped('cross-tenant job');
        const unscoped = jest.spyOn(fx.prisma, 'unscoped');
        unscoped.mockReturnValueOnce({
          $queryRaw: async (...query: [TemplateStringsArray]) => {
            const found = await db.$queryRaw(...query);
            expect(found).toHaveLength(1);
            await reply(ticket.id);
            return found;
          },
        } as never);

        await expect(messages.handOverLost()).resolves.toBe(0);
        unscoped.mockRestore();
        await expect(notices(ticket.id)).resolves.toBe(0);
        await expect(statusOf(ticket.id)).resolves.not.toBe('ESCALATED');
      },
    );

    it('**a ticket escalated after its lost question is found isn’t handed over again**', async () => {
      const { ticket } = await asked();
      const db = fx.prisma.unscoped('cross-tenant job');
      const unscoped = jest.spyOn(fx.prisma, 'unscoped');
      unscoped.mockReturnValueOnce({
        $queryRaw: async (...query: [TemplateStringsArray]) => {
          const found = await db.$queryRaw(...query);
          expect(found).toHaveLength(1);
          await fx.moduleRef
            .get(TicketsService)
            .escalateTicket({ ticketId: ticket.id }, author());
          return found;
        },
      } as never);

      await expect(messages.handOverLost()).resolves.toBe(0);
      unscoped.mockRestore();
      await backgroundWorkDone();
      await expect(notices(ticket.id)).resolves.toBe(0);
    });

    it('**waits for a reply still being stored**, then leaves the question to it', async () => {
      const { ticket } = await asked();
      let store!: () => void;
      const storing = new Promise<void>((resolve) => (store = resolve));
      let inserted!: () => void;
      const inFlight = new Promise<void>((resolve) => (inserted = resolve));
      const replying = fx.prisma.$transaction(async (tx) => {
        await tx.ticketMessage.create({
          data: {
            ticketId: ticket.id,
            senderId: faker.string.uuid(),
            content: 'On it',
          },
        });
        inserted();
        await storing;
      });
      await inFlight;

      const run = messages.handOverLost();
      // Long enough for a run that doesn't wait to have finished.
      await new Promise((resolve) => setTimeout(resolve, 300));
      store();
      await replying;

      await expect(run).resolves.toBe(0);
      await expect(notices(ticket.id)).resolves.toBe(0);
    });

    it('**two runs at once hand it over once**', async () => {
      const { ticket } = await asked();

      const counts = await Promise.all([
        messages.handOverLost(),
        messages.handOverLost(),
      ]);

      expect(counts.sort()).toEqual([0, 1]);
      await expect(notices(ticket.id)).resolves.toBe(1);
    });

    it('**one whose escalation fails leaves nothing half-done**, doesn’t stop the rest, and is found again', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const { ticket: first, message: firstAsked } = await asked();
      const { ticket: second, message: secondAsked } = await asked();
      const escalate = jest
        .spyOn(fx.moduleRef.get(TicketsService), 'escalateWithin')
        .mockRejectedValueOnce(new Error('database is down'));

      await expect(messages.handOverLost()).rejects.toThrow(
        '1 lost answer(s) not handed over, 0 escalation(s) not announced',
      );

      const state = async (ticketId: string, messageId: string) => ({
        status: await statusOf(ticketId),
        notices: await notices(ticketId),
        asked: (
          await fx.prisma.ticketMessage.findUniqueOrThrow({
            where: { id: messageId },
          })
        ).answerAskedAt,
      });
      const states = [
        await state(first.id, firstAsked.id),
        await state(second.id, secondAsked.id),
      ];
      expect(states).toContainEqual({ status: 'NEW', notices: 0, asked: LOST });
      expect(states).toContainEqual({
        status: 'ESCALATED',
        notices: 1,
        asked: null,
      });

      await expect(messages.handOverLost()).resolves.toBe(1);
      escalate.mockRestore();
      error.mockRestore();
    });

    it('**an answer that fails and can’t be handed over at once is found later**', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const escalate = jest
        .spyOn(fx.moduleRef.get(TicketsService), 'escalateWithin')
        .mockRejectedValueOnce(new Error('database is down'));
      const ticket = await createTicket(fx.prisma, tenant);
      await messages.answerOpening({ ticketId: ticket.id }, author());
      await backgroundWorkDone();
      await expect(statusOf(ticket.id)).resolves.toBe('NEW');
      await expect(notices(ticket.id)).resolves.toBe(0);

      await fx.prisma.ticket.update({
        where: { id: ticket.id },
        data: { openingAnswerRequestedAt: LOST },
      });
      await expect(messages.handOverLost()).resolves.toBe(1);
      escalate.mockRestore();
      error.mockRestore();
    });

    it.each([
      [
        'the broker is down',
        () => publishConfirmed.mockRejectedValueOnce(new Error('down')),
      ],
      [
        'auth-service can’t name a department',
        () => oldestDepartmentId.mockRejectedValueOnce(new Error('down')),
      ],
    ])(
      '**when %s, the hand-over stands and is announced later**',
      async (_what, fail) => {
        const error = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        const { ticket } = await asked();
        fail();

        await expect(messages.handOverLost()).resolves.toBe(1);
        await expect(statusOf(ticket.id)).resolves.toBe('ESCALATED');
        await expect(waiting()).resolves.toBe(1);
        // Too soon: the first try may still be under way.
        await messages.handOverLost();
        await expect(waiting()).resolves.toBe(1);

        await aMinuteLater();
        fail();
        await expect(messages.handOverLost()).rejects.toThrow(
          '0 lost answer(s) not handed over, 1 escalation(s) not announced',
        );

        publishConfirmed.mockClear();
        await messages.handOverLost();
        expect(announced()).toEqual([
          expect.objectContaining({ pattern: TICKET_PATTERNS.messageCreated }),
          expect.objectContaining({ pattern: TICKET_PATTERNS.statusChanged }),
          expect.objectContaining({
            pattern: TICKET_PATTERNS.escalated,
            departmentId: DEPARTMENT,
          }),
        ]);
        await expect(waiting()).resolves.toBe(0);
        await expect(notices(ticket.id)).resolves.toBe(1);
        error.mockRestore();
      },
    );

    it('a hand-over on a ticket deleted since is not announced, nor a failure', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      publishConfirmed.mockRejectedValueOnce(new Error('down'));
      const { ticket } = await asked();
      await messages.handOverLost();
      await fx.prisma.ticket.update({
        where: { id: ticket.id },
        data: { deletedAt: new Date() },
      });
      await aMinuteLater();

      await expect(messages.handOverLost()).resolves.toBe(0);
      error.mockRestore();
    });

    it('a late announcement doesn’t call an escalation that is over', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      publishConfirmed.mockRejectedValueOnce(new Error('down'));
      const { ticket } = await asked();
      await messages.handOverLost();
      await fx.prisma.ticket.update({
        where: { id: ticket.id },
        data: { status: 'RESOLVED' },
      });
      await aMinuteLater();
      publishConfirmed.mockClear();

      await messages.handOverLost();

      expect(announced()).toEqual([
        expect.objectContaining({ pattern: TICKET_PATTERNS.messageCreated }),
      ]);
      await expect(waiting()).resolves.toBe(0);
      error.mockRestore();
    });

    describe('what marks a question as asked', () => {
      const askedAt = async (id: string) =>
        (await fx.prisma.ticketMessage.findUniqueOrThrow({ where: { id } }))
          .answerAskedAt;
      const post = async (over: Record<string, unknown>) => {
        const ticket = await createTicket(fx.prisma, tenant);
        const request = {
          ticketId: ticket.id,
          content: 'Can I?',
          isInternalNote: false,
          invokeAi: false,
          clientMessageId: faker.string.uuid(),
          ...over,
        };
        const message = await createTestMessage(messages, request, author());
        return { request, message };
      };

      it.each([
        ['asked over REST', { invokeAi: true }, true],
        ['streamed by the gateway', { answerStreams: true }, true],
        ['an ordinary reply', {}, false],
      ])('%s', async (_what, over, marked) => {
        const { message } = await post(over);
        await backgroundWorkDone();
        expect((await askedAt(message.id)) !== null).toBe(marked);
      });

      it('**stopped by its asker: not lost**; asked again: waited for again', async () => {
        const { request, message } = await post({ answerStreams: true });
        const stop = (who: ReturnType<typeof author>) =>
          messages.stopAnswer(
            { ticketId: request.ticketId, messageId: message.id },
            who,
          );

        await stop(moderator());
        expect(await askedAt(message.id)).not.toBeNull();
        await stop(author());
        expect(await askedAt(message.id)).toBeNull();

        await createTestMessage(messages, request, author());
        expect(await askedAt(message.id)).not.toBeNull();
      });

      it('asked again over REST: waited for again', async () => {
        const { request, message } = await post({});
        await messages.answerMessage(
          { ticketId: request.ticketId, messageId: message.id },
          author(),
        );
        expect(await askedAt(message.id)).not.toBeNull();
        await backgroundWorkDone();
      });
    });
  });

  // ----------------------------------------------------------------- edit

  /**
   * `editableUntil`: when THIS caller may still edit a message, by the same
   * rules `updateMessage` enforces, so a client offers Edit exactly while the
   * server would accept it.
   */
  describe('editableUntil', () => {
    /** The message as `context` lists it. */
    const asSeenBy = async (
      ticketId: string,
      messageId: string,
      context: ReturnType<typeof author>,
    ) =>
      (await messages.listMessages(listRequest(ticketId), context)).items.find(
        (item) => item.id === messageId,
      )!;
    const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

    it('E1. the sender: the end of the window; anyone else: none', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id, {
        senderId: tenant.userId,
      });

      const mine = await asSeenBy(ticket.id, message.id, author());
      const theirs = await asSeenBy(ticket.id, message.id, moderator());

      // MESSAGE_EDIT_WINDOW_MINUTES is 15 in .env.test.
      expect(mine.editableUntil?.seconds).toBe(
        seconds(message.createdAt) + 15 * 60,
      );
      expect(theirs.editableUntil).toBeUndefined();
    });

    it('E2. past the window: none, for the sender too', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await fx.prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: tenant.userId,
          content: 'Long ago',
          createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        },
      });

      expect(
        (await asSeenBy(ticket.id, message.id, author())).editableUntil,
      ).toBeUndefined();
    });

    it('E3. a moderator, an internal note: no window, the end of time; an agent without moderation: none', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const note = await fx.prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: faker.string.uuid(),
          content: 'Triage note',
          isInternalNote: true,
          createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        },
      });

      expect(
        (await asSeenBy(ticket.id, note.id, moderator())).editableUntil
          ?.seconds,
      ).toBe(seconds(new Date('9999-12-31T23:59:59.999Z')));
      expect(
        (await asSeenBy(ticket.id, note.id, agent())).editableUntil,
      ).toBeUndefined();
    });

    it('E4. a redacted message: none, for its sender too', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id, {
        senderId: tenant.userId,
        redactedAt: new Date(),
      });

      expect(
        (await asSeenBy(ticket.id, message.id, author())).editableUntil,
      ).toBeUndefined();
    });
  });

  describe('updateMessage', () => {
    it('1. lets the SENDER edit inside the window, stamping editedAt', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id, {
        senderId: tenant.userId,
      });

      const updated = await messages.updateMessage(
        { ticketId: ticket.id, messageId: message.id, content: 'Corrected' },
        author(),
      );

      expect(updated.content).toBe('Corrected');
      expect(updated.editedAt).toBeDefined();
    });

    it('2. REFUSES the sender outside the window', async () => {
      // Backdated well past the 15-minute window in .env.test.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await fx.prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: tenant.userId,
          content: 'Said something regrettable',
          createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        },
      });

      await expectRpc(
        messages.updateMessage(
          { ticketId: ticket.id, messageId: message.id, content: 'Nicer' },
          author(),
        ),
        status.FAILED_PRECONDITION,
      );
    });

    it('3. lets a MODERATOR edit an internal note past the window', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const note = await fx.prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: faker.string.uuid(),
          content: 'Stale triage note',
          isInternalNote: true,
          createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        },
      });

      const updated = await messages.updateMessage(
        { ticketId: ticket.id, messageId: note.id, content: 'Re-triaged' },
        moderator(),
      );

      expect(updated.content).toBe('Re-triaged');
    });

    it('4. REFUSES a moderator editing somebody else’s PUBLIC message', async () => {
      // The important half of the rule. An agent rewriting a customer's words
      // in the permanent thread is exactly what an audit timeline exists to
      // make impossible — moderation covers internal notes, not other people's
      // speech.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id, {
        senderId: tenant.userId,
        isInternalNote: false,
      });

      await expectRpc(
        messages.updateMessage(
          {
            ticketId: ticket.id,
            messageId: message.id,
            content: 'Words they never said',
          },
          moderator(),
        ),
        status.PERMISSION_DENIED,
      );
    });

    it('5. REFUSES editing a redacted message', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await fx.prisma.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: tenant.userId,
          content: REDACTED_MESSAGE_PLACEHOLDER,
          redactedAt: new Date(),
          redactedById: tenant.agentId,
        },
      });

      await expectRpc(
        messages.updateMessage(
          { ticketId: ticket.id, messageId: message.id, content: 'Back again' },
          author(),
        ),
        status.FAILED_PRECONDITION,
      );
    });

    it('6. REFUSES editing an AI-generated message', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const reply = await createAiMessage(fx.prisma, ticket.id);

      await expectRpc(
        messages.updateMessage(
          { ticketId: ticket.id, messageId: reply.id, content: 'Rewritten' },
          moderator(),
        ),
        status.FAILED_PRECONDITION,
      );
    });
  });

  // --------------------------------------------------------------- redact

  describe('redactMessage', () => {
    it('1. replaces content and KEEPS the row in place', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id, { content: 'First' });
      const offending = await createMessage(fx.prisma, ticket.id, {
        content: 'My card number is 4111 1111 1111 1111',
      });
      await createMessage(fx.prisma, ticket.id, { content: 'Third' });

      await messages.redactMessage(
        { ticketId: ticket.id, messageId: offending.id },
        moderator(),
      );

      const rows = await fx.prisma.ticketMessage.findMany({
        where: { ticketId: ticket.id },
        orderBy: { createdAt: 'asc' },
      });

      // Three rows still, and the redacted one still SECOND — the position is
      // the thing worth preserving, because the reply after it stops making
      // sense in a thread that silently lost a turn.
      expect(rows).toHaveLength(3);
      expect(rows[1].id).toBe(offending.id);
      expect(rows[1].content).toBe(REDACTED_MESSAGE_PLACEHOLDER);
      expect(rows[1].redactedAt).not.toBeNull();
      expect(rows[1].redactedById).toBe(tenant.agentId);
    });

    it('2. REFUSES a caller without ticket.message.moderate', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id, {
        senderId: tenant.userId,
      });

      await expectRpc(
        messages.redactMessage(
          { ticketId: ticket.id, messageId: message.id },
          author(),
        ),
        status.PERMISSION_DENIED,
      );
    });

    it('3. REFUSES redacting the same message twice', async () => {
      // A second redaction would move `redacted_at` forward and record a new
      // redactor for something already gone — rewriting the audit trail of the
      // very action the trail exists for.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      await messages.redactMessage(
        { ticketId: ticket.id, messageId: message.id },
        moderator(),
      );

      await expectRpc(
        messages.redactMessage(
          { ticketId: ticket.id, messageId: message.id },
          moderator(),
        ),
        status.FAILED_PRECONDITION,
      );
    });

    it('4. returns the message, not nothing', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);

      const response = await messages.redactMessage(
        { ticketId: ticket.id, messageId: message.id },
        moderator(),
      );

      expect(response.message?.content).toBe(REDACTED_MESSAGE_PLACEHOLDER);
      expect(response.message?.id).toBe(message.id);
    });
  });

  // ---------------------------------------------------------- attachments

  describe('attachments', () => {
    /** storage-service is a separate peer; its own suite covers its internals. */
    let presignAttachment: jest.SpyInstance;
    let confirmUpload: jest.SpyInstance;
    let resolveReadUrl: jest.SpyInstance;
    /** The expiry storage advertises, passed on to the client as it is. */
    const ADVERTISED = new Date('2030-01-01T00:14:00.000Z');
    let emitSuperseded: jest.SpyInstance;

    beforeEach(() => {
      const storage = fx.moduleRef.get(StorageReferenceService);
      presignAttachment = jest
        .spyOn(storage, 'presignAttachment')
        .mockResolvedValue({
          uploadUrl: 'https://storage.example/put',
          uploadMethod: 'PUT',
          uploadHeaders: signedUploadHeaders('image/png', 2048),
          // Presign hands back a `pending/` path.
          objectPath: 'organizations/o/tickets/t/attachments/pending/m/abc.png',
          expiresAt: new Date(Date.now() + 600_000),
        });
      confirmUpload = jest.spyOn(storage, 'confirmUpload').mockResolvedValue({
        // And confirm hands back the COMMITTED one, which is what the row
        // records. Stubbed with the move already applied, because that is what
        // storage-service actually returns.
        objectPath: 'organizations/o/tickets/t/attachments/m/abc.png',
        sizeBytes: 2048,
        contentType: 'image/png',
      });
      jest
        .spyOn(storage, 'resolveReadUrls')
        .mockImplementation((paths) =>
          Promise.resolve(
            Object.fromEntries(
              paths.map((path) => [path, `https://signed/${path}`]),
            ),
          ),
        );
      resolveReadUrl = jest
        .spyOn(storage, 'resolveReadUrl')
        .mockImplementation((path) =>
          Promise.resolve({
            url: `https://signed/${path}`,
            expiresAt: ADVERTISED,
          }),
        );
      emitSuperseded = jest
        .spyOn(storage, 'emitSuperseded')
        .mockImplementation(() => {});
    });

    const uploadRequest = (ticketId: string, messageId: string) => ({
      ticketId,
      messageId,
      fileName: 'screenshot.png',
      fileSizeBytes: 2048,
      mimeType: 'image/png',
    });

    it('1. presigns an upload for a message the caller can see', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id, {
        senderId: tenant.userId,
      });

      const presigned = await messages.uploadAttachment(
        uploadRequest(ticket.id, message.id),
        author(),
      );

      expect(presigned.uploadUrl).toBeTruthy();
      expect(presigned.objectPath).toBeTruthy();
      // Relayed exactly: on a real bucket a PUT without them fails.
      expect(presigned.uploadHeaders).toEqual(
        signedUploadHeaders('image/png', 2048),
      );
      expect(presignAttachment).toHaveBeenCalledWith(
        expect.objectContaining({ ticketId: ticket.id, messageId: message.id }),
        expect.anything(),
      );
    });

    it('2. checks the ACL BEFORE calling storage', async () => {
      // Otherwise the presign becomes an oracle: a signed URL for a real ticket
      // and a 404 for a fake one tells a stranger which ticket ids exist.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);

      await expectRpc(
        messages.uploadAttachment(
          uploadRequest(ticket.id, message.id),
          author(buildTenant()),
        ),
        status.NOT_FOUND,
      );

      expect(presignAttachment).not.toHaveBeenCalled();
    });

    it('3. REFUSES a sixth attachment before signing anything', async () => {
      // The cap must SHORT-CIRCUIT, not merely also-reject downstream: a caller
      // already at the cap must never receive a usable URL, or they discover
      // the refusal only after uploading the bytes.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      for (let i = 0; i < MAX_ATTACHMENTS_PER_MESSAGE; i++) {
        await createAttachment(fx.prisma, message.id);
      }

      await expectRpc(
        messages.uploadAttachment(
          uploadRequest(ticket.id, message.id),
          author(),
        ),
        status.FAILED_PRECONDITION,
      );

      expect(presignAttachment).not.toHaveBeenCalled();
    });

    it('4. ALLOWS the last attachment under the cap', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      for (let i = 0; i < MAX_ATTACHMENTS_PER_MESSAGE - 1; i++) {
        await createAttachment(fx.prisma, message.id);
      }

      await expect(
        messages.uploadAttachment(
          uploadRequest(ticket.id, message.id),
          author(),
        ),
      ).resolves.toBeDefined();
    });

    it('5. confirming writes the row with the REAL size and type', async () => {
      // Not the values the client declared at presign — those were a hint for
      // the policy check, and a row built from them would record whatever the
      // client felt like claiming.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      confirmUpload.mockResolvedValue({
        // The committed path, which is what the row records.
        objectPath: 'organizations/o/t/a/real.pdf',
        sizeBytes: 9999,
        contentType: 'application/pdf',
      });

      const attachment = await messages.confirmAttachment(
        {
          ticketId: ticket.id,
          messageId: message.id,
          objectPath: 'organizations/o/t/a/real.pdf',
          fileName: 'invoice.pdf',
        },
        author(),
      );

      expect(attachment.fileSizeBytes).toBe(9999);
      expect(attachment.mimeType).toBe('application/pdf');
      expect(attachment.fileUrl).toBe('organizations/o/t/a/real.pdf');
    });

    it('6. stores an object PATH, never a URL', async () => {
      // Reads resolve it to a fresh signed URL per request, so revoking access
      // takes effect on the NEXT read rather than whenever a stored URL happens
      // to expire.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);

      await messages.confirmAttachment(
        {
          ticketId: ticket.id,
          messageId: message.id,
          objectPath: 'organizations/o/t/a/x.png',
          fileName: 'x.png',
        },
        author(),
      );

      const row = await fx.prisma.messageAttachment.findFirstOrThrow({
        where: { messageId: message.id },
      });
      expect(row.fileUrl).not.toMatch(/^https?:/);
    });

    it('7. the thread listing includes the attachment', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      await createAttachment(fx.prisma, message.id, {
        fileName: 'invoice.pdf',
      });

      const { items } = await messages.listMessages(
        listRequest(ticket.id),
        author(),
      );

      expect(items[0].attachments).toHaveLength(1);
      expect(items[0].attachments[0].fileName).toBe('invoice.pdf');
    });

    it('8. download re-checks tenant + ticket ACL BEFORE signing', async () => {
      // `message_attachments` has no tenant column; it reaches one only through
      // message -> ticket. A lookup by attachment id alone would hand another
      // tenant's file to whoever guessed the id — and storage-service does not
      // know this ticket's ACL and never will.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      const attachment = await createAttachment(fx.prisma, message.id);

      await expectRpc(
        messages.downloadAttachment(
          { attachmentId: attachment.id },
          author(buildTenant()),
        ),
        status.NOT_FOUND,
      );

      expect(resolveReadUrl).not.toHaveBeenCalled();
    });

    it('9. download refuses a BYSTANDER in the same tenant', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      const attachment = await createAttachment(fx.prisma, message.id);

      await expectRpc(
        messages.downloadAttachment(
          { attachmentId: attachment.id },
          memberContext({
            id: faker.string.uuid(),
            organizationId: tenant.organizationId,
          }),
        ),
        status.NOT_FOUND,
      );
    });

    it('10. download returns a signed URL for a caller who MAY see it', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      const attachment = await createAttachment(fx.prisma, message.id);

      const result = await messages.downloadAttachment(
        { attachmentId: attachment.id },
        author(),
      );

      expect(result.downloadUrl).toContain('https://signed/');
      expect(fromProtoTimestamp(result.expiresAt)).toEqual(ADVERTISED);
    });

    it('11. download 404s when the OBJECT is gone but the row is not', async () => {
      // A delete that outran its row, or a bucket restored from a backup the
      // database has moved past. Answering with an unusable URL would be worse.
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      const attachment = await createAttachment(fx.prisma, message.id);
      resolveReadUrl.mockResolvedValue(null);

      await expectRpc(
        messages.downloadAttachment({ attachmentId: attachment.id }, author()),
        status.NOT_FOUND,
      );
    });

    it('12. download 404s for an attachment id that does not exist', async () => {
      await expectRpc(
        messages.downloadAttachment(
          { attachmentId: faker.string.uuid() },
          author(),
        ),
        status.NOT_FOUND,
      );
    });

    it('13. deleting removes the row AND emits the supersede', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      const attachment = await createAttachment(fx.prisma, message.id, {
        fileUrl: 'organizations/o/t/a/doomed.png',
      });

      await messages.deleteAttachment(
        { attachmentId: attachment.id },
        moderator(),
      );

      expect(
        await fx.prisma.messageAttachment.count({
          where: { id: attachment.id },
        }),
      ).toBe(0);
      expect(emitSuperseded).toHaveBeenCalledWith(
        'organizations/o/t/a/doomed.png',
        SupersededReason.RECORD_DELETED,
      );
    });

    it('14. deleting REQUIRES ticket.message.moderate', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      const attachment = await createAttachment(fx.prisma, message.id);

      await expectRpc(
        messages.deleteAttachment({ attachmentId: attachment.id }, author()),
        status.PERMISSION_DENIED,
      );

      expect(
        await fx.prisma.messageAttachment.count({
          where: { id: attachment.id },
        }),
      ).toBe(1);
    });

    describe('14b. its sender may delete it, while they may still edit', () => {
      /** A file on a message the ticket's author sent `minutesAgo` ago. */
      const sentFile = async (minutesAgo: number, extra = {}) => {
        const ticket = await createTicket(fx.prisma, tenant);
        const message = await createMessage(fx.prisma, ticket.id, {
          senderId: tenant.userId,
          createdAt: new Date(Date.now() - minutesAgo * 60_000),
          ...extra,
        });
        return createAttachment(fx.prisma, message.id);
      };
      const remaining = (id: string) =>
        fx.prisma.messageAttachment.count({ where: { id } });

      it('**inside the window, the sender deletes it**', async () => {
        const attachment = await sentFile(1);

        await messages.deleteAttachment(
          { attachmentId: attachment.id },
          author(),
        );

        expect(await remaining(attachment.id)).toBe(0);
      });

      it('**just after the window, the sender is refused**, 403 rather than an edit’s 400', async () => {
        // The window is 15 minutes (.env.test); a second past it.
        const attachment = await sentFile(15 + 1 / 60);

        await expectRpc(
          messages.deleteAttachment({ attachmentId: attachment.id }, author()),
          status.PERMISSION_DENIED,
        );
        expect(await remaining(attachment.id)).toBe(1);
      });

      it('a moderator deletes it after the window', async () => {
        const attachment = await sentFile(60);

        await messages.deleteAttachment(
          { attachmentId: attachment.id },
          moderator(),
        );

        expect(await remaining(attachment.id)).toBe(0);
      });

      it('another person is refused inside the window', async () => {
        const attachment = await sentFile(1);

        await expectRpc(
          messages.deleteAttachment({ attachmentId: attachment.id }, agent()),
          status.PERMISSION_DENIED,
        );
      });

      it('the sender of a REDACTED message is refused: it can’t be edited either', async () => {
        const attachment = await sentFile(1, { redactedAt: new Date() });

        await expectRpc(
          messages.deleteAttachment({ attachmentId: attachment.id }, author()),
          status.PERMISSION_DENIED,
        );
      });
    });

    it('15. listing attachments is scoped through the MESSAGE', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      const message = await createMessage(fx.prisma, ticket.id);
      await createAttachment(fx.prisma, message.id);

      const { items } = await messages.listAttachments(
        { ticketId: ticket.id, messageId: message.id },
        author(),
      );
      expect(items).toHaveLength(1);

      await expectRpc(
        messages.listAttachments(
          { ticketId: ticket.id, messageId: message.id },
          author(buildTenant()),
        ),
        status.NOT_FOUND,
      );
    });
  });

  // ---------------------------------------- the review loop's join

  describe('generatedFromId', () => {
    let recordOutcome: jest.SpyInstance;

    beforeEach(() => {
      recordOutcome = jest
        .spyOn(fx.moduleRef.get(LedgerClientService), 'recordOutcome')
        .mockResolvedValue(Outcome.ACCEPTED);
    });

    it('1. records the outcome against the GENERATION the agent sent', async () => {
      // The whole point of the field. Without this join, `ai_generations` knows
      // a draft was produced and nothing about whether a human used it — and
      // "was the co-pilot worth paying for" is the one question the ledger
      // exists to answer.
      const { ticket } = await createAssignedTicket(fx.prisma, tenant);
      const generationId = faker.string.uuid();

      const message = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Have you tried restarting it?',
          isInternalNote: false,
          invokeAi: false,
          generatedFromId: generationId,
        },
        agent(),
      );

      expect(recordOutcome).toHaveBeenCalledWith(
        generationId,
        message.id,
        // The SENT text, so rag-service can compare it against what it drafted
        // and decide ACCEPTED vs EDITED. Sending the draft back instead would
        // make every message look accepted.
        'Have you tried restarting it?',
        // The reply's ticket: ingestion-service closes only that ticket's draft.
        ticket.id,
        expect.anything(),
      );
    });

    it('2. posts normally WITHOUT it — the field is optional', async () => {
      // Most messages are typed by a human with no draft involved, and a
      // required field here would break the ordinary path.
      const { ticket } = await createAssignedTicket(fx.prisma, tenant);

      const message = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Typed from scratch',
          isInternalNote: false,
          invokeAi: false,
        },
        agent(),
      );

      expect(message.id).toBeTruthy();
      expect(recordOutcome).not.toHaveBeenCalled();
    });

    it('3. still SENDS the message when the outcome write fails', async () => {
      // The deliberate order: the message is committed first and the outcome
      // recorded after, non-blocking. Losing a customer's reply to protect a
      // metric is exactly the wrong trade — the sweep marking it DISCARDED is
      // the honest cost, and it is logged.
      recordOutcome.mockResolvedValue(null);
      const { ticket } = await createAssignedTicket(fx.prisma, tenant);

      const message = await createTestMessage(
        messages,
        {
          ticketId: ticket.id,
          content: 'Sent anyway',
          isInternalNote: false,
          invokeAi: false,
          generatedFromId: faker.string.uuid(),
        },
        agent(),
      );

      await expect(
        fx.prisma.ticketMessage.findUnique({ where: { id: message.id } }),
      ).resolves.not.toBeNull();
    });

    describe('an outcome lost to an ingestion-service outage', () => {
      /** The client's own gRPC stub: below `recordOutcome`, so its mapping runs. */
      const stub = () => {
        const client: unknown = fx.moduleRef.get(LedgerClientService);
        return (
          client as { ledger: { recordGenerationOutcome: () => unknown } }
        ).ledger;
      };

      const down = () =>
        throwError(() => ({ code: status.UNAVAILABLE, details: 'down' }));

      const sendDraft = async (generationId: string, content: string) => {
        const { ticket } = await createAssignedTicket(fx.prisma, tenant);
        return createTestMessage(
          messages,
          {
            ticketId: ticket.id,
            content,
            isInternalNote: false,
            invokeAi: false,
            generatedFromId: generationId,
          },
          agent(),
        );
      };

      beforeEach(() => recordOutcome.mockRestore());

      it('4. **is kept with the text AS SENT, and the hourly retry records it**', async () => {
        const call = jest
          .spyOn(stub(), 'recordGenerationOutcome')
          .mockReturnValueOnce(down())
          .mockReturnValue(
            of({ outcome: AiGenerationOutcome.AI_GENERATION_OUTCOME_ACCEPTED }),
          );
        const generationId = faker.string.uuid();
        const message = await sendDraft(generationId, 'Restart the router.');

        await expect(
          fx.prisma.pendingDraftOutcome.findUnique({ where: { generationId } }),
        ).resolves.toMatchObject({
          messageId: message.id,
          sentText: 'Restart the router.',
        });

        // Edited after sending: the outcome still compares the text as sent.
        await fx.prisma.ticketMessage.update({
          where: { id: message.id },
          data: { content: 'Restart the router, then call us.' },
        });

        await expect(
          fx.moduleRef.get(OutageRetries).retryOutcomes(),
        ).resolves.toBe(1);
        expect(call).toHaveBeenLastCalledWith(
          {
            generationId,
            resultingMessageId: message.id,
            sentText: 'Restart the router.',
            // Read back from the reply, since the pending row keeps no ticket.
            ticketId: message.ticketId,
          },
          expect.anything(),
        );
        await expect(
          fx.prisma.pendingDraftOutcome.count({ where: { generationId } }),
        ).resolves.toBe(0);
      });

      it('5. is dropped when ingestion-service refuses it for good', async () => {
        jest
          .spyOn(stub(), 'recordGenerationOutcome')
          .mockReturnValueOnce(down())
          .mockReturnValue(
            throwError(() => ({
              code: status.INVALID_ARGUMENT,
              details: 'refused',
            })),
          );
        const generationId = faker.string.uuid();
        await sendDraft(generationId, 'Sent.');

        await expect(
          fx.moduleRef.get(OutageRetries).retryOutcomes(),
        ).resolves.toBe(0);
        await expect(
          fx.prisma.pendingDraftOutcome.count({ where: { generationId } }),
        ).resolves.toBe(0);
      });

      it('7. **a generation not on the ledger yet is kept, and recorded once it lands**', async () => {
        // rag-service may still hold the generation in its outbox: NOT_FOUND
        // then means "not yet", not "never".
        const notYet = () =>
          throwError(() => ({ code: status.NOT_FOUND, details: 'not yet' }));
        const call = jest
          .spyOn(stub(), 'recordGenerationOutcome')
          .mockReturnValueOnce(notYet())
          .mockReturnValueOnce(notYet())
          .mockReturnValue(
            of({ outcome: AiGenerationOutcome.AI_GENERATION_OUTCOME_ACCEPTED }),
          );
        const generationId = faker.string.uuid();
        await sendDraft(generationId, 'Sent.');

        await expect(
          fx.moduleRef.get(OutageRetries).retryOutcomes(),
        ).resolves.toBe(0);
        await expect(
          fx.prisma.pendingDraftOutcome.count({ where: { generationId } }),
        ).resolves.toBe(1);

        await expect(
          fx.moduleRef.get(OutageRetries).retryOutcomes(),
        ).resolves.toBe(1);
        expect(call).toHaveBeenCalledTimes(3);
        await expect(
          fx.prisma.pendingDraftOutcome.count({ where: { generationId } }),
        ).resolves.toBe(0);
      });

      it('8. **a generation still missing after 24 h is dropped**, with a warning naming it', async () => {
        jest
          .spyOn(stub(), 'recordGenerationOutcome')
          .mockReturnValue(
            throwError(() => ({ code: status.NOT_FOUND, details: 'never' })),
          );
        const warn = jest.spyOn(Logger.prototype, 'warn');
        const generationId = faker.string.uuid();
        await sendDraft(generationId, 'Sent.');
        await fx.prisma.pendingDraftOutcome.update({
          where: { generationId },
          data: { createdAt: new Date(Date.now() - 24 * 3_600_000 - 60_000) },
        });

        await expect(
          fx.moduleRef.get(OutageRetries).retryOutcomes(),
        ).resolves.toBe(0);
        await expect(
          fx.prisma.pendingDraftOutcome.count({ where: { generationId } }),
        ).resolves.toBe(0);
        expect(warn).toHaveBeenCalledWith(
          `Outcome of generation ${generationId} dropped: its generation never reached the ledger in 24 h`,
        );
        warn.mockRestore();
      });

      it('6. keeps nothing when the first write succeeds', async () => {
        jest
          .spyOn(stub(), 'recordGenerationOutcome')
          .mockReturnValue(
            of({ outcome: AiGenerationOutcome.AI_GENERATION_OUTCOME_ACCEPTED }),
          );
        const generationId = faker.string.uuid();
        await sendDraft(generationId, 'Sent.');

        await expect(
          fx.prisma.pendingDraftOutcome.count({ where: { generationId } }),
        ).resolves.toBe(0);
      });
    });
  });
  describe('answerOpening', () => {
    const DRAFT = {
      content: 'Sign out and in again on the app.',
      modelName: 'test-model-v1',
      promptTokens: 10,
      completionTokens: 20,
      generationId: 'gen-opening',
      citations: [],
    };

    /** The AI's message on a ticket, once the background answer lands. */
    const answerOf = async (ticketId: string) => {
      for (let tries = 0; tries < 50; tries++) {
        const row = await fx.prisma.ticketMessage.findFirst({
          where: { ticketId, isAiGenerated: true },
        });
        if (row) return row;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return null;
    };

    it('**answers the opening question, which is the description, as the first user turn**', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockResolvedValue(DRAFT);
      const ticket = await createTicket(fx.prisma, tenant, {
        description: 'The app says my session expired.',
      });

      await expect(
        messages.answerOpening({ ticketId: ticket.id }, author()),
      ).resolves.toEqual({});

      expect((await answerOf(ticket.id))?.content).toBe(DRAFT.content);
      const [, history] = generateReplyDraft.mock.calls[0] as [
        string,
        { role: string; content: string }[],
      ];
      expect(history[0]).toEqual({
        role: 'user',
        content: 'The app says my session expired.',
      });
    });

    it('**a retry while the first answer still generates starts nothing: one generation, one answer**', async () => {
      isAvailable.mockReturnValue(true);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      generateReplyDraft.mockImplementation(async () => {
        await held;
        return DRAFT;
      });
      const ticket = await createTicket(fx.prisma, tenant);

      await messages.answerOpening({ ticketId: ticket.id }, author());
      // No message yet: only the claim can tell this call the answer is coming.
      await expectRpc(
        messages.answerOpening({ ticketId: ticket.id }, author()),
        status.FAILED_PRECONDITION,
      );
      release();

      expect((await answerOf(ticket.id))?.content).toBe(DRAFT.content);
      expect(generateReplyDraft).toHaveBeenCalledTimes(1);
      expect(
        await fx.prisma.ticketMessage.count({ where: { ticketId: ticket.id } }),
      ).toBe(1);
    });

    it('**two asking at once: exactly one is accepted, and the AI is asked once**', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockResolvedValue(DRAFT);
      const ticket = await createTicket(fx.prisma, tenant);

      const results = await Promise.allSettled([
        messages.answerOpening({ ticketId: ticket.id }, author()),
        messages.answerOpening({ ticketId: ticket.id }, author()),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      await answerOf(ticket.id);
      expect(generateReplyDraft).toHaveBeenCalledTimes(1);
    });

    it('**at the AI budget cap, the ticket escalates instead**', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockRejectedValue({
        code: status.PERMISSION_DENIED,
        details: '[http:402] This workspace has used its AI allowance',
      });
      const ticket = await createTicket(fx.prisma, tenant);

      await messages.answerOpening({ ticketId: ticket.id }, author());

      let row = await fx.prisma.ticket.findUniqueOrThrow({
        where: { id: ticket.id },
      });
      for (let tries = 0; tries < 50 && row.status !== 'ESCALATED'; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        row = await fx.prisma.ticket.findUniqueOrThrow({
          where: { id: ticket.id },
        });
      }
      expect(row.status).toBe('ESCALATED');
      expect(
        await fx.prisma.ticketMessage.count({ where: { ticketId: ticket.id } }),
      ).toBe(0);
    });

    /** The ticket once its background answer has escalated it. */
    const escalatedOf = async (ticketId: string) => {
      let row = await fx.prisma.ticket.findUniqueOrThrow({
        where: { id: ticketId },
      });
      for (let tries = 0; tries < 50 && row.status !== 'ESCALATED'; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        row = await fx.prisma.ticket.findUniqueOrThrow({
          where: { id: ticketId },
        });
      }
      return row;
    };

    it('**keeps what kind of answer it is, so a miss says so in the thread**', async () => {
      isAvailable.mockReturnValue(true);
      generateReplyDraft.mockResolvedValue({
        ...DRAFT,
        status: AnswerStatus.DOC_MISSING,
      });
      const ticket = await createTicket(fx.prisma, tenant);

      await messages.answerOpening({ ticketId: ticket.id }, author());

      expect((await answerOf(ticket.id))?.answerStatus).toBe('DOC_MISSING');
    });

    it.each([
      ['the provider fails', true],
      ['rag-service is not configured', false],
    ])(
      '**when %s, the thread says a person will reply, and one will**',
      async (_, available) => {
        isAvailable.mockReturnValue(available);
        generateReplyDraft.mockRejectedValue({
          code: status.UNAVAILABLE,
          details: 'rag-service is unavailable',
        });
        const ticket = await createTicket(fx.prisma, tenant);

        await messages.answerOpening({ ticketId: ticket.id }, author());

        expect((await answerOf(ticket.id))?.content).toBe(HAND_OVER);
        expect((await escalatedOf(ticket.id)).status).toBe('ESCALATED');
        expect(
          await fx.prisma.ticketStatusChange.findFirst({
            where: { ticketId: ticket.id, toStatus: 'ESCALATED' },
            select: { reason: true },
          }),
        ).toEqual({ reason: HAND_OVER_REASON });
      },
    );

    it('**only the author may ask**', async () => {
      const ticket = await createTicket(fx.prisma, tenant);

      await expectRpc(
        messages.answerOpening({ ticketId: ticket.id }, agent()),
        status.PERMISSION_DENIED,
      );
      expect(generateReplyDraft).not.toHaveBeenCalled();
    });

    it('**once the thread has a message, it is not answered again**', async () => {
      const ticket = await createTicket(fx.prisma, tenant);
      await createMessage(fx.prisma, ticket.id);

      await expectRpc(
        messages.answerOpening({ ticketId: ticket.id }, author()),
        status.FAILED_PRECONDITION,
      );
      expect(generateReplyDraft).not.toHaveBeenCalled();
    });
  });
});
