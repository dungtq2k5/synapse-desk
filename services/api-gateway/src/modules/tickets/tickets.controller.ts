import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequestContext } from '@synapsedesk/contracts';
import { Throttle } from '@nestjs/throttler';
import {
  AI_THROTTLER_TIER,
  ROUTE_THROTTLE,
} from '../../common/config/throttler.config';
import { ExportResponseDto } from '../analytics/dto/rest/analytics-response.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { PaginationResponseDto } from '../../common/dto/rest/pagination-response.dto';
import { TicketsService } from './tickets.service';
import { AssignmentsService } from './assignments.service';
import { AiService } from './ai.service';
import { MessagesService } from './messages.service';
import {
  ConfirmAttachmentUploadDto,
  UploadAttachmentDto,
} from './dto/rest/message.dto';
import {
  ConfirmedUploadResponseDto,
  PresignAttachmentResponseDto,
} from './dto/rest/message-response.dto';
import {
  BulkTicketPriorityDto,
  BulkTicketStatusDto,
  MarkTicketReadDto,
  TicketStatusActionDto,
  ChangeTicketStatusDto,
  CreateTicketDto,
  ListTicketsQueryDto,
  UpdateTicketDto,
  CreateTicketExportDto,
} from './dto/rest/ticket.dto';
import {
  BulkTicketPriorityResponseDto,
  MarkTicketReadResponseDto,
  TicketStatusChangeResponseDto,
  BulkTicketStatusResponseDto,
  CreateTicketResponseDto,
  TicketResponseDto,
} from './dto/rest/ticket-response.dto';
import {
  AssignTicketDto,
  AssignTicketToSelfDto,
} from './dto/rest/assignment.dto';
import { AssignmentResponseDto } from './dto/rest/assignment-response.dto';
import { SimilarTicketResponseDto } from './dto/rest/ai-response.dto';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AUTH_SCHEMES } from '../../common/config/swagger.config';
import {
  ApiFilterErrors,
  ApiWrappedResponse,
  Paginated,
} from '../../common/decorators/api-response.decorator';
import { TicketReferences } from './ticket-references.service';

/**
 * Tickets (`api-endpoints-plan.md - §2.1`).
 *
 * The tenant is never a parameter — it travels in the caller's verified context
 * — and neither is the caller's identity, which matters more here than in
 * Domain A: the service's visibility filter reads `sub` and `permissionCodes`
 * to decide whether this is "my tickets" or "the whole queue".
 *
 * **Reads are NOT gated on `ticket.read.all`.** An end user with no
 * permissions at all may list and open their own tickets — raising one is the
 * product's entry point, and requiring a grant to see the reply would make the
 * self-service flow unusable. The narrowing happens in ticket-service, which
 * returns only what the caller authored or is assigned. `ticket.read.all` is
 * what WIDENS that to the tenant queue.
 */
