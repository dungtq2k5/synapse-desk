import { faker } from '@faker-js/faker';
import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { expectRpc } from '@synapsedesk/testing/rpc';
import {
  CREATE_CLAIM_STALE_MS,
  type PermissionCode,
} from '@synapsedesk/contracts';
import {
  TicketPriority,
  TicketSource,
  type AttachmentPart,
} from '@synapsedesk/grpc-proto';
import { E2eFixture, bootstrapE2eTest, pageRequest } from '../utils';
import { buildTenant, createMessage, TenantFixture } from '../factories';
import { memberContext } from '../utils/context';
import { TicketsService } from '../../src/modules/tickets/tickets.service';
import { MessagesService } from '../../src/modules/messages/messages.service';
import { AiService } from '../../src/modules/ai/ai.service';
import {
  AiAttachmentService,
  OPENING_WITHHELD,
} from '../../src/modules/ai-attachments/ai-attachment.service';
import { AttachmentExtractorClient } from '../../src/modules/ai-client/attachment-extractor.client';
import { RagClientService } from '../../src/modules/ai-client/rag-client.service';
import { StorageReferenceService } from '../../src/modules/storage-client/storage-reference.service';
import { AuthReferenceService } from '../../src/modules/auth-client/auth-reference.service';
import { PrismaService } from '../../src/modules/prisma/prisma.service';
import {
  sweepClaims,
  takeClaim,
  type ClaimKey,
} from '../../src/modules/tickets/create-claims';
import {
  AttachmentBinder,
  sweepConfirmed,
} from '../../src/modules/attachment-binder/attachment-binder';

/**
 * Files on a ticket's opening: uploaded before the ticket exists, bound by
 * `CreateTicket` with no message, and read by the first answer.
 *
 * storage-service is stubbed: its uploader and purpose checks belong to its
 * own suite. What is provable here is where the rows land, who may read them,
 * and which AI surface sends them.
 */
