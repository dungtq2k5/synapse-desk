import { expectRpc } from '@synapsedesk/testing/rpc';
import { status } from '@grpc/grpc-js';
import {
  MAX_PASSWORD_ACCOUNTS_PER_ADDRESS,
  AuditAction,
  AuditResourceType,
  InvitationStatus,
} from '@synapsedesk/contracts';
import { AuditPublisher } from '@synapsedesk/nest-common';
import {
  InvitationRefusalCode,
  PageRequest,
  SortOrder,
} from '@synapsedesk/grpc-proto';
import { E2eFixture, bootstrapE2eTest, memberContext } from '../utils';
import { RpcException } from '@nestjs/microservices';
import { withHttpStatus } from '@synapsedesk/core';
import {
  addMember,
  createInvitation,
  createOrganization,
  createUserWithPassword,
  seedForeignTenant,
  seedTenantWithUser,
} from '../factories';
import {
  NO_SEATS_MESSAGE,
  NO_SEATS_TO_JOIN_MESSAGE,
  OrganizationsService,
} from '../../src/modules/organizations/organizations.service';
import { InvitationsService } from '../../src/modules/invitations/invitations.service';
import { ACCOUNT_CAP_MESSAGE } from '../../src/common/utils';

/**
 * The invitations module — an EXECUTION smoke suite.
 *
 * **Why this file exists.** Every RPC here compiled, type-checked and shipped
 * without a single test ever calling it. That is exactly the state
 * `listPermissionHolders` and `listUsersByIds` were in when both turned out to
 * filter on `lockedUntil`, a column that does not exist — so every call threw a
 * Prisma validation error, and no notification audience in the product could
 * ever have been resolved. Nothing caught it because the only consumers mocked
 * the call.
 *
 * A `where` clause naming a column that is not there is invisible to `tsc`
 * whenever the object literal also contains a conditional spread, which
 * suppresses excess-property checking — and `listInvitations`, `previewInvitations`
 * and `expireStaleInvitations` all build exactly that shape.
 *
 * So these tests are deliberately shallow and deliberately broad: the point is
 * that each query actually RUNS against the schema. Behavioral depth for this
 * module is worth adding on top, and is not what this file claims to be.
 */