@ApiTags('Tickets')
@ApiCookieAuth(AUTH_SCHEMES.access)
@Controller('tickets')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class TicketsController {
  constructor(
    private readonly tickets: TicketsService,
    private readonly assignments: AssignmentsService,
    private readonly ai: AiService,
    private readonly messages: MessagesService,
    private readonly references: TicketReferences,
  ) {}

  @ApiOperation({ summary: 'Queue view' })
  @ApiWrappedResponse(Paginated(TicketResponseDto))
  @ApiFilterErrors(['401'])
  @Get()
  list(
    @CurrentUser() context: RequestContext,
    @Query() query: ListTicketsQueryDto,
  ): Promise<PaginationResponseDto<TicketResponseDto>> {
    // `includeDeleted` needs the module's MANAGE permission, not its read one.
    // Checked here rather than with a second `@RequirePermission` because that
    // decorator gates the whole ROUTE, and gating this route would deny every
    // end user their own ticket list.
    this.assertMayIncludeDeleted(context, query);

    return this.tickets
      .list(query, context)
      .then((page) => this.references.fillTicketPage(context, page));
  }

  /**
   * Declared BEFORE `@Get(':id')`.
   *
   * Nest matches routes in declaration order, and `:id` would swallow
   * `by-number/4211` — then `ParseUUIDPipe` would turn it into a 400 that looks
   * like a client bug. The same ordering hazard `/users/invitations` hit in
   * Domain A.
   */
  @ApiOperation({
    summary: 'Lookup by human-friendly ticket_number (e.g. #1042)',
  })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '404'])
  @Get('by-number/:ticketNumber')
  getByNumber(
    @CurrentUser() context: RequestContext,
    @Param('ticketNumber', ParseIntPipe) ticketNumber: number,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .getByNumber(ticketNumber, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  @ApiOperation({
    summary:
      'Full detail: ticket + author + current_assignee + current_department + status + ai_summaries + attachment counts',
  })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '404'])
  @Get(':id')
  get(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .get(id, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  @ApiOperation({ summary: 'Create' })
  @ApiWrappedResponse(CreateTicketResponseDto)
  @ApiFilterErrors(['400', '401', '403'])
  @Post()
  @RequirePermission('ticket.create')
  @ResponseMessage('Ticket created')
  create(
    @CurrentUser() context: RequestContext,
    @Body() dto: CreateTicketDto,
  ): Promise<CreateTicketResponseDto> {
    return this.tickets
      .create(dto, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  /**
   * Presigns a file for a ticket that doesn't exist yet: its opening, sent
   * with `POST /tickets` or `POST /chat/conversations` as `attachments`.
   *
   * The file is the caller's own until a create binds it, and only theirs can
   * bind it, so the caller is all there is to authorize: the tenant's size
   * limit is checked, and no ticket is loaded. 200, not 201: nothing exists
   * yet but permission to upload.
   */
  @ApiOperation({
    summary:
      "Presign a file for a new ticket's opening: { fileName, fileSizeBytes, mimeType } → { uploadUrl, objectPath, expiresAt }",
  })
  @ApiWrappedResponse(PresignAttachmentResponseDto)
  @ApiFilterErrors(['400', '401'])
  @Post('attachments/upload-url')
  @HttpCode(HttpStatus.OK)
  presignOpeningAttachment(
    @CurrentUser() context: RequestContext,
    @Body() dto: UploadAttachmentDto,
  ): Promise<PresignAttachmentResponseDto> {
    return this.messages.presignAttachment(undefined, undefined, dto, context);
  }

  /**
   * Confirms an upload the moment it finishes, before the write that sends it:
   * every storage check and the move out of `pending/` happen now, while the
   * person is still writing, and the returned `objectPath` is what the write
   * sends. For a ticket's opening and a message's file alike; storage checks
   * the upload is the caller's and of an attachment purpose.
   *
   * Asked again for the same upload, it answers the same file. 200: the
   * upload is confirmed, nothing new is created.
   */
  @ApiOperation({
    summary:
      'Confirm a finished upload before sending it: { objectPath } → { objectPath, sizeBytes, contentType }',
  })
  @ApiWrappedResponse(ConfirmedUploadResponseDto)
  @ApiFilterErrors(['400', '401', '404'])
  @Post('attachments/confirm')
  @HttpCode(HttpStatus.OK)
  confirmAttachmentUpload(
    @CurrentUser() context: RequestContext,
    @Body() dto: ConfirmAttachmentUploadDto,
  ): Promise<ConfirmedUploadResponseDto> {
    return this.messages.confirmAttachmentUpload(dto, context);
  }

  @ApiOperation({ summary: 'Update' })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Patch(':id')
  @RequirePermission('ticket.update')
  @ResponseMessage('Ticket updated')
  update(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTicketDto,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .update(id, dto, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  // ------------------------------------------------------------------------- The state machine. Five routes, one validator in the service.

  /**
   * Request a ticket export. **POST and `202`**, like every export here.
   *
   * **CSV only.** `xlsx` is not a permitted `StoragePurpose.EXPORT` type, and
   * adding it means a library, a content-signature entry and a streaming story
   * worse than CSV's — a spreadsheet opens a CSV.
   *
   * **Declared before `@Post(':id/status')`**, which would otherwise match
   * `export` as an id and turn this into a 400 from `ParseUUIDPipe` — the same
   * hazard `bulk/status` above carries, and the reason both sit here.
   *
   * The file contains what the CALLER can see, resolved when they ask: an
   * export is a read, and a read that ignores the boundary its list respects is
   * the widest possible leak of it.
   */
  @ApiOperation({ summary: 'Request a ticket export' })
  @ApiWrappedResponse(ExportResponseDto)
  @ApiFilterErrors(['400', '401', '403'])
  @Throttle({ [AI_THROTTLER_TIER]: ROUTE_THROTTLE.export })
  @Post('export')
  @RequirePermission('ticket.export')
  @HttpCode(HttpStatus.ACCEPTED)
  createExport(
    @CurrentUser() context: RequestContext,
    @Body() dto: CreateTicketExportDto,
  ): Promise<ExportResponseDto> {
    return this.tickets.createExport(dto, context);
  }

  /** Poll for the file. Another tenant's id answers 404, never 403. */
  @ApiOperation({ summary: 'Get a ticket export' })
  @ApiWrappedResponse(ExportResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Get('export/:id')
  @RequirePermission('ticket.export')
  getExport(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ExportResponseDto> {
    return this.tickets.getExport(id, context);
  }

  /**
   * Declared beside `bulk/status`, though it does not share its hazard: that
   * one collides because its second segment is literally `status`, and nothing
   * declares `@Post(':id/priority')` — §3 struck it as a duplicate of `PATCH
   * /tickets/:id`. Kept up here so the two bulk routes read together, and so
   * adding `:id/priority` back would not silently capture this one.
   *
   * No terminal-target problem here, and no `reason`: priority has no state
   * machine, so every value is reachable from every other and there is nothing
   * for a change to be justified against. That is also why there is no singular
   * `POST /tickets/:id/priority` — `PATCH /tickets/:id` already carries it.
   *
   * Partial success, always 200, same as `bulk/status`.
   */
  @ApiOperation({ summary: 'Bulk change priority' })
  @ApiWrappedResponse(BulkTicketPriorityResponseDto)
  @ApiFilterErrors(['400', '401', '403'])
  @Post('bulk/priority')
  @RequirePermission('ticket.update')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Bulk priority change processed')
  bulkChangePriority(
    @CurrentUser() context: RequestContext,
    @Body() dto: BulkTicketPriorityDto,
  ): Promise<BulkTicketPriorityResponseDto> {
    return this.tickets.bulkChangePriority(dto, context);
  }

  /**
   * Declared BEFORE every `:id/...` route.
   *
   * `@Post(':id/status')` matches `bulk/status` — `bulk` is a perfectly good
   * `:id` as far as the router is concerned — and `ParseUUIDPipe` then turns it
   * into a 400 that reads as a malformed request rather than a routing
   * mistake. Same hazard as `by-number` above, and it was made here first.
   *
   * `RESOLVED` and `CLOSED` are refused for the whole request, exactly as on
   * `POST /:id/status` and for the same reason — this is `ticket.update`, and
   * closing fifty tickets is fifty times the right it lacks.
   *
   * Partial success, always 200.
   *
   * Never a 207 or a 4xx when some ids fail: the operation itself succeeded —
   * it processed every id and is reporting what happened to each. A status code
   * cannot express "3 of 4", so the BODY does, and a client reads `failed[]`
   * rather than branching on the status.
   */
  @ApiOperation({ summary: 'Bulk change status (non-terminal targets)' })
  @ApiWrappedResponse(BulkTicketStatusResponseDto)
  @ApiFilterErrors(['400', '401', '403'])
  @Post('bulk/status')
  @RequirePermission('ticket.update')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Bulk status change processed')
  bulkChangeStatus(
    @CurrentUser() context: RequestContext,
    @Body() dto: BulkTicketStatusDto,
  ): Promise<BulkTicketStatusResponseDto> {
    return this.tickets.bulkChangeStatus(dto, context);
  }

  /**
   * The non-terminal transitions. `RESOLVED` and `CLOSED` are refused here.
   *
   * They carry `ticket.resolve` on `/resolve` and `/close`, and this route
   * carries `ticket.update` — so accepting them here would be a way around the
   * stronger right for anyone holding the weaker one. ticket-service refuses
   * them (400, naming the route to use) rather than this route resolving a
   * permission per target, which would leave the decorator below describing
   * something other than what the route does.
   */
  @ApiOperation({ summary: 'Change status (non-terminal targets)' })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/status')
  @RequirePermission('ticket.update')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket status changed')
  changeStatus(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeTicketStatusDto,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .changeStatus(id, dto, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  // The status transitions below are SEPARATE routes rather than one route with
  // a status body, so each carries its own permission: escalating and resolving
  // are different rights, and a single `ticket.update` gate would grant both to
  // anyone who could rename a ticket.

  /**
   * NOT permission-gated, and that is a correction rather than an omission.
   *
   * api-endpoints-plan §2.1 marks escalation `USER` on both this route and its
   * `/chat` alias, because "one-click hand-off to a human" is the self-service
   * product's core affordance — a customer who needs a person cannot be made to
   * wait for an administrator to grant them the right to ask for one.
   *
   * The real bound is the visibility filter, which is stronger than a
   * permission would be here: you can only escalate a ticket you can already
   * see, which for an end user means their own. `ticket.escalate` remains in
   * the catalog for a future agent-facing escalation flow that acts on
   * SOMEBODY ELSE'S ticket; this route is not that.
   */
  @ApiOperation({ summary: 'Escalate' })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '404'])
  @Post(':id/escalate')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket escalated')
  escalate(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TicketStatusActionDto,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .escalate(id, dto, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  @ApiOperation({ summary: 'Resolve' })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/resolve')
  @RequirePermission('ticket.resolve')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket resolved')
  resolve(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TicketStatusActionDto,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .resolve(id, dto, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  @ApiOperation({ summary: 'Reopen' })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/reopen')
  @RequirePermission('ticket.update')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket reopened')
  reopen(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TicketStatusActionDto,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .reopen(id, dto, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  @ApiOperation({ summary: 'Close' })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/close')
  @RequirePermission('ticket.resolve')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket closed')
  close(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TicketStatusActionDto,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .close(id, dto, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  /**
   * Past tickets resembling this one — an agent co-pilot affordance.
   *
   * `ticket.read.all` rather than `ticket.ai.use`: the RESULTS are other
   * people's tickets, so the permission that matters is the one governing who
   * may read the queue. Gating it on the AI grant instead would let someone
   * with a generation budget but no queue access read ticket titles they have
   * no business seeing.
   *
   * 503 today — rag-service is not started.
   */
  @ApiOperation({
    summary: 'Past resolved tickets with similar content — agent co-pilot',
  })
  @ApiWrappedResponse(SimilarTicketResponseDto, { isArray: true })
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Get(':id/similar')
  @RequirePermission('ticket.read.all')
  listSimilar(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<SimilarTicketResponseDto[]> {
    return this.ai.listSimilarTickets(id, context);
  }

  // -------------------------------------------------------------------------
  // Assignment. Three verbs, one write path in the service.
  // -------------------------------------------------------------------------

  /**
   * Assign OR reassign — the same endpoint.
   *
   * Not two routes, because which one a call IS depends on whether the ticket
   * currently has an assignee, and that is a fact the server holds. Asking the
   * client to know it would mean a client that guessed wrong got an error for
   * something it had no way to check without a prior read.
   */
  @ApiOperation({ summary: 'Assign' })
  @ApiWrappedResponse(AssignmentResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/assign')
  @RequirePermission('ticket.assign')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket assigned')
  assign(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignTicketDto,
  ): Promise<AssignmentResponseDto> {
    return this.assignments.assign(id, dto, context);
  }

  /**
   * The SAME operation as `assign`, behind a different permission.
   *
   * api-endpoints-plan §2.3b gives reassignment its own grant (`ticket.reassign`)
   * because taking work OFF an agent is a different call from handing out
   * unclaimed work. The service still decides assign-vs-reassign from the
   * ticket's state, so the two routes cannot disagree about what happened —
   * only about who is allowed to ask.
   */
  @ApiOperation({ summary: 'Reassign' })
  @ApiWrappedResponse(AssignmentResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/reassign')
  @RequirePermission('ticket.reassign')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket reassigned')
  reassign(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignTicketDto,
  ): Promise<AssignmentResponseDto> {
    return this.assignments.reassign(id, dto, context);
  }

  /**
   * `ticket.assign.self`, NOT `ticket.assign` — the whole reason this is a
   * separate route. Claiming work from a queue is something every agent does;
   * handing work to somebody else is a supervisor's right, and one permission
   * covering both would grant the second to everyone who needed the first.
   */
  @ApiOperation({ summary: 'Assign to self' })
  @ApiWrappedResponse(AssignmentResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/assign/self')
  @RequirePermission('ticket.assign.self')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket claimed')
  assignToSelf(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignTicketToSelfDto,
  ): Promise<AssignmentResponseDto> {
    return this.assignments.assignToSelf(id, dto, context);
  }

  @ApiOperation({ summary: 'Unassign' })
  @ApiWrappedResponse()
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Delete(':id/assign')
  @RequirePermission('ticket.assign')
  @HttpCode(HttpStatus.NO_CONTENT)
  unassign(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.assignments.unassign(id, context);
  }

  /**
   * Readable by anyone who can read the TICKET, with no extra permission.
   *
   * "Who is handling this and who had it before" is part of the ticket as far
   * as the person who raised it is concerned — the service applies the same
   * author-or-assignee filter it applies to the ticket itself, so this cannot
   * expose a history the caller could not already infer.
   */
  @ApiOperation({
    summary:
      'Assignment history: full lifecycle of who held ticket, when, which department, why',
  })
  @ApiWrappedResponse(AssignmentResponseDto, { isArray: true })
  @ApiFilterErrors(['400', '401', '404'])
  @Get(':id/assignments')
  listAssignments(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AssignmentResponseDto[]> {
    return this.assignments.list(id, context);
  }

  /**
   * Marks this thread read, for the unread badge on `GET /tickets`.
   *
   * **Send `readAt`** — the `createdAt` of the newest message you actually
   * rendered. Omitting it lets the server stamp its own clock, which marks read
   * every message that arrived between your render and this request: on a live
   * ticket with an agent typing, that is a message the user never saw. The
   * value is clamped to the server's clock, and the response says what was
   * stored.
   *
   * No permission beyond reading the ticket: it is a fact about what THIS
   * caller has seen, and there is no version of it that touches anyone else.
   */
  @ApiOperation({ summary: 'Mark the thread read up to a message' })
  @ApiWrappedResponse(MarkTicketReadResponseDto)
  @ApiFilterErrors(['400', '401', '404'])
  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Marked read')
  markRead(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkTicketReadDto,
  ): Promise<MarkTicketReadResponseDto> {
    return this.tickets.markRead(id, dto, context);
  }

  /**
   * The STATUS path this ticket took, oldest first.
   *
   * Status only, and that is the split worth knowing: reassignments have their
   * own history at `GET /tickets/:id/assignments`, carrying the department and
   * a `ReassignmentReason` this shape has no room for. One list with two shapes
   * would serve neither.
   *
   * **Not `audit_logs`.** That table has no `TICKET` resource type to filter
   * on, is at-most-once by design, and is read behind an admin permission —
   * while this row is readable by anyone who can read the ticket. A
   * `ticket_status_changes` row is ticket data by construction, scoped by the
   * same visibility filter as the ticket itself.
   *
   * **Reasons are agent-facing.** A caller without queue access sees every
   * transition and only the reasons they wrote themselves — the same rule
   * internal notes follow (ADR 0023), because an agent's justification for a
   * transition is written for other agents.
   *
   * Unpaginated, on the same bound `/assignments` accepts: the length is set by
   * agent action, not by anything the ticket's author can drive.
   */
  @ApiOperation({
    summary: 'Status history: every transition, who made it, and why',
  })
  @ApiWrappedResponse(TicketStatusChangeResponseDto, { isArray: true })
  @ApiFilterErrors(['400', '401', '404'])
  @Get(':id/history')
  listStatusChanges(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<TicketStatusChangeResponseDto[]> {
    return this.tickets.listStatusChanges(id, context);
  }

  // -------------------------------------------------------------------------

  @ApiOperation({ summary: 'Remove' })
  @ApiWrappedResponse()
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Delete(':id')
  @RequirePermission('ticket.delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.tickets.remove(id, context);
  }

  @ApiOperation({ summary: 'Restore' })
  @ApiWrappedResponse(TicketResponseDto)
  @ApiFilterErrors(['400', '401', '403', '404'])
  @Post(':id/restore')
  @RequirePermission('ticket.delete')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('Ticket restored')
  restore(
    @CurrentUser() context: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<TicketResponseDto> {
    return this.tickets
      .restore(id, context)
      .then((ticket) => this.references.fillTicket(context, ticket));
  }

  /**
   * The recycle bin is an ADMIN view.
   *
   * Refused rather than silently ignored: a client that asked for deleted rows
   * and got live ones would show an empty bin and conclude there was nothing to
   * restore.
   */
  private assertMayIncludeDeleted(
    context: RequestContext,
    query: ListTicketsQueryDto,
  ): void {
    if (!query.includeDeleted) return;
    if (context.permissionCodes.includes('ticket.delete')) return;

    throw new ForbiddenException(
      'Viewing deleted tickets requires the ticket.delete permission',
    );
  }
}