describe('Files on the opening (e2e)', () => {
  let fx: E2eFixture;
  let tickets: TicketsService;
  let messages: MessagesService;
  let ai: AiService;
  let aiAttachments: AiAttachmentService;
  let storage: StorageReferenceService;
  let rag: RagClientService;
  let confirmUpload: jest.SpyInstance;
  let generateReplyDraft: jest.SpyInstance;
  let tenant: TenantFixture;

  const PNG = Buffer.from('PNG bytes');
  const requester = () =>
    memberContext({ id: tenant.userId, organizationId: tenant.organizationId });
  const agent = (permissions: PermissionCode[] = []) =>
    memberContext(
      { id: tenant.agentId, organizationId: tenant.organizationId },
      ['ticket.read.all', ...permissions],
    );

  const uploaded = (fileName: string) => ({
    objectPath: `organizations/${tenant.organizationId}/ticket-openings/${tenant.userId}/pending/${faker.string.uuid()}.png`,
    fileName,
  });

  const open = (
    attachments: { objectPath: string; fileName: string }[],
    overrides: Record<string, unknown> = {},
  ) =>
    tickets.createTicket(
      {
        title: 'The app crashes',
        description: 'It crashes on this screen, see the screenshot.',
        priority: TicketPriority.TICKET_PRIORITY_UNSPECIFIED,
        source: TicketSource.TICKET_SOURCE_CHAT,
        attachments,
        ...overrides,
      },
      requester(),
    );

  const draft = {
    content: 'Try signing in again.',
    modelName: 'whatever-rag-service-resolved',
    promptTokens: 10,
    completionTokens: 5,
    generationId: 'gen-opening',
    citations: [],
  };

  /** The parts the n-th draft request carried (the fifth argument). */
  const partsSent = (call = 0) =>
    generateReplyDraft.mock.calls[call][4] as AttachmentPart[];

  /** Waits for the background first answer to have asked rag-service. */
  const draftRequested = async () => {
    for (let tries = 0; tries < 50; tries++) {
      if (generateReplyDraft.mock.calls.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('The first answer never asked for a draft');
  };

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    tickets = fx.moduleRef.get(TicketsService);
    messages = fx.moduleRef.get(MessagesService);
    ai = fx.moduleRef.get(AiService);
    aiAttachments = fx.moduleRef.get(AiAttachmentService);
    storage = fx.moduleRef.get(StorageReferenceService);
    rag = fx.moduleRef.get(RagClientService);
  }, 30_000);

  beforeEach(async () => {
    await fx.reset();
    tenant = buildTenant();

    confirmUpload = jest
      .spyOn(storage, 'confirmUpload')
      .mockImplementation((objectPath: string) =>
        Promise.resolve({
          objectPath: objectPath.replace('/pending/', '/'),
          sizeBytes: PNG.length,
          contentType: 'image/png',
        }),
      );
    jest.spyOn(storage, 'downloadObject').mockResolvedValue(PNG);
    jest.spyOn(rag, 'isAvailable', 'get').mockReturnValue(true);
    generateReplyDraft = jest
      .spyOn(rag, 'generateReplyDraft')
      .mockResolvedValue(draft);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(() => fx.close());

  describe('CreateTicket with files', () => {
    it('**binds them to the ticket, not to a message**, with the confirmed path', async () => {
      const { ticket, skippedAttachments } = await open([
        uploaded('screen.png'),
      ]);

      expect(skippedAttachments).toEqual([]);
      expect(ticket?.attachments).toEqual([
        expect.objectContaining({
          fileName: 'screen.png',
          ticketId: ticket?.id,
          messageId: undefined,
          mimeType: 'image/png',
        }),
      ]);
      expect(ticket?.attachments[0].fileUrl).not.toContain('/pending/');

      const rows = await fx.prisma.messageAttachment.findMany({
        where: { ticketId: ticket?.id },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].messageId).toBeNull();
      expect(await fx.prisma.ticketMessage.count()).toBe(0);
    });

    it('**confirms every file at once**: all three are asked for before any answers', async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      confirmUpload.mockImplementation(async (objectPath: string) => {
        await held;
        return {
          objectPath: objectPath.replace('/pending/', '/'),
          sizeBytes: PNG.length,
          contentType: 'image/png',
        };
      });

      const creating = open([
        uploaded('one.png'),
        uploaded('two.png'),
        uploaded('three.png'),
      ]);
      // One after another, only the first would be asked for while it's held.
      for (
        let tries = 0;
        tries < 50 && confirmUpload.mock.calls.length < 3;
        tries++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(confirmUpload).toHaveBeenCalledTimes(3);
      release();

      const { ticket } = await creating;
      expect(ticket?.attachments).toHaveLength(3);
    });

    it('**keeps the request’s order** when the confirms finish out of it', async () => {
      const delays: Record<string, number> = {
        'one.png': 60,
        'two.png': 30,
        'three.png': 0,
      };
      const sent = [
        uploaded('one.png'),
        uploaded('two.png'),
        uploaded('three.png'),
      ];
      const nameOf = new Map(
        sent.map((file) => [file.objectPath, file.fileName]),
      );
      confirmUpload.mockImplementation(async (objectPath: string) => {
        await new Promise((resolve) =>
          setTimeout(resolve, delays[nameOf.get(objectPath)!]),
        );
        return {
          objectPath: objectPath.replace('/pending/', '/'),
          sizeBytes: PNG.length,
          contentType: 'image/png',
        };
      });

      const { ticket } = await open(sent);

      expect(ticket?.attachments.map((file) => file.fileName)).toEqual([
        'one.png',
        'two.png',
        'three.png',
      ]);
    });

    it('**a blank file name refuses the write before any file is confirmed**', async () => {
      await expectRpc(
        open([uploaded('one.png'), { ...uploaded('x.png'), fileName: '  ' }]),
        status.INVALID_ARGUMENT,
      );
      expect(confirmUpload).not.toHaveBeenCalled();
    });

    it('**extracts a document’s text at create**, through the one hook', async () => {
      confirmUpload.mockResolvedValue({
        objectPath: `organizations/${tenant.organizationId}/ticket-openings/${tenant.userId}/notes.docx`,
        sizeBytes: 4096,
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
      jest
        .spyOn(fx.moduleRef.get(AttachmentExtractorClient), 'extract')
        .mockResolvedValue('# The steps I took');

      const { ticket } = await open([uploaded('notes.docx')]);

      const row = await fx.prisma.messageAttachment.findFirstOrThrow({
        where: { ticketId: ticket?.id },
      });
      expect(row.extractedText).toBe('# The steps I took');
    });

    it('**skips a path that fails its confirm, by name**, and keeps the ticket', async () => {
      confirmUpload.mockImplementation((objectPath: string) =>
        objectPath.includes('stranger')
          ? Promise.reject(
              new RpcException({ code: status.NOT_FOUND, message: 'gone' }),
            )
          : Promise.resolve({
              objectPath: objectPath.replace('/pending/', '/'),
              sizeBytes: PNG.length,
              contentType: 'image/png',
            }),
      );

      const { ticket, skippedAttachments } = await open([
        uploaded('mine.png'),
        { objectPath: 'organizations/x/stranger.png', fileName: 'theirs.png' },
      ]);

      expect(skippedAttachments).toEqual(['theirs.png']);
      expect(ticket?.attachments.map((file) => file.fileName)).toEqual([
        'mine.png',
      ]);
    });

    it('refuses more files than a message may carry, before confirming any', async () => {
      jest
        .spyOn(fx.moduleRef.get(AuthReferenceService), 'getAttachmentLimits')
        .mockResolvedValue({ maxBytes: 10_000_000, maxPerMessage: 1 });

      await expectRpc(
        open([uploaded('a.png'), uploaded('b.png')]),
        status.FAILED_PRECONDITION,
      );
      expect(confirmUpload).not.toHaveBeenCalled();
      expect(await fx.prisma.ticket.count()).toBe(0);
    });

    it('**a redelivered mail is refused before its files are confirmed**', async () => {
      await open([uploaded('first.png')], {
        source: TicketSource.TICKET_SOURCE_EMAIL,
        inboundMessageId: '<opening@mail.test>',
      });
      confirmUpload.mockClear();

      await expectRpc(
        open([uploaded('again.png')], {
          source: TicketSource.TICKET_SOURCE_EMAIL,
          inboundMessageId: '<opening@mail.test>',
        }),
        status.ALREADY_EXISTS,
      );
      // Unconfirmed, so the object stays under `pending/`.
      expect(confirmUpload).not.toHaveBeenCalled();
      expect(await fx.prisma.ticket.count()).toBe(1);
    });
  });

  it('**a redelivered reply is refused before its files are confirmed**', async () => {
    const { ticket } = await open([]);
    const reply = {
      ticketId: ticket!.id,
      content: 'And here is the log',
      isInternalNote: false,
      invokeAi: false,
      attachments: [uploaded('log.png')],
      inboundMessageId: '<reply@mail.test>',
    };
    await messages.createMessage(reply, requester());
    confirmUpload.mockClear();

    await expectRpc(
      messages.createMessage(
        { ...reply, attachments: [uploaded('log-again.png')] },
        requester(),
      ),
      status.ALREADY_EXISTS,
    );
    expect(confirmUpload).not.toHaveBeenCalled();
  });

  describe('reading them', () => {
    it('the ticket carries its files on every read, the list included', async () => {
      const { ticket } = await open([uploaded('screen.png')]);

      const read = await tickets.getTicket({ id: ticket!.id }, requester());
      const list = await tickets.listTickets(
        { page: pageRequest(), includeDeleted: false } as never,
        requester(),
      );

      expect(read.attachments.map((file) => file.fileName)).toEqual([
        'screen.png',
      ]);
      expect(list.items[0].attachments.map((file) => file.fileName)).toEqual([
        'screen.png',
      ]);
    });

    it('**downloads and deletes an opening file**; another tenant gets NOT_FOUND', async () => {
      const { ticket } = await open([uploaded('screen.png')]);
      const attachmentId = ticket!.attachments[0].id;
      jest.spyOn(storage, 'resolveReadUrl').mockResolvedValue({
        url: 'https://signed',
        expiresAt: new Date(Date.now() + 840_000),
      });
      const stranger = memberContext(
        { id: faker.string.uuid(), organizationId: faker.string.uuid() },
        ['ticket.read.all', 'ticket.message.moderate'],
      );

      await expect(
        messages.downloadAttachment({ attachmentId }, requester()),
      ).resolves.toMatchObject({ downloadUrl: 'https://signed' });
      await expectRpc(
        messages.downloadAttachment({ attachmentId }, stranger),
        status.NOT_FOUND,
      );
      await expectRpc(
        messages.deleteAttachment({ attachmentId }, stranger),
        status.NOT_FOUND,
      );

      await messages.deleteAttachment(
        { attachmentId },
        agent(['ticket.message.moderate']),
      );
      expect(await fx.prisma.messageAttachment.count()).toBe(0);
    });
  });

  describe('who may delete them', () => {
    const remaining = (ticketId: string) =>
      fx.prisma.messageAttachment.count({ where: { ticketId } });
    /** Moves the ticket's creation back, so its window has closed. */
    const age = (ticketId: string, minutes: number) =>
      fx.prisma.ticket.update({
        where: { id: ticketId },
        data: { createdAt: new Date(Date.now() - minutes * 60_000) },
      });

    it('**the author who raised it deletes inside the window**, and the ticket says until when', async () => {
      const { ticket } = await open([uploaded('screen.png')]);
      expect(ticket?.openingFilesDeletableUntil).toBeDefined();

      await messages.deleteAttachment(
        { attachmentId: ticket!.attachments[0].id },
        requester(),
      );

      expect(await remaining(ticket!.id)).toBe(0);
    });

    it('**after the window, the author is refused**, and the ticket no longer offers it', async () => {
      const { ticket } = await open([uploaded('screen.png')]);
      await age(ticket!.id, 16);

      await expectRpc(
        messages.deleteAttachment(
          { attachmentId: ticket!.attachments[0].id },
          requester(),
        ),
        status.PERMISSION_DENIED,
      );
      const read = await tickets.getTicket({ id: ticket!.id }, requester());
      expect(read.openingFilesDeletableUntil).toBeUndefined();
    });

    it('**an agent-raised ticket’s author is refused**: the agent uploaded them', async () => {
      // auth-service is a peer, not running here: the requester exists.
      jest
        .spyOn(fx.moduleRef.get(AuthReferenceService), 'assertUserExists')
        .mockResolvedValue(undefined);
      const agentRaised = await tickets.createTicket(
        {
          title: 'Raised for Priya',
          description: 'She called about it.',
          priority: TicketPriority.TICKET_PRIORITY_UNSPECIFIED,
          source: TicketSource.TICKET_SOURCE_WEB,
          authorId: tenant.userId,
          attachments: [uploaded('call-notes.png')],
        },
        agent(),
      );
      const ticket = agentRaised.ticket!;
      expect(ticket.authorId).toBe(tenant.userId);

      await expectRpc(
        messages.deleteAttachment(
          { attachmentId: ticket.attachments[0].id },
          requester(),
        ),
        status.PERMISSION_DENIED,
      );
      expect(ticket.openingFilesDeletableUntil).toBeUndefined();
    });

    it('**an emailed ticket’s author deletes inside the window**: the routed sender raised it', async () => {
      const { ticket } = await open([uploaded('screen.png')], {
        source: TicketSource.TICKET_SOURCE_EMAIL,
        inboundMessageId: '<deletable@mail.test>',
      });

      await messages.deleteAttachment(
        { attachmentId: ticket!.attachments[0].id },
        requester(),
      );

      expect(await remaining(ticket!.id)).toBe(0);
    });

    it('a ticket from before `raised_by_id` (NULL): moderators only', async () => {
      const { ticket } = await open([uploaded('screen.png')]);
      await fx.prisma.ticket.update({
        where: { id: ticket!.id },
        data: { raisedById: null },
      });

      await expectRpc(
        messages.deleteAttachment(
          { attachmentId: ticket!.attachments[0].id },
          requester(),
        ),
        status.PERMISSION_DENIED,
      );
      await messages.deleteAttachment(
        { attachmentId: ticket!.attachments[0].id },
        agent(['ticket.message.moderate']),
      );
      expect(await remaining(ticket!.id)).toBe(0);
    });
  });

  describe('the AI reads them', () => {
    it('**the first answer sends the opening’s files**', async () => {
      const { ticket } = await open([uploaded('screen.png')]);

      await messages.answerOpening({ ticketId: ticket!.id }, requester());
      await draftRequested();

      expect(partsSent()).toEqual([
        expect.objectContaining({ fileName: 'screen.png', data: PNG }),
      ]);
    });

    it('**Classify reads them**', async () => {
      const { ticket } = await open([uploaded('screen.png')]);
      jest
        .spyOn(fx.moduleRef.get(AuthReferenceService), 'listDepartments')
        .mockResolvedValue([]);
      const classify = jest.spyOn(rag, 'classifyTicket').mockResolvedValue({
        priority: 'HIGH',
        departmentId: '',
        confidence: 0.9,
        reasoning: 'From the screenshot',
      } as never);

      await ai.classifyTicket({ ticketId: ticket!.id }, agent());

      expect(JSON.stringify(classify.mock.calls[0])).toContain('screen.png');
    });

    it('**once a user message exists, a draft reads that, not the opening**', async () => {
      const { ticket } = await open([uploaded('screen.png')]);
      await createMessage(fx.prisma, ticket!.id, { senderId: tenant.userId });

      const { parts } = await aiAttachments.forLastUserMessage(
        ticket!.id,
        requester(),
        { includeNotes: true },
      );

      expect(parts).toEqual([]);
    });

    it('**a refused first answer keeps the opening’s files out of the next draft**', async () => {
      const { ticket } = await open([uploaded('injection.png')]);
      generateReplyDraft.mockRejectedValueOnce(
        new RpcException({
          code: status.FAILED_PRECONDITION,
          message:
            '[http:422] This message was refused and no draft was produced',
        }),
      );

      await messages.answerOpening({ ticketId: ticket!.id }, requester());
      await draftRequested();
      let flagged = false;
      for (let tries = 0; tries < 50 && !flagged; tries++) {
        flagged = (
          await fx.prisma.ticket.findUniqueOrThrow({
            where: { id: ticket!.id },
          })
        ).openingExcludedFromAiContext;
        if (!flagged) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(flagged).toBe(true);

      await ai.generateDraft(
        { ticketId: ticket!.id, instruction: undefined },
        agent(),
      );

      expect(partsSent(1)).toEqual([]);
    });
  });

  describe('a refused opening’s description (known gap 70)', () => {
    const DESCRIPTION = 'It crashes on this screen, see the screenshot.';

    /** The ticket, with its opening refused as `markRefused` records it. */
    const refusedOpening = async () => {
      const { ticket } = await open([]);
      await fx.prisma.ticket.update({
        where: { id: ticket!.id },
        data: { openingExcludedFromAiContext: true },
      });
      return ticket!;
    };

    /** The transcript the n-th draft request carried (the second argument). */
    const transcriptSent = (call = 0) =>
      generateReplyDraft.mock.calls[call][1] as Array<{ content: string }>;

    it('**the next answer leads with the neutral line, never the description**', async () => {
      const ticket = await refusedOpening();

      await messages.answerOpening({ ticketId: ticket.id }, requester());
      await draftRequested();

      expect(transcriptSent()[0].content).toBe(OPENING_WITHHELD);
      expect(JSON.stringify(transcriptSent())).not.toContain(DESCRIPTION);
    });

    it('an unrefused ticket still leads with its description', async () => {
      const { ticket } = await open([]);

      await messages.answerOpening({ ticketId: ticket!.id }, requester());
      await draftRequested();

      expect(transcriptSent()[0].content).toBe(DESCRIPTION);
    });

    it('**Classify reads the title and the neutral line**', async () => {
      const ticket = await refusedOpening();
      jest
        .spyOn(fx.moduleRef.get(AuthReferenceService), 'listDepartments')
        .mockResolvedValue([]);
      const classify = jest.spyOn(rag, 'classifyTicket').mockResolvedValue({
        priority: 'HIGH',
        departmentId: '',
        confidence: 0.9,
        reasoning: '',
      } as never);

      await ai.classifyTicket({ ticketId: ticket.id }, agent());

      expect(classify.mock.calls[0].slice(1, 3)).toEqual([
        'The app crashes',
        OPENING_WITHHELD,
      ]);
    });

    it('drafts and summaries never carry the description, refused or not', async () => {
      const summarize = jest.spyOn(rag, 'generateSummary').mockResolvedValue({
        summaryText: 'A crash.',
        suggestedAction: '',
        confidenceScore: 0.5,
        modelName: 'model',
        generationId: 'gen-summary',
      });
      const refused = await refusedOpening();
      const { ticket: plain } = await open([]);

      for (const ticketId of [refused.id, plain!.id]) {
        await ai.generateDraft({ ticketId, instruction: undefined }, agent());
        await ai.generateSummary({ ticketId }, agent());
      }

      for (const call of [
        ...generateReplyDraft.mock.calls,
        ...summarize.mock.calls,
      ]) {
        expect(JSON.stringify(call[1])).not.toContain(DESCRIPTION);
        expect(JSON.stringify(call[1])).not.toContain(OPENING_WITHHELD);
      }
    });
  });

  describe('a retried create (one question, one ticket)', () => {
    /**
     * Confirms as storage-service does: a path's pending record is consumed by
     * its first confirm, so a second confirm of it is NOT_FOUND. With `gate`,
     * every confirm waits for it: the first create is still in its confirms.
     */
    const confirmOnce = (gate?: Promise<void>) => {
      const consumed = new Set<string>();
      confirmUpload.mockImplementation(async (objectPath: string) => {
        await gate;
        if (consumed.has(objectPath)) {
          throw new RpcException({
            code: status.NOT_FOUND,
            message: 'No pending upload for that object path',
          });
        }
        consumed.add(objectPath);
        return {
          objectPath: objectPath.replace('/pending/', '/'),
          sizeBytes: PNG.length,
          contentType: 'image/png',
        };
      });
    };
    const files = () => [uploaded('one.png'), uploaded('two.png')];
    const asked = (clientRequestId: string, sent: ReturnType<typeof files>) =>
      open(sent, { clientRequestId });
    const ticketCount = () =>
      fx.prisma.ticket.count({
        where: { organizationId: tenant.organizationId },
      });

    it('**a retry while the first is still confirming its files waits, and returns the first ticket with them**', async () => {
      let release!: () => void;
      confirmOnce(new Promise<void>((resolve) => (release = resolve)));
      const id = faker.string.uuid();
      const sent = files();

      const first = asked(id, sent);
      while (confirmUpload.mock.calls.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      let retried = false;
      const retry = asked(id, sent).finally(() => (retried = true));
      await new Promise((resolve) => setTimeout(resolve, 600));
      // Still waiting on the first: it has not made a ticket of its own.
      expect(retried).toBe(false);
      release();

      const [made, again] = await Promise.all([first, retry]);
      expect(again.ticket?.id).toBe(made.ticket?.id);
      expect(again.ticket?.attachments.map((file) => file.fileName)).toEqual([
        'one.png',
        'two.png',
      ]);
      expect(again.skippedAttachments).toEqual([]);
      expect(await ticketCount()).toBe(1);
      // The retry confirmed nothing: every confirm was the first create's.
      expect(confirmUpload).toHaveBeenCalledTimes(2);
    });

    it('**a retry after the commit returns that ticket at once, files and all, confirming nothing**', async () => {
      confirmOnce();
      const id = faker.string.uuid();
      const sent = files();
      const made = await asked(id, sent);
      confirmUpload.mockClear();

      const again = await asked(id, sent);

      expect(again.ticket?.id).toBe(made.ticket?.id);
      expect(again.ticket?.attachments).toHaveLength(2);
      expect(confirmUpload).not.toHaveBeenCalled();
      expect(await ticketCount()).toBe(1);
    });

    it('**two at once make one ticket, with its files**', async () => {
      confirmOnce();
      const id = faker.string.uuid();
      const sent = files();

      const [one, other] = await Promise.all([
        asked(id, sent),
        asked(id, sent),
      ]);

      expect(other.ticket?.id).toBe(one.ticket?.id);
      expect(one.ticket?.attachments).toHaveLength(2);
      expect(await ticketCount()).toBe(1);
    });

    it('**a claim whose create died is taken over**: the retry makes the ticket', async () => {
      confirmOnce();
      const id = faker.string.uuid();
      await fx.prisma.ticketCreateClaim.create({
        data: {
          organizationId: tenant.organizationId,
          authorId: tenant.userId,
          clientRequestId: id,
          claimedAt: new Date(Date.now() - CREATE_CLAIM_STALE_MS - 1_000),
        },
      });

      const made = await asked(id, files());

      expect(made.ticket?.attachments).toHaveLength(2);
      const claim = await fx.prisma.ticketCreateClaim.findFirstOrThrow({
        where: { clientRequestId: id },
      });
      expect(claim.ticketId).toBe(made.ticket?.id);
    });

    it('**a question still being sent past the wait answers ABORTED**, and makes no ticket', async () => {
      const id = faker.string.uuid();
      await fx.prisma.ticketCreateClaim.create({
        data: {
          organizationId: tenant.organizationId,
          authorId: tenant.userId,
          clientRequestId: id,
        },
      });

      await expectRpc(asked(id, files()), status.ABORTED);
      expect(await ticketCount()).toBe(0);
      expect(confirmUpload).not.toHaveBeenCalled();
    }, 15_000);

    it('**a client id that is no UUID is refused**, and makes no ticket', async () => {
      await expectRpc(asked('question-1', files()), status.INVALID_ARGUMENT);
      expect(await ticketCount()).toBe(0);
    });

    it('**a takeover is of its own claim only**: another tenant’s, person’s or question’s stays as it was', async () => {
      confirmOnce();
      const id = faker.string.uuid();
      const stale = new Date(Date.now() - CREATE_CLAIM_STALE_MS - 1_000);
      const own = {
        organizationId: tenant.organizationId,
        authorId: tenant.userId,
        clientRequestId: id,
      };
      const others = [
        { ...own, organizationId: faker.string.uuid() },
        { ...own, authorId: faker.string.uuid() },
        { ...own, clientRequestId: faker.string.uuid() },
      ];
      await fx.prisma.ticketCreateClaim.createMany({
        data: [own, ...others].map((key) => ({ ...key, claimedAt: stale })),
      });

      const made = await asked(id, files());

      const claimOf = (key: ClaimKey) =>
        fx.prisma.ticketCreateClaim.findUniqueOrThrow({
          where: { organizationId_authorId_clientRequestId: key },
        });
      const taken = await claimOf(own);
      expect(taken.ticketId).toBe(made.ticket?.id);
      // Fresh again, so a third try doesn't find it stale too.
      expect(taken.claimedAt.getTime()).toBeGreaterThan(stale.getTime());
      for (const key of others) {
        const { ticketId, claimedAt } = await claimOf(key);
        expect({ ticketId, claimedAt }).toEqual({
          ticketId: null,
          claimedAt: stale,
        });
      }
    });

    it('**a create whose claim was taken over and finished answers with that ticket**, and keeps none of its own', async () => {
      const { ticket: winner } = await open([]);
      let release!: () => void;
      confirmOnce(new Promise<void>((resolve) => (release = resolve)));
      const id = faker.string.uuid();

      const slow = asked(id, files());
      while (confirmUpload.mock.calls.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await fx.prisma.ticketCreateClaim.updateMany({
        where: { clientRequestId: id },
        data: { ticketId: winner!.id },
      });
      release();

      expect((await slow).ticket?.id).toBe(winner!.id);
      expect(await ticketCount()).toBe(1);
      const claim = await fx.prisma.ticketCreateClaim.findFirstOrThrow({
        where: { clientRequestId: id },
      });
      expect(claim.ticketId).toBe(winner!.id);
    });

    describe('a claim that changes between the insert and the read', () => {
      const setup = () => {
        const db = fx.moduleRef.get(PrismaService).scoped({
          sub: tenant.userId,
          organizationId: tenant.organizationId,
        } as never);
        const key = {
          organizationId: tenant.organizationId,
          authorId: tenant.userId,
          clientRequestId: faker.string.uuid(),
        };
        /** The real client, but for the first insert or read. */
        const first = (over: { inserted?: object; read?: object }) => {
          const claims = db.ticketCreateClaim;
          const createMany = jest.fn((args) => claims.createMany(args));
          const findUnique = jest.fn((args) => claims.findUnique(args));
          if (over.inserted)
            createMany.mockResolvedValueOnce(over.inserted as never);
          if (over.read) findUnique.mockResolvedValueOnce(over.read as never);
          return {
            ticketCreateClaim: { createMany, findUnique },
            $executeRaw: db.$executeRaw.bind(db),
          } as never;
        };
        return { key, first };
      };

      it('**swept: the insert is tried again**, and the claim is this create’s', async () => {
        const { key, first } = setup();

        await expect(
          takeClaim(first({ inserted: { count: 0 } }), key),
        ).resolves.toEqual({ mine: true });
      });

      it('**finished: it is not taken over**, however old, and its ticket is the answer', async () => {
        const { key, first } = setup();
        const ticketId = faker.string.uuid();
        await fx.prisma.ticketCreateClaim.create({
          data: {
            ...key,
            ticketId,
            claimedAt: new Date(Date.now() - CREATE_CLAIM_STALE_MS - 1_000),
          },
        });

        await expect(
          takeClaim(first({ read: { ticketId: null } }), key),
        ).resolves.toEqual({ mine: false, ticketId });
      });
    });

    it('**the sweep deletes claims a day old and keeps a recent one**', async () => {
      const claim = (clientRequestId: string, claimedAt: Date) =>
        fx.prisma.ticketCreateClaim.create({
          data: {
            organizationId: tenant.organizationId,
            authorId: tenant.userId,
            clientRequestId,
            claimedAt,
          },
        });
      const old = faker.string.uuid();
      const recent = faker.string.uuid();
      await claim(old, new Date(Date.now() - 25 * 60 * 60 * 1000));
      await claim(recent, new Date());

      const swept = await sweepClaims(
        fx.moduleRef.get(PrismaService).unscoped('cross-tenant job'),
      );

      expect(swept).toBe(1);
      const left = await fx.prisma.ticketCreateClaim.findMany({
        select: { clientRequestId: true },
      });
      expect(left.map((row) => row.clientRequestId)).toEqual([recent]);
    });
  });

  describe('a file confirmed at upload', () => {
    let binder: AttachmentBinder;
    beforeEach(() => {
      binder = fx.moduleRef.get(AttachmentBinder);
      // As storage-service does: only a `pending/` path confirms, once. Its
      // refusal arrives as a gRPC client's does, a status `code` on an Error,
      // never an RpcException.
      const consumed = new Set<string>();
      confirmUpload.mockImplementation((objectPath: string) => {
        if (!objectPath.includes('/pending/') || consumed.has(objectPath)) {
          return Promise.reject(
            refusal(status.NOT_FOUND, 'No pending upload for that object path'),
          );
        }
        consumed.add(objectPath);
        return Promise.resolve({
          objectPath: objectPath.replace('/pending/', '/'),
          sizeBytes: PNG.length,
          contentType: 'image/png',
        });
      });
    });
    /** A refusal as the gRPC client raises it: `code`, `details`, a message. */
    const refusal = (code: status, details: string) =>
      Object.assign(new Error(`${code} ${status[code]}: ${details}`), {
        code,
        details,
      });

    it('**storage’s refusal keeps its status**: a type mismatch is INVALID_ARGUMENT, and no file is kept', async () => {
      const file = uploaded('quote.png');
      confirmUpload.mockRejectedValueOnce(
        refusal(
          status.INVALID_ARGUMENT,
          'File content does not match its declared type',
        ),
      );

      await expect(
        binder.confirmUpload(file.objectPath, requester()),
      ).rejects.toMatchObject({
        error: {
          code: status.INVALID_ARGUMENT,
          message: 'File content does not match its declared type!',
        },
      });
      expect(await held()).toBe(0);
    });

    it('**an upload that isn’t there stays NOT_FOUND**', async () => {
      const file = uploaded('screen.png');
      await binder.confirmUpload(file.objectPath, requester());
      await fx.prisma.confirmedAttachment.deleteMany();

      // Its pending record was consumed by the first confirm.
      await expectRpc(
        binder.confirmUpload(file.objectPath, requester()),
        status.NOT_FOUND,
      );
    });

    /** Uploads and confirms a file, as the client does when its PUT ends. */
    const confirmedEarly = async (fileName: string) => {
      const file = uploaded(fileName);
      const answer = await binder.confirmUpload(file.objectPath, requester());
      return { fileName, objectPath: answer.objectPath };
    };
    const held = () => fx.prisma.confirmedAttachment.count();

    it('**is confirmed once, at upload**: checked, moved, and kept until a write sends it', async () => {
      const file = uploaded('screen.png');

      const answer = await binder.confirmUpload(file.objectPath, requester());

      expect(confirmUpload).toHaveBeenCalledWith(
        file.objectPath,
        expect.anything(),
      );
      expect(answer).toEqual({
        objectPath: file.objectPath.replace('/pending/', '/'),
        sizeBytes: PNG.length,
        contentType: 'image/png',
      });
      expect(await held()).toBe(1);
    });

    it('**a document’s text is read at upload**, and the write carries it', async () => {
      const docx =
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      confirmUpload.mockResolvedValueOnce({
        objectPath: `organizations/${tenant.organizationId}/ticket-openings/${tenant.userId}/notes.docx`,
        sizeBytes: 4096,
        contentType: docx,
      });
      const extract = jest
        .spyOn(fx.moduleRef.get(AttachmentExtractorClient), 'extract')
        .mockResolvedValue('# The steps I took');

      const sent = await confirmedEarly('notes.docx');
      expect(extract).toHaveBeenCalledTimes(1);
      const { ticket } = await open([sent]);

      expect(extract).toHaveBeenCalledTimes(1);
      const row = await fx.prisma.messageAttachment.findFirstOrThrow({
        where: { ticketId: ticket?.id },
      });
      expect(row.extractedText).toBe('# The steps I took');
    });

    it('**asked again for the same upload** (its answer lost), it answers the same file', async () => {
      const file = uploaded('screen.png');
      const first = await binder.confirmUpload(file.objectPath, requester());

      const again = await binder.confirmUpload(file.objectPath, requester());

      expect(again).toEqual(first);
      expect(confirmUpload).toHaveBeenCalledTimes(1);
      expect(await held()).toBe(1);
    });

    it('**a create binds it with no storage call**, and the kept row is gone', async () => {
      const sent = [
        await confirmedEarly('one.png'),
        await confirmedEarly('two.png'),
      ];
      confirmUpload.mockClear();

      const { ticket, skippedAttachments } = await open(sent);

      expect(confirmUpload).not.toHaveBeenCalled();
      expect(skippedAttachments).toEqual([]);
      expect(ticket?.attachments.map((file) => file.fileUrl)).toEqual(
        sent.map((file) => file.objectPath),
      );
      expect(await held()).toBe(0);
    });

    it('**a message binds it the same way**', async () => {
      const { ticket } = await open([]);
      const sent = await confirmedEarly('log.png');
      confirmUpload.mockClear();

      const { message } = await messages.createMessage(
        {
          ticketId: ticket!.id,
          content: 'And here is the log',
          isInternalNote: false,
          invokeAi: false,
          attachments: [sent],
        },
        requester(),
      );

      expect(confirmUpload).not.toHaveBeenCalled();
      expect(message?.attachments.map((file) => file.fileUrl)).toEqual([
        sent.objectPath,
      ]);
      expect(await held()).toBe(0);
    });

    it('**a file joins one write**: sent again, the second write skips it', async () => {
      const sent = await confirmedEarly('one.png');
      await open([sent]);

      const { ticket, skippedAttachments } = await open([sent]);

      expect(skippedAttachments).toEqual(['one.png']);
      expect(ticket?.attachments).toEqual([]);
    });

    it('**two writes at once with one file: exactly one has it**', async () => {
      const sent = await confirmedEarly('one.png');

      const results = await Promise.allSettled([open([sent]), open([sent])]);

      // The other write either read the row and lost the consume (refused,
      // rolled back), or read after it was consumed (and skipped the file).
      // Both are right; what can't happen is two writes holding it.
      expect(
        await fx.prisma.messageAttachment.count({
          where: { fileUrl: sent.objectPath },
        }),
      ).toBe(1);
      for (const result of results) {
        if (result.status === 'rejected') {
          expect((result.reason as RpcException).getError()).toMatchObject({
            code: status.FAILED_PRECONDITION,
          });
        }
      }
      expect(results.some((result) => result.status === 'fulfilled')).toBe(
        true,
      );
      expect(await held()).toBe(0);
    });

    it('**both writes having read the file, the consume decides**: one has it, the other rolls back', async () => {
      const sent = await confirmedEarly('one.png');
      // Each write waits, after reading the confirmed row, until both have:
      // the interleaving where only the consume's count can keep the file in
      // one write.
      const original = binder.confirmNewAttachments.bind(binder);
      let arrived = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => (release = resolve));
      jest
        .spyOn(binder, 'confirmNewAttachments')
        .mockImplementation(async (...args) => {
          const bound = await original(...args);
          if ((arrived += 1) === 2) release();
          await both;
          return bound;
        });

      const results = await Promise.allSettled([open([sent]), open([sent])]);

      expect(results.map((result) => result.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const refused = results.find((result) => result.status === 'rejected');
      expect(
        ((refused as PromiseRejectedResult).reason as RpcException).getError(),
      ).toMatchObject({
        code: status.FAILED_PRECONDITION,
        message: 'A file was already sent with another message',
      });
      expect(await fx.prisma.ticket.count()).toBe(1);
      expect(
        await fx.prisma.messageAttachment.count({
          where: { fileUrl: sent.objectPath },
        }),
      ).toBe(1);
    });

    it('**someone else’s confirmed file is not bound** for the caller', async () => {
      const theirs = uploaded('theirs.png');
      const someoneElse = memberContext({
        id: tenant.agentId,
        organizationId: tenant.organizationId,
      });
      const answer = await binder.confirmUpload(theirs.objectPath, someoneElse);

      const { ticket, skippedAttachments } = await open([
        { fileName: 'theirs.png', objectPath: answer.objectPath },
      ]);

      expect(skippedAttachments).toEqual(['theirs.png']);
      expect(ticket?.attachments).toEqual([]);
      expect(await held()).toBe(1);
    });

    describe('the sweep', () => {
      const sweep = () =>
        sweepConfirmed(
          fx.moduleRef.get(PrismaService).unscoped('cross-tenant job'),
          storage,
          { error: () => undefined },
        );
      const age = (objectPath: string) =>
        fx.prisma.confirmedAttachment.update({
          where: { objectPath },
          data: { confirmedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
        });
      /** Storage as it answers: every path asked is gone, unless `failing`. */
      const deleteObjects = (failing: string[] = []) =>
        jest
          .spyOn(storage, 'deleteObjects')
          .mockImplementation((paths: string[]) =>
            Promise.resolve(new Set(paths.filter((p) => !failing.includes(p)))),
          );

      it('**deletes a day-old unsent file**, object then row, asking as its tenant, and leaves a recent one alone', async () => {
        const remove = deleteObjects();
        const old = await confirmedEarly('old.png');
        const recent = await confirmedEarly('recent.png');
        await age(old.objectPath);

        await expect(sweep()).resolves.toEqual({ deleted: 1, waiting: 0 });

        expect(remove).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledWith(
          [old.objectPath],
          expect.objectContaining({
            organizationId: tenant.organizationId,
            isSystem: true,
          }),
        );
        const left = await fx.prisma.confirmedAttachment.findMany();
        expect(left.map((row) => [row.objectPath, row.sweptAt])).toEqual([
          [recent.objectPath, null],
        ]);
      });

      it('**a failed delete keeps its row**, claimed, and the next run retries it', async () => {
        const old = await confirmedEarly('old.png');
        await age(old.objectPath);
        deleteObjects([old.objectPath]);

        await expect(sweep()).resolves.toEqual({ deleted: 0, waiting: 1 });
        const kept = await fx.prisma.confirmedAttachment.findUniqueOrThrow({
          where: { objectPath: old.objectPath },
        });
        expect(kept.sweptAt).not.toBeNull();

        const retry = deleteObjects();
        await expect(sweep()).resolves.toEqual({ deleted: 1, waiting: 0 });
        expect(retry).toHaveBeenCalledWith([old.objectPath], expect.anything());
        expect(await held()).toBe(0);
      });

      it('**storage unreachable keeps every row** for the next run', async () => {
        const old = await confirmedEarly('old.png');
        await age(old.objectPath);
        jest
          .spyOn(storage, 'deleteObjects')
          .mockRejectedValue(new Error('UNAVAILABLE'));

        await expect(sweep()).resolves.toEqual({ deleted: 0, waiting: 1 });
        expect(await held()).toBe(1);
      });

      it('**a claimed file is not bound**: the write skips it', async () => {
        const old = await confirmedEarly('old.png');
        await age(old.objectPath);
        deleteObjects([old.objectPath]);
        await sweep();

        const { ticket, skippedAttachments } = await open([old]);

        expect(skippedAttachments).toEqual(['old.png']);
        expect(ticket?.attachments).toEqual([]);
      });

      it('**claimed after the write read it**, the write rolls back rather than bind a file being deleted', async () => {
        const sent = await confirmedEarly('one.png');
        const original = binder.confirmNewAttachments.bind(binder);
        jest
          .spyOn(binder, 'confirmNewAttachments')
          .mockImplementation(async (...args) => {
            const bound = await original(...args);
            await fx.prisma.confirmedAttachment.update({
              where: { objectPath: sent.objectPath },
              data: { sweptAt: new Date() },
            });
            return bound;
          });

        await expectRpc(open([sent]), status.FAILED_PRECONDITION);
        expect(await fx.prisma.ticket.count()).toBe(0);
        expect(await held()).toBe(1);
      });
    });
  });
});