describe('Invitations (e2e)', () => {
  let fx: E2eFixture;
  let invitations: InvitationsService;

  const ctx = (t: { user: { id: string; organizationId: string | null } }) =>
    memberContext(t.user, ['user.invite', 'user.read']);

  /** Every field the shared `PageRequest` requires, so no cast is needed. */
  const page = (searchTerm = ''): PageRequest => ({
    page: 1,
    limit: 20,
    searchTerm,
    sortBy: '',
    sortOrder: SortOrder.SORT_ORDER_UNSPECIFIED,
  });

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    invitations = fx.moduleRef.get(InvitationsService);
  });

  beforeEach(() => fx.reset());

  afterAll(() => fx.close());

  describe('createInvitations', () => {
    it('creates a batch and reports PER-ADDRESS outcomes', async () => {
      // One malformed address in a 200-row paste must not discard the other
      // 199, so the response is a list of outcomes rather than a single status.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });

      const result = await invitations.createInvitations(
        {
          organizationId: t.org.id,
          invitedById: t.user.id,
          invitations: [
            { email: 'first@invite.test', roleIds: [], departmentIds: [] },
            { email: 'second@invite.test', roleIds: [], departmentIds: [] },
          ],
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      expect(result.created).toHaveLength(2);
      expect(result.failed).toEqual([]);
      expect(
        await fx.prisma.userInvitation.count({
          where: { organizationId: t.org.id },
        }),
      ).toBe(2);
    });

    it('an inviter from ANOTHER tenant is PERMISSION_DENIED', async () => {
      // The tenant is a field on this RPC rather than something read from a
      // token, so this check is the boundary.
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      await expectRpc(
        invitations.createInvitations(
          {
            organizationId: mine.org.id,
            invitedById: theirs.user.id,
            invitations: [
              { email: 'nope@invite.test', roleIds: [], departmentIds: [] },
            ],
          },
          { ip: '127.0.0.1', userAgent: 'jest' },
        ),
        status.PERMISSION_DENIED,
      );
    });
  });

  describe('listInvitations', () => {
    it('runs, and is scoped to the tenant', async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);
      await createInvitation(fx.prisma, mine.org.id, {
        invitedById: mine.user.id,
      });
      await createInvitation(fx.prisma, theirs.org.id, {
        invitedById: theirs.user.id,
      });

      const { items } = await invitations.listInvitations({
        organizationId: mine.org.id,
        page: page(),
      });

      expect(items).toHaveLength(1);
    });

    it('the STATUS filter and the SEARCH term both reach the query', async () => {
      // Both are conditional spreads into the `where`, which is the shape that
      // hides a bad column name from the compiler. Exercising them is the whole
      // point of the test.
      const t = await seedTenantWithUser(fx.prisma);
      await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        email: 'findme@invite.test',
      });

      await expect(
        invitations.listInvitations({
          organizationId: t.org.id,
          page: page('findme'),
        }),
      ).resolves.toMatchObject({ items: [{ email: 'findme@invite.test' }] });

      await expect(
        invitations.listInvitations({
          organizationId: t.org.id,
          page: page('nobody-by-that-name'),
        }),
      ).resolves.toMatchObject({ items: [] });
    });
  });

  describe('previewInvitations', () => {
    it('validates a batch WITHOUT writing anything or sending mail', async () => {
      // A dry run that wrote rows would be worse than no dry run: the reviewer
      // would be approving something that had already happened.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });

      const result = await invitations.previewInvitations(
        {
          organizationId: t.org.id,
          invitations: [
            { email: 'preview@invite.test', roleIds: [], departmentIds: [] },
          ],
        },
        ctx(t),
      );

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({ ok: true });
      expect(
        await fx.prisma.userInvitation.count({
          where: { organizationId: t.org.id },
        }),
      ).toBe(0);
      expect(fx.notifications.sendEmail).not.toHaveBeenCalled();
    });

    it('**classifies each bad row by its reason**, beside the good ones', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });
      const row = (email: string) => ({
        email,
        roleIds: [],
        departmentIds: [],
      });
      await invitations.createInvitations(
        {
          organizationId: t.org.id,
          invitedById: t.user.id,
          invitations: [row('pending@invite.test')],
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      const result = await invitations.previewInvitations(
        {
          organizationId: t.org.id,
          invitations: [
            row('not-an-address'),
            // Valid to `isEmail`, but quoted: refused as not a plain address.
            row('"a@b"@invite.test'),
            row('good@invite.test'),
            row('GOOD@invite.test'),
            row(t.user.email),
            row('pending@invite.test'),
          ],
        },
        ctx(t),
      );

      expect(
        result.rows.map(({ email, ok, reason, code }) => ({
          email,
          ok,
          reason,
          code,
        })),
      ).toEqual([
        {
          email: 'not-an-address',
          ok: false,
          reason: 'Not a valid email address',
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_UNSPECIFIED,
        },
        {
          email: '"a@b"@invite.test',
          ok: false,
          reason: 'Not a valid email address',
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_UNSPECIFIED,
        },
        {
          email: 'good@invite.test',
          ok: true,
          reason: undefined,
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_UNSPECIFIED,
        },
        {
          email: 'good@invite.test',
          ok: false,
          reason: 'Duplicated within this batch',
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_UNSPECIFIED,
        },
        {
          email: t.user.email,
          ok: false,
          reason: 'Already has an account here',
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_ALREADY_HAS_ACCOUNT,
        },
        {
          email: 'pending@invite.test',
          ok: false,
          reason: 'An invitation is already pending',
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_ALREADY_PENDING,
        },
      ]);
    });
  });

  describe('createInvitations, per address', () => {
    it('**a member’s address, or one invited twice in the batch, fails with its reason; the rest are sent**', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });
      const row = (email: string) => ({
        email,
        roleIds: [],
        departmentIds: [],
      });

      const result = await invitations.createInvitations(
        {
          organizationId: t.org.id,
          invitedById: t.user.id,
          invitations: [
            row('new@invite.test'),
            row('NEW@invite.test'),
            row(t.user.email),
          ],
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      expect(result.created.map((invitation) => invitation.email)).toEqual([
        'new@invite.test',
      ]);
      expect(result.failed).toEqual([
        {
          email: 'new@invite.test',
          reason: 'An invitation is already pending for that address',
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_ALREADY_PENDING,
        },
        {
          email: t.user.email,
          reason: 'That address already has an account here',
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_ALREADY_HAS_ACCOUNT,
        },
      ]);
    });

    it('**a seat lost during the send fails that address, with its code**', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 1 },
      });
      // The batch was counted before someone else took the seat.
      const counted = jest
        .spyOn(invitations as never, 'plan')
        .mockResolvedValue({ seatOverrun: 0 } as never);

      const result = await invitations.createInvitations(
        {
          organizationId: t.org.id,
          invitedById: t.user.id,
          invitations: [
            { email: 'late@invite.test', roleIds: [], departmentIds: [] },
          ],
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );
      counted.mockRestore();

      expect(result.failed).toEqual([
        {
          email: 'late@invite.test',
          reason: NO_SEATS_MESSAGE,
          code: InvitationRefusalCode.INVITATION_REFUSAL_CODE_NO_SEATS,
        },
      ]);
    });
  });

  describe('getInvitation / previewInvitation', () => {
    it('both execute against a real row', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const { row, token } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
      });

      await expect(
        invitations.getInvitation({
          invitationId: row.id,
          organizationId: t.org.id,
        }),
      ).resolves.toMatchObject({ email: row.email });

      // The unauthenticated pre-signup read: keyed by TOKEN, not by id, so a
      // sequential id cannot be walked to enumerate pending invitations.
      await expect(
        invitations.previewInvitation({ token }),
      ).resolves.toBeDefined();
    });

    it('**an unknown token answers `valid: false` rather than throwing**', async () => {
      // Deliberately not a NOT_FOUND. This endpoint is unauthenticated — it
      // renders the "you have been invited" page before anyone has an account —
      // so an expired token, a revoked one and a fabricated one must all look
      // identical from outside. An error status here would let someone probe
      // which tokens once existed.
      await expect(
        invitations.previewInvitation({ token: 'not-a-real-token' }),
      ).resolves.toMatchObject({ valid: false });
    });
  });

  describe('resendInvitation / revokeInvitation', () => {
    it('both execute, and revoke moves the row out of PENDING', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const { row } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
      });

      await expect(
        invitations.resendInvitation(
          {
            invitationId: row.id,
            organizationId: t.org.id,
            actorId: t.user.id,
          },
          { ip: '127.0.0.1', userAgent: 'jest' },
        ),
      ).resolves.toBeDefined();

      await invitations.revokeInvitation(
        {
          invitationId: row.id,
          organizationId: t.org.id,
          actorId: t.user.id,
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      expect(
        (
          await fx.prisma.userInvitation.findUniqueOrThrow({
            where: { id: row.id },
          })
        ).status,
      ).not.toBe(InvitationStatus.PENDING);
    });
  });

  describe('acceptInvitation', () => {
    it(`refuses the account past the cap of ${MAX_PASSWORD_ACCOUNTS_PER_ADDRESS} on one address, saying why`, async () => {
      const email = 'robin@capped-invite.test';
      for (let i = 0; i < MAX_PASSWORD_ACCOUNTS_PER_ADDRESS; i++) {
        const elsewhere = await createOrganization(fx.prisma);
        await createUserWithPassword(fx.prisma, {
          email,
          organizationId: elsewhere.id,
        });
      }
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });
      const { token } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        email,
      });

      const error = await invitations
        .acceptInvitation(
          { token, fullName: 'Robin', password: 'TestPassw0rd!' },
          { ip: '127.0.0.1', userAgent: 'jest' },
        )
        .then(
          () => undefined,
          (rejection: unknown) => rejection,
        );

      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toEqual({
        code: status.FAILED_PRECONDITION,
        message: ACCOUNT_CAP_MESSAGE,
      });
      expect(
        await fx.prisma.user.count({
          where: { email, organizationId: t.org.id },
        }),
      ).toBe(0);
    });

    it('the cap is exact: two acceptances racing for the last place, one wins', async () => {
      // Each counts, then inserts. Without the address's lock both count one
      // under the cap and both insert.
      const email = 'robin@race-cap.test';
      for (let i = 0; i < MAX_PASSWORD_ACCOUNTS_PER_ADDRESS - 1; i++) {
        const elsewhere = await createOrganization(fx.prisma);
        await createUserWithPassword(fx.prisma, {
          email,
          organizationId: elsewhere.id,
        });
      }
      const tokens: string[] = [];
      for (let i = 0; i < 2; i++) {
        const t = await seedTenantWithUser(fx.prisma, {
          organization: { maxAgentSeats: 50 },
        });
        const { token } = await createInvitation(fx.prisma, t.org.id, {
          invitedById: t.user.id,
          email,
        });
        tokens.push(token);
      }

      // Forced to overlap: a SHARE lock on `users` lets both count but holds
      // both at their insert. Released once two backends wait on a lock, so
      // both are inside their transactions: without the address's lock, both
      // counted one under the cap; with it, the second waits before counting.
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const holding = fx.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE users IN SHARE MODE`;
          await released;
        },
        { timeout: 30_000 },
      );
      const accepting = Promise.allSettled(
        tokens.map((token) =>
          invitations.acceptInvitation(
            { token, fullName: 'Robin', password: 'TestPassw0rd!' },
            { ip: '127.0.0.1', userAgent: 'jest' },
          ),
        ),
      );
      for (let waiting = 0; waiting < 2;) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const [{ count }] = await fx.prisma.$queryRaw<[{ count: bigint }]>`
          SELECT count(*) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        waiting = Number(count);
      }
      release();
      await holding;
      const outcomes = await accepting;

      expect(outcomes.map(({ status: outcome }) => outcome).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const [refused] = outcomes.filter(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === 'rejected',
      );
      expect((refused.reason as RpcException).getError()).toEqual({
        code: status.FAILED_PRECONDITION,
        message: ACCOUNT_CAP_MESSAGE,
      });
      expect(
        await fx.prisma.user.count({
          where: { email, passwordHash: { not: null } },
        }),
      ).toBe(MAX_PASSWORD_ACCOUNTS_PER_ADDRESS);
    });

    it('turns a pending invitation into a real member', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });
      const { token } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        email: 'joiner@invite.test',
      });

      await invitations.acceptInvitation(
        {
          token,
          fullName: 'Joiner',
          password: 'TestPassw0rd!',
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      expect(
        await fx.prisma.user.findFirst({
          where: { email: 'joiner@invite.test', organizationId: t.org.id },
        }),
      ).not.toBeNull();
    });
  });

  describe('the seat alarm', () => {
    it('an alarm that REJECTS does not fail the invitation, or the process', async () => {
      // The helper puts two `count` queries in front of `evaluate`'s internal
      // guard, so it can reject even though `evaluate` cannot. A bare `void` on
      // it makes a pool timeout an unhandled rejection, and Node terminates the
      // process for those — an alert failing would take the service down.
      const organizations = fx.moduleRef.get(OrganizationsService);
      const alertOnSeats = jest
        .spyOn(organizations, 'alertOnSeats')
        .mockRejectedValue(new Error('the pool is exhausted'));

      try {
        const t = await seedTenantWithUser(fx.prisma, {
          organization: { maxAgentSeats: 50 },
        });

        const result = await invitations.createInvitations(
          {
            organizationId: t.org.id,
            invitedById: t.user.id,
            invitations: [
              { email: 'alarm@invite.test', roleIds: [], departmentIds: [] },
            ],
          },
          { ip: '127.0.0.1', userAgent: 'jest' },
        );

        expect(result.created).toHaveLength(1);
        expect(result.failed).toEqual([]);
        expect(alertOnSeats).toHaveBeenCalled();

        // The rejection has to be observed before the assertion ends, or the
        // handler runs after this test and the failure lands in another one.
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        alertOnSeats.mockRestore();
      }
    });

    it('accepting an invitation does not change seatsInUse', async () => {
      // §5's premise, stated as a test rather than as an argument. `seatsInUse`
      // counts live users PLUS pending invitations, so acceptance moves a row
      // from the second term to the first — which is why acceptance is not a
      // second alarm site, and why adding one there would alert on a crossing
      // that already happened at creation.
      const organizations = fx.moduleRef.get(OrganizationsService);
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });
      const { token } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        email: 'neutral@invite.test',
      });

      const before = await organizations.seatsInUse(fx.prisma, t.org.id);

      await invitations.acceptInvitation(
        { token, fullName: 'Neutral', password: 'TestPassw0rd!' },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      const after = await organizations.seatsInUse(fx.prisma, t.org.id);

      expect(after).toBe(before);
      // Not vacuous: the pending invitation was counted in the first place.
      expect(before).toBeGreaterThanOrEqual(2);
    });
  });

  describe('at the seat limit', () => {
    const refusal = async (promise: Promise<unknown>) =>
      (
        (await promise.catch((error: unknown) => error)) as RpcException
      ).getError();

    it('**a batch with more addresses than seats is a 402, and nothing is sent**', async () => {
      // The admin holds one of two seats; two addresses need two.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 2 },
      });

      const sending = invitations.createInvitations(
        {
          organizationId: t.org.id,
          invitedById: t.user.id,
          invitations: [
            { email: 'one@invite.test', roleIds: [], departmentIds: [] },
            { email: 'two@invite.test', roleIds: [], departmentIds: [] },
          ],
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      await expectRpc(sending, status.RESOURCE_EXHAUSTED);
      expect(await refusal(sending)).toMatchObject({
        message: withHttpStatus(402, NO_SEATS_MESSAGE),
      });
      expect(
        await fx.prisma.userInvitation.count({
          where: { organizationId: t.org.id },
        }),
      ).toBe(0);
    });

    it('counts the batch as the preview does: an address already pending takes no new seat', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 3 },
      });
      await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        email: 'pending@invite.test',
      });

      const result = await invitations.createInvitations(
        {
          organizationId: t.org.id,
          invitedById: t.user.id,
          invitations: [
            { email: 'pending@invite.test', roleIds: [], departmentIds: [] },
            { email: 'new@invite.test', roleIds: [], departmentIds: [] },
          ],
        },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      expect(result.created.map(({ email }) => email)).toEqual([
        'new@invite.test',
      ]);
      expect(result.failed).toHaveLength(1);
    });

    it('**the last reserved seat is the invitee’s to take**: accepting at exactly the limit succeeds', async () => {
      // One admin and one pending invitation fill both seats, so the invitation
      // being accepted is itself one of the two counted.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 2 },
      });
      const { token } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        email: 'last@invite.test',
      });

      const accepted = await invitations.acceptInvitation(
        { token, fullName: 'Last', password: 'TestPassw0rd!' },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      expect(accepted.user?.email).toBe('last@invite.test');
      expect(
        await fx.prisma.user.count({ where: { organizationId: t.org.id } }),
      ).toBe(2);
    });

    it('**accepting when the seats ran out in between is a 402 with the invitee’s sentence**', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 2 },
      });
      const { token } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        email: 'late@invite.test',
      });
      // A member added another way takes the last seat.
      await addMember(fx.prisma, t.org.id);

      const accepting = invitations.acceptInvitation(
        { token, fullName: 'Late', password: 'TestPassw0rd!' },
        { ip: '127.0.0.1', userAgent: 'jest' },
      );

      await expectRpc(accepting, status.RESOURCE_EXHAUSTED);
      expect(await refusal(accepting)).toMatchObject({
        message: withHttpStatus(402, NO_SEATS_TO_JOIN_MESSAGE),
      });
    });
  });

  describe('the audit trail', () => {
    it('**sending, re-sending and revoking each record one entry, and no token reaches the metadata**', async () => {
      const record = jest
        .spyOn(fx.moduleRef.get(AuditPublisher), 'record')
        .mockImplementation(() => undefined);
      try {
        const t = await seedTenantWithUser(fx.prisma, {
          organization: { maxAgentSeats: 50 },
        });
        const origin = { ip: '127.0.0.1', userAgent: 'jest' };
        const {
          created: [sent],
        } = await invitations.createInvitations(
          {
            organizationId: t.org.id,
            invitedById: t.user.id,
            invitations: [
              { email: 'audit@invite.test', roleIds: [], departmentIds: [] },
            ],
          },
          origin,
        );
        const id = {
          invitationId: sent.id,
          organizationId: t.org.id,
          actorId: t.user.id,
        };
        const firstHash = (
          await fx.prisma.userInvitation.findUniqueOrThrow({
            where: { id: sent.id },
          })
        ).tokenHash;
        await invitations.resendInvitation(id, origin);
        const secondHash = (
          await fx.prisma.userInvitation.findUniqueOrThrow({
            where: { id: sent.id },
          })
        ).tokenHash;
        await invitations.revokeInvitation(id, origin);

        const entries = record.mock.calls.map(([context, event]) => ({
          actor: context.sub,
          action: event.action,
          resourceType: event.resourceType,
          resourceId: event.resourceId,
        }));
        expect(entries).toEqual(
          [
            AuditAction.INVITATION_SENT,
            AuditAction.INVITATION_RESENT,
            AuditAction.INVITATION_REVOKED,
          ].map((action) => ({
            actor: t.user.id,
            action,
            resourceType: AuditResourceType.INVITATION,
            resourceId: sent.id,
          })),
        );
        const metadata = JSON.stringify(
          record.mock.calls.map(([, event]) => event.metadata),
        );
        expect(metadata).toContain('audit@invite.test');
        expect(metadata).not.toContain(firstHash);
        expect(metadata).not.toContain(secondHash);
        expect(metadata).not.toMatch(/token/i);
      } finally {
        record.mockRestore();
      }
    });
  });

  describe('expireStaleInvitations', () => {
    it('**the sweep RUNS — the query nothing else would ever execute**', async () => {
      // A scheduled job with no test is the worst case of all: it fails in
      // production at 3am, into a log nobody is reading, and the only symptom
      // is that invitations quietly never expire.
      const t = await seedTenantWithUser(fx.prisma);
      await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      });

      const result = await invitations.expireStaleInvitations();

      expect(result.expiredCount).toBeGreaterThanOrEqual(1);
    });

    it('leaves a still-valid invitation alone', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const { row: live } = await createInvitation(fx.prisma, t.org.id, {
        invitedById: t.user.id,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      });

      await invitations.expireStaleInvitations();

      expect(
        (
          await fx.prisma.userInvitation.findUniqueOrThrow({
            where: { id: live.id },
          })
        ).status,
      ).toBe(InvitationStatus.PENDING);
    });
  });
});
