import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  CallerContext,
  ChangePasswordRequest,
  ChangePasswordResponse,
  ForgotPasswordRequest,
  ForgotPasswordResponse,
  GoogleSignInRequest,
  LoginRequest,
  LoginResponse,
  LoginWithTenantRequest,
  LogoutAllResponse,
  LogoutRequest,
  LogoutResponse,
  RefreshTokenRequest,
  RefreshTokenResponse,
  RegisterRequest,
  RegisterResponse,
  ResetPasswordRequest,
  ResetPasswordResponse,
  UserResponse,
  ValidatePasswordResetTokenRequest,
  ValidatePasswordResetTokenResponse,
} from '@synapsedesk/grpc-proto';
import { PrismaService } from '../prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import {
  AuditAction,
  AuditResourceType,
  EmailTemplateName,
  FREE_TIER_ORGANIZATION_GRANTS,
  isPlainAddress,
  JWT_ALGORITHM,
  JwtPayload,
  MAX_REMEMBERED_ACCOUNTS_PER_BROWSER,
  OrgStatus,
  REFRESH_REANSWER_WINDOW_MS,
  REFRESH_REPLAYED_MESSAGE,
  RequestOrigin,
  SystemRoleName,
  TenantSelectionJwtPayload,
  TwoFactorJwtPayload,
  WEB_ROUTES,
} from '@synapsedesk/contracts';
import {
  extractEmailDomain,
  extractEmailLocalPart,
  isUniqueConstraintViolation,
  normalizeEmail,
  withErrorDetails,
  stripTrailingSlashes,
} from '@synapsedesk/core';
import {
  AuditPublisher,
  formatErrorMsg,
  requireActor,
} from '@synapsedesk/nest-common';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import {
  atAccountCap,
  refuseOverAccountCap,
  addDays,
  addMinutes,
  generateSecureToken,
  generateUniqueOrganizationSlug,
  suffixedSlug,
  hashToken,
  maskEmail,
  flattenPermissionCodes,
  openSuccessor,
  sealSuccessor,
} from '../../common/utils';
import { createPublicKey, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { Prisma } from '../../generated/prisma/client';
import { toUserResponse } from '../users/user.mapper';
import { NotificationPublisher } from '../notifications/notification-publisher.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { OtpService } from '../otp/otp.service';
import { RolesService } from '../roles/roles.service';
import { SessionsService } from '../sessions/sessions.service';
import { StorageReferenceService } from '../storage-client/storage-reference.service';
import { LIMIT_ALERT_REDIS } from '../limit-alerts/limit-alerts.module';
import {
  FirebaseService,
  type GoogleIdentity,
} from '../firebase/firebase.service';

/**
 * Everything `buildJwtPayload` and `toUserResponse` need, derived from the
 * query rather than hand-written so the two can never drift apart.
 */
const USER_WITH_ACCESS = {
  organization: true,
  // Live departments only: a restored user keeps memberships in departments
  // deleted while they were gone, and a deleted one in the token would widen
  // what they can see.
  userDepartments: { where: { department: { deletedAt: null } } },
  roles: { include: { permissions: true } },
} satisfies Prisma.UserInclude;

/** How long an address waits before it's told of another sign-up attempt. */
export const SIGN_UP_ATTEMPT_WINDOW_MS = 60 * 60 * 1000;

/**
 * How long `register` takes at least after hashing, on either path. A new
 * account's insert, role and first code take about 40 ms (56 ms at most,
 * measured at 12 bcrypt rounds); a taken address does none of it. Padding both
 * to this floor keeps the response time from telling them apart, until a slow
 * database pushes a new sign-up past it.
 */
export const REGISTER_FLOOR_MS = 100;

/**
 * How long `forgotPassword` takes at least, on either path. Issuing tokens and
 * queuing the email took 6.5 ms (median, 15.6 ms at most) against 3.6 ms for an
 * unknown address, measured through the gateway.
 */
export const FORGOT_PASSWORD_FLOOR_MS = 50;

/**
 * Resolves once `ms` have passed since `since` (a `performance.now()`): the
 * one rule for making two paths take the same time.
 */
const untilElapsed = (since: number, ms: number): Promise<void> =>
  new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, since + ms - performance.now())),
  );

type UserWithAccess = Prisma.UserGetPayload<{
  include: typeof USER_WITH_ACCESS;
}>;

/** A freshly minted session, as `issueSession` answers it. */
export type IssuedSession = {
  accessToken: string;
  refreshToken: string;
  /** The raw remembered-device token, when the session was issued with `trust`. */
  deviceToken?: string;
  user: UserResponse;
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  private readonly JWT_2FA_EXPIRES_IN: string;
  private readonly JWT_TENANT_SELECTION_EXPIRES_IN: string;
  private readonly JWT_2FA_PRIVATE_KEY: Buffer;
  /** Derived from the private half — see TwoFactorAuthService for the reasoning. */
  private readonly JWT_2FA_PUBLIC_KEY: string;
  private readonly BCRYPT_ROUNDS: number;
  /**
   * What sign-in compares a password against when the address has no password
   * to check: a hash of a random value at the configured cost, made at boot and
   * never stored, so an unknown address takes as long as a wrong password.
   */
  private readonly DUMMY_PASSWORD_HASH: Promise<string>;
  private readonly REFRESH_TOKEN_TTL_DAYS: number;
  private readonly TRUSTED_DEVICE_TTL_DAYS: number;
  private readonly PASSWORD_RESET_TTL_MINUTES: number;
  /** A welcome link lives as long as an invitation: read the next day, it works. */
  private readonly WELCOME_LINK_TTL_DAYS: number;
  private readonly APP_WEB_URL: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly notifications: NotificationPublisher,
    private readonly firebase: FirebaseService,
    private readonly otpService: OtpService,
    private readonly rolesService: RolesService,
    private readonly sessionsService: SessionsService,
    private readonly audit: AuditPublisher,
    // Login and register embed a user, so they need avatars resolved too — a
    // raw object path is the same leak there as on GET /users/me.
    private readonly storage: StorageReferenceService,
    // For `alertOnSeats` only. It owns `seatsInUse`, so a registration that
    // takes a seat reports it through the same counter every other seat path
    // uses rather than a second one that could disagree.
    private readonly organizationsService: OrganizationsService,
    // The sign-up attempt notice's per-address window.
    @Inject(LIMIT_ALERT_REDIS) private readonly redis: Redis,
  ) {
    this.JWT_2FA_EXPIRES_IN =
      this.configService.getOrThrow<string>('JWT_2FA_EXPIRES_IN');
    this.JWT_TENANT_SELECTION_EXPIRES_IN =
      this.configService.getOrThrow<string>('JWT_TENANT_SELECTION_EXPIRES_IN');
    this.JWT_2FA_PRIVATE_KEY = readFileSync(
      this.configService.getOrThrow<string>('JWT_2FA_PRIVATE_KEY_PATH'),
    );
    this.JWT_2FA_PUBLIC_KEY = createPublicKey(this.JWT_2FA_PRIVATE_KEY)
      .export({ type: 'spki', format: 'pem' })
      .toString();
    this.BCRYPT_ROUNDS = this.configService.getOrThrow<number>('BCRYPT_ROUNDS');
    this.DUMMY_PASSWORD_HASH = bcrypt.hash(
      randomBytes(32).toString('hex'),
      this.BCRYPT_ROUNDS,
    );
    this.REFRESH_TOKEN_TTL_DAYS = this.configService.getOrThrow<number>(
      'REFRESH_TOKEN_TTL_DAYS',
    );
    this.TRUSTED_DEVICE_TTL_DAYS = this.configService.getOrThrow<number>(
      'TRUSTED_DEVICE_TTL_DAYS',
    );
    this.PASSWORD_RESET_TTL_MINUTES = this.configService.getOrThrow<number>(
      'PASSWORD_RESET_TTL_MINUTES',
    );
    this.WELCOME_LINK_TTL_DAYS = this.configService.getOrThrow<number>(
      'INVITATION_TTL_DAYS',
    );
    this.APP_WEB_URL = stripTrailingSlashes(
      this.configService.getOrThrow<string>('APP_WEB_URL'),
    );
  }

  /**
   * Register a new user. Auto-joins a tenant when the email domain matches
   * `allowed_email_domains`; otherwise creates a PENDING_ONBOARDING org.
   *
   * **Verification is NOT a precondition of logging in**, and that is a
   * deliberate choice rather than an omission. Requesting and submitting a
   * verification code both require a session (`/auth/email/verify*` sit behind
   * JwtAuthGuard), so blocking login until verified would deadlock: no token
   * without verifying, no verifying without a token.
   *
   * **A domain match consumes a seat and fires the seat alarm; it is never
   * refused for one.** `maxAgentSeats` is a hard cap on `invitations.create`,
   * `invitations.accept` and `users.create`, and a soft cap here: the workspace
   * exists and a member of its own domain is let in, and the TENANT is told the
   * cap is crossed rather than the USER told the door is shut. The alarm is
   * what makes the crossing visible — see `fireSeatAlarm` for why it runs after
   * the transaction and only for an existing tenant. known-gaps #19 is where a
   * future decision to make this cap hard belongs.
   *
   * Instead the account is usable immediately but LIMITED — `isEmailVerified`
   * rides in the JWT and `EmailVerifiedGuard` in the gateway gates the routes
   * that need a proven address. Registration dispatches the first code straight
   * away so the user never has to go looking for it.
   *
   * **An address that already has an account in the tenant gets the same
   * answer** as a new one: the address and `requiresEmailVerification`, never
   * an id. Its owner is emailed instead (`SIGN_UP_ATTEMPT`, once an hour per
   * address), so the answer can't be used to learn which addresses are
   * registered. Both paths hash the password first and finish no sooner than
   * {@link REGISTER_FLOOR_MS} after it.
   */
  async register(
    registerRequest: RegisterRequest,
    device: RequestOrigin,
  ): Promise<RegisterResponse> {
    const { password, fullName } = registerRequest;
    const email = normalizeEmail(registerRequest.email);

    // The conflict check has MOVED into the transaction below. It cannot run
    // here any more: "is this address taken?" is only answerable once the
    // tenant is known, and the tenant is resolved inside that transaction.
    // The address decides the tenant a sign-up joins, so it is held to the
    // plain shape here too, not only at the gateway: a quoted local part can
    // carry an `@` that makes another company's domain appear to be its own.
    const emailDomain = isPlainAddress(email)
      ? extractEmailDomain(email)
      : null;
    if (!emailDomain) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'Email is not valid',
      });
    }

    const passwordHash = await bcrypt.hash(password, this.BCRYPT_ROUNDS);
    const hashed = performance.now();

    const user = await this.createUserInResolvedTenant({
      email,
      fullName,
      passwordHash,
      emailDomain,
    });

    const answer: RegisterResponse = {
      userId: '',
      organizationId: '',
      email,
      requiresEmailVerification: true,
    };

    if ('taken' in user) {
      await this.tellOwnerOfSignUpAttempt(
        email,
        user.taken.fullName,
        device,
        user.atCap === true,
      );
      await untilElapsed(hashed, REGISTER_FLOOR_MS);
      return answer;
    }

    // Published AFTER the transaction commits, never inside it. Emitting from
    // within would announce an account that a later rollback erases — and the
    // recipient cannot un-read an email.
    this.notifications.sendEmail({
      template: EmailTemplateName.WELCOME,
      to: user.created.email,
      data: {
        fullName: user.created.fullName,
        organizationName: user.organizationName,
        // Quoted back in the "wasn't you?" footer, which is what makes an
        // unexpected registration actionable rather than merely alarming.
        origin: device,
      },
    });

    // Sent immediately rather than waiting for the user to hunt for a "verify"
    // button. Failure here must not fail the registration, so it is caught: the
    // account exists and the code can always be re-requested.
    try {
      await this.otpService.requestEmailVerification({
        userId: user.created.id,
      });
    } catch (error) {
      this.logger.error(
        `Registered ${user.created.id} but could not dispatch the verification code: ${formatErrorMsg(
          error,
        )}`,
      );
    }

    await untilElapsed(hashed, REGISTER_FLOOR_MS);
    return answer;
  }

  /**
   * Emails the owner of an address someone tried to sign up with, at most once
   * per {@link SIGN_UP_ATTEMPT_WINDOW_MS}, so repeated attempts can't flood an
   * inbox. Never throws: the caller's answer must not differ from a new
   * sign-up's, so a Redis failure costs the notice, not the response.
   */
  private async tellOwnerOfSignUpAttempt(
    email: string,
    fullName: string,
    origin: RequestOrigin,
    atAccountCap: boolean,
  ): Promise<void> {
    try {
      const claimed = await this.redis.set(
        `sign-up-attempt:${email}`,
        '1',
        'PX',
        SIGN_UP_ATTEMPT_WINDOW_MS,
        'NX',
      );
      if (claimed !== 'OK') return;

      this.notifications.sendEmail({
        template: EmailTemplateName.SIGN_UP_ATTEMPT,
        to: email,
        data: { fullName, origin, atAccountCap },
      });
    } catch (error) {
      this.logger.warn(
        `Could not tell the owner of a sign-up attempt: ${formatErrorMsg(error)}`,
      );
    }
  }

  /**
   * Fires the seat alarm for a registration that joined an EXISTING tenant.
   *
   * **A registration is never refused for seats, and that is the decision.**
   * `invitations.create`, `invitations.accept` and `users.create` treat
   * `maxAgentSeats` as a hard cap; domain-matched registration treats it as a
   * soft one — telling the user their own workspace exists and will not let
   * them in is a worse outcome for a tenant one seat over than the overrun is.
   * What the path must not do is cross the limit in silence, which is what this
   * closes: the usage page no longer shows `used > limit` with no event behind
   * it. Making the cap hard here is one `RESOURCE_EXHAUSTED` throw at each
   * caller, and known-gaps #19 is where that decision would be recorded.
   *
   * **After the transaction commits, never inside it.** `alertOnSeats` counts
   * through `this.prisma`, so a call from inside the closure would run on a
   * different connection and miss the row just written — the crossing is
   * exactly what the tenant needs told.
   *
   * **`null` means a founder.** A registration that CREATED the workspace is
   * the first member of a free-tier tenant, and evaluating there is a query to
   * learn that one is fewer than the cap.
   *
   * **`.catch()` and not a bare `void`.** The helper queries `seatsInUse`
   * before it reaches `evaluate`'s internal guard, so the promise can reject —
   * a pool timeout is enough — and an unhandled rejection terminates the
   * process. An alarm must never fail a registration; without the catch it
   * takes the service down instead.
   */
  private fireSeatAlarm(
    seatAlarm: { organizationId: string; maxAgentSeats: number } | null,
  ): void {
    if (!seatAlarm) return;

    void this.organizationsService
      .alertOnSeats(seatAlarm.organizationId, seatAlarm.maxAgentSeats)
      .catch((error: unknown) =>
        this.logger.warn(
          `Could not evaluate the seat alarm for ${seatAlarm.organizationId}: ${formatErrorMsg(error)}`,
        ),
      );
  }

  /**
   * What a sign-up makes of the person, by whether it found their organization
   * or created it. Both sign-up paths (password and Google) call this, so the
   * rule lives once.
   *
   * - **Created it: Org Admin.** Without this a new workspace has no
   *   administrator at all: nobody can invite, create a department or complete
   *   onboarding, and there is no other path to the first admin because
   *   inviting one already requires `user.invite`.
   * - **Joined by domain match: End User.** Org Admin there would hand full
   *   tenant control to anyone with a matching address.
   * - **The seat alarm** is evaluated for a joiner only; a founder is the
   *   first member of a free-tier tenant (see `fireSeatAlarm`).
   *
   * @example await this.signUpTerms(null, tx) // { roleId: <Org Admin>, seatAlarm: null }
   */
  private async signUpTerms(
    existingOrg: { id: string; maxAgentSeats: number } | null,
    tx: Prisma.TransactionClient,
  ): Promise<{
    roleId: string;
    seatAlarm: { organizationId: string; maxAgentSeats: number } | null;
  }> {
    return {
      roleId: await this.rolesService.getSystemRoleId(
        existingOrg ? SystemRoleName.END_USER : SystemRoleName.ORG_ADMIN,
        tx,
      ),
      seatAlarm: existingOrg
        ? {
            organizationId: existingOrg.id,
            maxAgentSeats: existingOrg.maxAgentSeats,
          }
        : null,
    };
  }

  /**
   * A slug for a founder's new workspace: their domain's (`acme-com`), or that
   * with a random suffix once another workspace has it.
   *
   * A founder's workspace allows no domain, so a second founder on one domain
   * is ordinary, and the plain slug would collide on `organizations.slug`. The
   * catch in `createUserInResolvedTenant` reads any unique violation as
   * "taken", so that collision would refuse the sign-up silently. A soft-deleted
   * workspace still holds its slug, so `findUnique` counts it.
   *
   * @example await this.freeSlug(tx, 'second@acme.com') // 'acme-com-3fa9c1' when 'acme-com' is taken
   */
  private async freeSlug(
    tx: Prisma.TransactionClient,
    email: string,
  ): Promise<string> {
    const slug = generateUniqueOrganizationSlug(email);
    const taken = await tx.organization.findUnique({
      where: { slug },
      select: { id: true },
    });
    return taken ? suffixedSlug(slug, randomBytes(3).toString('hex')) : slug;
  }

  /**
   * The one organization a sign-up on `emailDomain` joins, or `null` to found
   * its own.
   *
   * **Exactly one, or none.** Two organizations allowing one domain is an
   * ambiguity nothing here can settle, so neither is joined: the registrant
   * founds their own workspace, an admin invites them, and the ambiguity is
   * logged (domain and organization ids, no address). Choosing one would hand
   * the registrant's name and address to whichever row the database returned.
   *
   * `maxAgentSeats` is for the seat alarm, evaluated only on a joined tenant
   * (`fireSeatAlarm`).
   *
   * @example await this.soleOrganizationAllowing(tx, 'acme.com') // { id, name, maxAgentSeats } or null
   */
  private async soleOrganizationAllowing(
    tx: Prisma.TransactionClient,
    emailDomain: string,
  ): Promise<{ id: string; name: string; maxAgentSeats: number } | null> {
    const allowing = await tx.organization.findMany({
      where: { allowedEmailDomains: { has: emailDomain }, deletedAt: null },
      select: { id: true, name: true, maxAgentSeats: true },
      take: 2,
    });
    if (allowing.length > 1) {
      this.logger.warn(
        `Sign-up on ${emailDomain} joined no organization: more than one allows it (${allowing.map(({ id }) => id).join(', ')}, maybe more)`,
      );
      return null;
    }
    return allowing[0] ?? null;
  }

  /**
   * Resolves the tenant, then creates the user inside the SAME transaction.
   *
   * The order matters: the conflict check is only answerable once the tenant is
   * known, so it cannot live in `register()` before this runs.
   *
   * Two layers guard uniqueness and they have different jobs. The `findFirst`
   * below answers `taken` in the 99.99% non-racing case; the P2002 catch gives
   * the race-loser's constraint violation the same answer.
   * Only `users_org_email_key` actually PREVENTS the duplicate — two concurrent
   * requests both see "free", and that is what a double-clicked submit button
   * produces.
   */
  private async createUserInResolvedTenant(input: {
    email: string;
    fullName: string;
    passwordHash: string;
    emailDomain: string;
  }): Promise<
    | {
        created: {
          id: string;
          email: string;
          fullName: string;
          organizationId: string | null;
        };
        organizationName: string;
      }
    | { taken: { fullName: string }; atCap?: true }
  > {
    const { email, fullName, passwordHash, emailDomain } = input;

    try {
      const result = await this.prisma
        .unscoped('before a tenant')
        .$transaction(async (tx) => {
          // **At the cap, answered as taken** (decision 9a): the same reply and
          // padding, and the owner hears of it. A distinct refusal would make
          // registration a way to learn what an address holds. First, before
          // a founder's organization exists to be committed without a member.
          if (await atAccountCap(tx, email)) {
            const holder = await tx.user.findFirst({
              where: { email, deletedAt: null, passwordHash: { not: null } },
              orderBy: { createdAt: 'desc' },
              select: { fullName: true },
            });
            return {
              taken: { fullName: holder?.fullName ?? fullName },
              atCap: true as const,
            };
          }

          const existingOrg = await this.soleOrganizationAllowing(
            tx,
            emailDomain,
          );

          const org =
            existingOrg ??
            (await tx.organization.create({
              data: {
                // What a self-service workspace gets, stated rather than
                // inherited. These used to be seven `@default()`s nobody reading
                // this file could see, and they set every new tenant to the
                // PLATFORM CEILING on four dimensions.
                ...FREE_TIER_ORGANIZATION_GRANTS,
                name: `Workspace for ${email}`,
                slug: await this.freeSlug(tx, email),
                status: OrgStatus.PENDING_ONBOARDING,
                // Empty: a founder's address is unproven, so their domain
                // waits for settings, where `provenDomains` checks it.
                allowedEmailDomains: [],
              },
              select: { id: true, name: true },
            }));

          // Now that the tenant is known, the conflict question is answerable.
          const existing = await tx.user.findFirst({
            where: { email, organizationId: org.id, deletedAt: null },
            select: { fullName: true },
          });
          if (existing) return { taken: existing };

          const { roleId, seatAlarm } = await this.signUpTerms(existingOrg, tx);

          // `select`, not `include: USER_WITH_ACCESS`. The caller reads four
          // scalars off this row and never touches the relations, so including
          // them fetched an organization, every department and every role WITH
          // its permissions to throw all of it away.
          //
          // It also cost correctness noise: a multi-relation include issues its
          // relation loads concurrently, and inside a transaction those land on
          // the single connection the transaction has pinned — which pg only
          // tolerates by queueing them, a queue it removes in pg@9.
          const created = await tx.user.create({
            data: {
              organizationId: org.id,
              fullName,
              email,
              passwordHash,
              isEmailVerified: false,
              roles: { connect: { id: roleId } },
            },
            select: {
              id: true,
              email: true,
              fullName: true,
              organizationId: true,
            },
          });

          return { created, organizationName: org.name, seatAlarm };
        });

      if ('taken' in result) return result;

      this.fireSeatAlarm(result.seatAlarm);

      return {
        created: result.created,
        organizationName: result.organizationName,
      };
    } catch (error) {
      // The `findFirst` above IS the manual detection, and it handles every
      // non-racing case. What it cannot do is be atomic: two concurrent
      // registrations both read "free" and both insert, which is exactly what a
      // double-clicked submit button produces. `users_org_email_key` is the only
      // thing that makes that impossible; this gives the loser the same answer
      // the pre-check does.
      if (isUniqueConstraintViolation(error)) {
        const winner = await this.prisma
          .unscoped('before a tenant')
          .user.findFirst({
            where: { email, deletedAt: null },
            select: { fullName: true },
          });
        return { taken: { fullName: winner?.fullName ?? fullName } };
      }
      throw error;
    }
  }

  /**
   * Login with email + password. Returns tokens and optional 2FA challenge.
   *
   * An unverified email is deliberately NOT a reason to refuse. The endpoints
   * that verify it require a session, so refusing here would leave the user
   * with no way to ever verify. `isEmailVerified` travels in the JWT instead,
   * and `EmailVerifiedGuard` gates the individual routes that require a proven
   * address — the account is usable, just limited.
   */
  async login(
    loginRequest: SignIn<LoginRequest>,
    device: RequestOrigin,
  ): Promise<LoginResponse> {
    const { password, deviceName } = loginRequest;
    const email = normalizeEmail(loginRequest.email);

    // findMany, not findUnique: an address is unique per TENANT now, so one
    // address may legitimately name several accounts.
    const candidates = await this.prisma
      .unscoped('before a tenant')
      .user.findMany({
        where: { email, deletedAt: null },
        // Roles, permissions and departments are loaded here because
        // buildJwtPayload needs them. Without this include the token ships with
        // `permissionCodes: []` and PermissionGuard denies everything, with
        // nothing in the logs to explain why.
        include: USER_WITH_ACCESS,
      });

    const matched: UserWithAccess[] = [];
    let compared = false;
    for (const candidate of candidates) {
      // OAuth-only account: no password to compare against.
      if (!candidate.passwordHash) continue;
      compared = true;
      if (await bcrypt.compare(password, candidate.passwordHash)) {
        matched.push(candidate);
      }
      // Deliberately NOT short-circuiting on the first match. Stopping early
      // would make response time a side channel for how many tenants own an
      // address. An address in N tenants still takes about N comparisons;
      // hiding that would make every sign-in pay for the largest case.
    }
    // No password to check (no account, or only Google-only ones): one
    // comparison anyway, so the time doesn't say which.
    if (!compared)
      await bcrypt.compare(password, await this.DUMMY_PASSWORD_HASH);

    if (matched.length === 0) {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Invalid credentials',
      });
    }

    if (matched.length > 1) {
      // The tenant list is emitted ONLY after a password verified. Without that
      // ordering this response would be an unauthenticated "which tenants own
      // this address?" oracle.
      return {
        requiresTwoFactor: false,
        requiresTwoFactorSetup: false,
        canRememberDevice: false,
        requiresTenantSelection: true,
        tenantSelectionToken: this.generateTenantSelectionToken(
          matched.map((candidate) => candidate.id),
        ),
        tenants: matched.map((candidate) => ({
          organizationId: candidate.organization!.id,
          name: candidate.organization!.name,
          slug: candidate.organization!.slug,
        })),
        user: undefined,
      };
    }

    return this.completeLogin(matched[0], device, {
      deviceName,
      deviceTokens: deviceTokensOf(loginRequest),
    });
  }

  /**
   * Second leg of a multi-tenant login: the caller picks which account to use.
   *
   * Authorized by the tenant-selection token, never by the supplied
   * organizationId alone — the id is a claim, the token is proof that a password
   * already matched these specific accounts.
   */
  async loginWithTenant(
    request: SignIn<LoginWithTenantRequest>,
    device: RequestOrigin,
  ): Promise<LoginResponse> {
    let payload: TenantSelectionJwtPayload;
    try {
      payload = this.jwtService.verify<TenantSelectionJwtPayload>(
        request.tenantSelectionToken,
        {
          publicKey: this.JWT_2FA_PUBLIC_KEY,
          algorithms: [JWT_ALGORITHM],
        },
      );
    } catch {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Invalid credentials',
      });
    }

    // A 2FA challenge token is signed by the same keypair, so the signature
    // alone does not distinguish them — this claim does.
    if (payload.purpose !== 'tenant_selection') {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Invalid credentials',
      });
    }

    const user = await this.prisma.unscoped('before a tenant').user.findFirst({
      where: {
        // Constrained to the verified set: an organizationId outside it cannot
        // select anything, however well-formed the request looks.
        id: { in: payload.userIds },
        organizationId: request.organizationId,
        deletedAt: null,
      },
      include: USER_WITH_ACCESS,
    });
    if (!user) {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Invalid credentials',
      });
    }

    return this.completeLogin(user, device, {
      deviceName: request.deviceName,
      deviceTokens: deviceTokensOf(request),
    });
  }

  /**
   * Clears a lock whose `lockedUntil` has passed, mechanism 1.
   *
   * **Both columns are cleared together.** Leaving `lockedUntil` set on an
   * unlocked account would let a later indefinite re-lock silently inherit an
   * expiry nobody asked for — the same reasoning as the rule for manual
   * unlocks.
   *
   * **Returns whether the lock is still IN FORCE, not whether this call did the
   * write.** The distinction is the whole correctness of the race, and getting
   * it backwards is a real bug this had: at expiry the hourly sweep and the
   * user's login attempt are independent and routinely land together, so when
   * the sweep wins, `updateMany` matches zero rows here. Reporting that as "the
   * lock stands" refuses a login whose lock had genuinely expired — the user
   * sees "Account is locked", tries again, and it works, which is the kind of
   * fault nobody can reproduce or report usefully.
   *
   * The write stays CONDITIONAL so the two mechanisms produce one unlock rather
   * than two; `count` decides who writes the audit row, never who may log in.
   */
  private async expireLockIfLapsed(user: {
    id: string;
    isLocked: boolean;
    lockedUntil: Date | null;
  }): Promise<boolean> {
    if (!user.isLocked || !user.lockedUntil) return false;
    if (user.lockedUntil.getTime() > Date.now()) return false;

    await this.prisma.unscoped('before a tenant').user.updateMany({
      where: { id: user.id, isLocked: true },
      data: { isLocked: false, lockedUntil: null },
    });

    // The lock had lapsed before this call started. Whether this statement or
    // the sweep's is the one that cleared the row does not change that.
    return true;
  }

  /**
   * The shared tail of every successful first-factor check: locked → frozen →
   * 2FA → session.
   *
   * Extracted because three paths reach it — password login, tenant selection
   * and Google sign-in — and the checks are per-TENANT. `enforce_two_factor` in
   * particular is an organization setting, so it is unanswerable until the
   * tenant is known, which is why none of it can run before selection.
   */
  private async completeLogin(
    user: UserWithAccess,
    device: RequestOrigin,
    client: { deviceName?: string; deviceTokens: string[] },
  ): Promise<LoginResponse> {
    // **Lazy unlock, before the check**.
    //
    // The one place where being locked matters in real time, so the expiry is
    // honored the moment the user tries to use it, with no dependency on a
    // job having run. The hourly sweep covers what this cannot: a user whose
    // lock expired but who never attempts a login stays *listed* as locked and
    // excluded from notification audiences until something else notices.
    //
    // Deliberately BEFORE the `isLocked` check rather than folded into it. The
    // check stays a plain boolean read, which is what keeps the other 20 read
    // sites in this system untouched.
    if (await this.expireLockIfLapsed(user)) {
      user.isLocked = false;
    }

    if (user.isLocked) {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Account is locked',
      });
    }

    if (user.organization?.status === OrgStatus.FROZEN) {
      // The same words for every cause (a deletion, an ended subscription, a
      // hold): the sign-in page can't tell them apart either. The status rides
      // as `details`, so a client never matches on the sentence.
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message: withErrorDetails(
          "This organization can't be opened. Contact support to restore access",
          { organizationStatus: OrgStatus.FROZEN },
        ),
      });
    }

    // Two DIFFERENT reasons to challenge, and the client has to tell them apart:
    //   - the user enrolled voluntarily          -> ask for a code
    //   - the TENANT requires it, user has none  -> send them to enrollment
    // Collapsing them is what turns `enforce_two_factor` into a tenant-wide
    // lockout: everyone without a secret gets a code prompt for a code that
    // does not exist, and there is no other door.
    //
    // A Super Admin must use two-step, with no organization to require it, and
    // gets no remembered device: every sign-in asks for a code.
    const requiresSetup =
      (user.isSuperAdmin || user.organization?.enforceTwoFactor === true) &&
      !user.isTwoFactorEnabled;
    const enforces2fa = user.isTwoFactorEnabled || requiresSetup;
    const trusted =
      enforces2fa && !user.isSuperAdmin
        ? await this.findTrustedDevice(user.id, client.deviceTokens)
        : null;

    if (enforces2fa && !trusted) {
      return {
        requiresTwoFactor: true,
        requiresTwoFactorSetup: requiresSetup,
        canRememberDevice: !user.isSuperAdmin,
        requiresTenantSelection: false,
        twoFactorToken: this.generate2faToken(user.id),
        tenants: [],
        user: undefined,
      };
    }

    const session = await this.issueSession(user, {
      name: client.deviceName,
      ...device,
      // The session names the device it skipped the code on, so removing it
      // from the sessions list ends that device's trust.
      trustedDeviceId: trusted?.id,
    });

    return {
      requiresTwoFactor: false,
      requiresTwoFactorSetup: false,
      canRememberDevice: false,
      requiresTenantSelection: false,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      tenants: [],
      user: session.user,
    };
  }

  /**
   * Sign in (or sign up) with a Google account, via a Firebase ID token.
   *
   * Deliberately one endpoint for both: Google has already proven ownership of
   * the address, so there is nothing for a separate "register" step to verify,
   * and forcing one would only invite users to create a duplicate account.
   *
   * Accounts created this way have `passwordHash = null`, which is exactly what
   * makes `login()`'s OAuth-only guard reject them from the password path.
   */
  async googleSignIn(
    request: SignIn<GoogleSignInRequest>,
    device: RequestOrigin,
  ): Promise<LoginResponse> {
    const identity = await this.firebase.verifyGoogleIdToken(request.idToken);
    // Held to the plain shape for the same reason as `register`: this path
    // never passes through the gateway's DTOs.
    const emailDomain = isPlainAddress(identity.email)
      ? extractEmailDomain(identity.email)
      : null;
    if (!emailDomain) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'Google account email is not valid',
      });
    }

    // `deletedAt: null` is now IN the query rather than checked afterwards.
    // Loading soft-deleted rows and rejecting them later took a measurably
    // different path for a deactivated account than for an unknown one — a
    // subtle enumeration difference.
    //
    // findMany because the address may name accounts in several tenants. Google
    // proves the address, not which tenant is meant, so the same selection step
    // as password login applies.
    const candidates = await this.prisma
      .unscoped('before a tenant')
      .user.findMany({
        where: { email: identity.email, deletedAt: null },
        include: USER_WITH_ACCESS,
      });

    if (candidates.length > 1) {
      return {
        requiresTwoFactor: false,
        requiresTwoFactorSetup: false,
        canRememberDevice: false,
        requiresTenantSelection: true,
        tenantSelectionToken: this.generateTenantSelectionToken(
          candidates.map((candidate) => candidate.id),
        ),
        tenants: candidates.map((candidate) => ({
          organizationId: candidate.organization!.id,
          name: candidate.organization!.name,
          slug: candidate.organization!.slug,
        })),
        user: undefined,
      };
    }

    const user = candidates[0]
      ? await this.linkGoogleIdentity(candidates[0], identity)
      : await this.createUserFromGoogle(identity, device, emailDomain);

    // Same tail as password login — locked, frozen, 2FA, session.
    return this.completeLogin(user, device, {
      deviceName: request.deviceName,
      deviceTokens: deviceTokensOf(request),
    });
  }

  // Email and phone verification live in `modules/otp/otp.service.ts`, exposed
  // over gRPC by OtpService: they own the `otps` table, its attempt counter and
  // the NATS dispatch, none of which the session lifecycle here touches.

  /**
   * End a session.
   *
   * Authenticated by POSSESSION of the refresh token rather than by an access
   * token: the access token is short-lived and may already have expired at the
   * moment the user clicks "log out", and refusing to log someone out because
   * their access token lapsed is exactly backwards.
   *
   * Always reports success. A logout that 404s on an already-dead session tells
   * the caller nothing useful and leaves cookies in place; the desired end
   * state — no session — is reached either way.
   */
  async logout(request: LogoutRequest): Promise<LogoutResponse> {
    const session = await this.prisma
      .unscoped('before a tenant')
      .deviceSession.findUnique({
        where: { refreshTokenHash: hashToken(request.refreshToken) },
        select: { id: true, userId: true },
      });
    if (!session) return { revokedSessionCount: 0 };

    // One device: the session ends and its device's trust stays, so the next
    // sign-in there skips the code. Every device: the trust goes too.
    const count = request.allDevices
      ? await this.sessionsService.revokeAllForUser(session.userId)
      : await this.sessionsService.deleteAndMark({ id: session.id });

    return { revokedSessionCount: count };
  }

  /**
   * "Log out of every device" (RDM) — the stolen-laptop button.
   *
   * Keyed off the AUTHENTICATED caller rather than a presented refresh token,
   * unlike `logout`. That is the whole point: someone reaching for this has
   * usually lost the device holding the refresh cookie, so requiring one would
   * fail exactly when it is needed.
   *
   * Takes device TRUST with it — `revokeAllForUser` deletes the user's
   * trusted devices as well as the sessions. Leaving trust intact would let
   * the thief skip 2FA on their next login, which defeats the entire purpose.
   */
  async logoutAll(context: CallerContext): Promise<LogoutAllResponse> {
    const userId = requireActor(context);
    const count = await this.sessionsService.revokeAllForUser(userId);

    this.audit.record(context, {
      action: AuditAction.USER_LOGOUT_ALL,
      resourceType: AuditResourceType.USER,
      resourceId: userId,
      metadata: { revokedSessionCount: count },
    });

    return { revokedSessionCount: count };
  }

  /**
   * Change a password when the caller KNOWS the current one.
   *
   * Distinct from `resetPassword`, whose actor is unauthenticated by
   * definition — which is why that one revokes every session and this one
   * spares the caller's own. Verifying the current password is what stops a
   * hijacked session from being upgraded into permanent account takeover, so it
   * is not a usability nicety.
   */
  async changePassword(
    request: ChangePasswordRequest,
    context: CallerContext,
  ): Promise<ChangePasswordResponse> {
    const userId = requireActor(context);

    const user = await this.prisma.unscoped('own account').user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { id: true, email: true, fullName: true, passwordHash: true },
    });
    if (!user) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'Account not found',
      });
    }

    // A Google-only account has no password to verify. Told plainly rather than
    // failed as a bad-credentials error, which would send them hunting for a
    // password that never existed.
    if (!user.passwordHash) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message:
          'This account has no password. Use the password reset flow to set one.',
      });
    }

    const matches = await bcrypt.compare(
      request.currentPassword,
      user.passwordHash,
    );
    // PERMISSION_DENIED, not UNAUTHENTICATED: the caller's session is fine, and
    // a 401 tells a client to refresh it and send the same password again.
    if (!matches) {
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message: 'Current password is incorrect',
      });
    }

    if (request.newPassword === request.currentPassword) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'The new password must differ from the current one',
      });
    }

    const passwordHash = await bcrypt.hash(
      request.newPassword,
      this.BCRYPT_ROUNDS,
    );

    await this.prisma.unscoped('own account').user.update({
      where: { id: user.id },
      data: { passwordHash },
    });

    // Everyone EXCEPT this caller. If the password was changed because it was
    // compromised, every other session is suspect; kicking this one too would
    // just be hostile.
    const revokedSessionCount =
      await this.sessionsService.revokeAllExceptFamily(
        user.id,
        request.refreshToken,
      );

    this.notifications.sendEmail({
      template: EmailTemplateName.PASSWORD_CHANGED,
      to: user.email,
      data: {
        fullName: user.fullName,
        revokedSessionCount,
        origin: { ip: context.ip, userAgent: context.userAgent },
      },
    });

    this.audit.record(context, {
      action: AuditAction.PASSWORD_CHANGED,
      resourceType: AuditResourceType.USER,
      resourceId: user.id,
      // NEVER the hash, old or new (see the conventions). The count is the
      // only fact here worth recording.
      metadata: { revokedSessionCount },
    });

    return { revokedSessionCount };
  }

  /**
   * Exchange a refresh token for a new pair, rotating the old one.
   *
   * Rotation plus reuse detection is what makes an opaque refresh token worth
   * having. Each use burns the presented token and issues a successor in the
   * same `familyId`. If a token that has already been rotated is presented
   * again, exactly one of two things happened — an attacker replayed a stolen
   * token, or the legitimate user replayed one after the attacker rotated it —
   * and in both cases the family is compromised, so all of it dies and the user
   * must log in again.
   */
  async refreshToken(
    request: RefreshTokenRequest,
    device: RequestOrigin,
  ): Promise<RefreshTokenResponse> {
    const presentedHash = hashToken(request.refreshToken);

    const session = await this.prisma
      .unscoped('before a tenant')
      .deviceSession.findUnique({
        where: { refreshTokenHash: presentedHash },
        select: {
          id: true,
          userId: true,
          familyId: true,
          expiresAt: true,
          rotatedAt: true,
          deviceName: true,
          trustedDeviceId: true,
        },
      });

    if (!session) {
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Invalid refresh token',
      });
    }

    if (session.rotatedAt) {
      return this.rotatedAgain(session, request.refreshToken, device);
    }

    if (session.expiresAt <= new Date()) {
      await this.prisma
        .unscoped('before a tenant')
        .deviceSession.delete({ where: { id: session.id } });
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Session has expired',
      });
    }

    const user = await this.activeUser(session.userId);
    // Before the transaction, so nothing slow follows the commit: an answer
    // that outlives the gateway's deadline after the rotation commits leaves
    // the client holding a spent token.
    const answered = await this.answeredUser(user);
    const refreshToken = generateSecureToken();
    const successorId = randomUUID();
    // Sealed under a key only the presented token derives, so a second
    // presentation of it within the window can get this same successor.
    const sealed = sealSuccessor(
      refreshToken,
      request.refreshToken,
      session.id,
    );

    const spent = await this.prisma
      .unscoped('before a tenant')
      .$transaction(async (tx) => {
        // The old row is retained, marked spent, so a later replay is
        // DETECTABLE. Deleting it would make replay indistinguishable from an
        // unknown token.
        //
        // Spent only if still unspent: of two refreshes presenting the same
        // token at once, exactly one wins here, and the other creates nothing
        // (the transaction ends before the successor), so a family never forks
        // into two live successors. `rotated_at` is the database's clock, the
        // one the re-answer window is read against.
        const count = await tx.$executeRaw`
          UPDATE device_sessions
             SET rotated_at = now(),
                 updated_at = now(),
                 successor_id = ${successorId}::uuid,
                 successor_sealed = ${sealed}
           WHERE id = ${session.id}::uuid
             AND rotated_at IS NULL`;
        if (count === 0) return false;

        // This row was itself a successor: once it is used, its predecessor's
        // re-answer is over.
        await tx.deviceSession.updateMany({
          where: { successorId: session.id },
          data: { successorSealed: null },
        });

        await tx.deviceSession.create({
          data: {
            id: successorId,
            userId: session.userId,
            familyId: session.familyId,
            refreshTokenHash: hashToken(refreshToken),
            deviceName: session.deviceName,
            ipAddress: device.ip,
            userAgent: device.userAgent,
            // The link to a remembered device rides along with the family; the
            // trust itself lives in `trusted_devices`, so nothing unique is
            // copied and a remembered session refreshes like any other.
            trustedDeviceId: session.trustedDeviceId,
            expiresAt: addDays(new Date(), this.REFRESH_TOKEN_TTL_DAYS),
          },
        });
        return true;
      });
    // Lost the race to a refresh presenting the same token: that one rotated
    // it, so this presentation is a second one.
    if (!spent) return this.rotatedAgain(session, request.refreshToken, device);

    return {
      accessToken: this.generateAccessToken(
        this.buildJwtPayload(user, session.familyId),
      ),
      refreshToken,
      user: answered,
      reanswered: false,
    };
  }

  /**
   * A rotated refresh token presented again. Within
   * `REFRESH_REANSWER_WINDOW_MS` of its rotation, while its successor is
   * unused, it is answered with that same successor (the retry of a lost
   * answer, or a second tab): a fresh access token, the same refresh token,
   * nothing extended. Otherwise it is a replay.
   *
   * @throws RpcException UNAUTHENTICATED when it is a replay.
   */
  private async rotatedAgain(
    session: { id: string; userId: string; familyId: string },
    presentedToken: string,
    device: RequestOrigin,
  ): Promise<RefreshTokenResponse> {
    const [found] = await this.prisma.unscoped('before a tenant').$queryRaw<
      { sealed: Uint8Array; hash: string }[]
    >`
      SELECT rotated.successor_sealed AS sealed,
             successor.refresh_token_hash AS hash
        FROM device_sessions rotated
        JOIN device_sessions successor
          ON successor.id = rotated.successor_id
       WHERE rotated.id = ${session.id}::uuid
         AND rotated.successor_sealed IS NOT NULL
         AND successor.rotated_at IS NULL
         AND rotated.rotated_at >
             now() - ${REFRESH_REANSWER_WINDOW_MS} * interval '1 millisecond'`;
    // A seal the presented token can't open is a replay, never a crash.
    const successor = found
      ? openSuccessor(found.sealed, presentedToken, session.id)
      : null;
    if (!successor || hashToken(successor) !== found?.hash) {
      return this.replayed(session, device);
    }

    const user = await this.activeUser(session.userId);
    const answered = await this.answeredUser(user);
    // A log line, not an audit row: a second tab re-answers routinely, and
    // the tenant's audit log would fill with entries that mean nothing there.
    this.logger.log(
      `Refresh token presented again within the window for user ${user.id}; ` +
        `answered with the same successor in family ${session.familyId}`,
    );

    return {
      accessToken: this.generateAccessToken(
        this.buildJwtPayload(user, session.familyId),
      ),
      refreshToken: successor,
      user: answered,
      reanswered: true,
    };
  }

  /**
   * A spent refresh token presented again past its window, or after its
   * successor was used: burns the whole family, and the trust of the device it
   * names. Whoever replayed it likely holds that device's cookie too, so the
   * next sign-in there asks for the code.
   *
   * @throws RpcException UNAUTHENTICATED, always.
   */
  private async replayed(
    session: { userId: string; familyId: string },
    device: RequestOrigin,
  ): Promise<never> {
    await this.sessionsService.revokeFamily(session.familyId);
    this.logger.warn(
      `Refresh token reuse detected for user ${session.userId}; ` +
        `revoked session family ${session.familyId}`,
    );
    const user = await this.prisma.unscoped('before a tenant').user.findUnique({
      where: { id: session.userId },
      select: {
        id: true,
        organizationId: true,
        isSuperAdmin: true,
        isEmailVerified: true,
      },
    });
    if (user) {
      this.audit.record(this.actorOf(user, device), {
        action: AuditAction.REFRESH_TOKEN_REPLAYED,
        resourceType: AuditResourceType.USER,
        resourceId: user.id,
        metadata: { familyId: session.familyId },
      });
    }

    throw new RpcException({
      code: status.UNAUTHENTICATED,
      message: REFRESH_REPLAYED_MESSAGE,
    });
  }

  /**
   * The session's user, or the end of every session it has: locked or deleted
   * mid-session, the refresh is where that takes effect, and its access tokens
   * stop now that their families are marked. Trust goes with the sessions, as
   * it does wherever every session ends.
   *
   * @throws RpcException UNAUTHENTICATED when the account is gone or locked.
   */
  private async activeUser(userId: string): Promise<UserWithAccess> {
    const user = await this.prisma.unscoped('before a tenant').user.findUnique({
      where: { id: userId, deletedAt: null },
      include: USER_WITH_ACCESS,
    });
    if (!user || user.isLocked) {
      await this.sessionsService.revokeAllForUser(userId);
      throw new RpcException({
        code: status.UNAUTHENTICATED,
        message: 'Account is no longer active',
      });
    }
    return user;
  }

  /** The user as a session answer carries it, the avatar's URL resolved. */
  private async answeredUser(user: UserWithAccess): Promise<UserResponse> {
    return toUserResponse(
      user,
      // Pre-auth path: no CallerContext exists yet, so the tenant comes
      // from the row. See `resolveOwnReadUrls`.
      await this.storage.resolveOwnReadUrls(
        user.avatarUrl ? [user.avatarUrl] : [],
        user.organizationId,
        user.id,
      ),
    );
  }

  /**
   * The audit actor for a refresh, which has no CallerContext of its own: the
   * session's user, in their organization (null for a Super Admin).
   */
  private actorOf(
    user: {
      id: string;
      organizationId: string | null;
      isSuperAdmin: boolean;
      isEmailVerified: boolean;
    },
    device: RequestOrigin,
  ): CallerContext {
    return {
      ip: device.ip,
      userAgent: device.userAgent,
      sub: user.id,
      organizationId: user.organizationId,
      isSuperAdmin: user.isSuperAdmin,
      departmentIds: [],
      permissionCodes: [],
      isEmailVerified: user.isEmailVerified,
    };
  }

  /**
   * Mint the access/refresh pair and record the session.
   *
   * The refresh token is opaque random bytes, NOT a JWT. That is the whole
   * point: it is looked up in `device_sessions` on every use and can therefore
   * be revoked instantly, whereas a JWT validates itself and stays valid until
   * it expires no matter what the server wants.
   */
  async issueSession(
    user: UserWithAccess,
    device: RequestOrigin & {
      name?: string;
      trustedDeviceId?: string;
      /**
       * Remember this device: a `trusted_devices` row created with the session
       * in one transaction, and its raw token returned. Only
       * `authenticateTwoFactor` passes it, after a passed challenge and the
       * person's explicit consent: the only place a device token is minted.
       */
      trust?: boolean;
    },
  ): Promise<IssuedSession> {
    // Before the transaction, so nothing slow follows the commit: a session
    // whose answer is lost leaves the client without it.
    const answered = toUserResponse(
      user,
      // Pre-auth path: no CallerContext exists yet, so the tenant comes
      // from the row. See `resolveOwnReadUrls`.
      await this.storage.resolveOwnReadUrls(
        user.avatarUrl ? [user.avatarUrl] : [],
        user.organizationId,
        user.id,
      ),
    );
    const refreshToken = generateSecureToken();
    const deviceToken = device.trust ? generateSecureToken() : undefined;

    const session = await this.prisma
      .unscoped('before a tenant')
      .$transaction(async (tx) => {
        // A `trusted_devices` row of its own, which outlives the session: a
        // sign-out ends the session and keeps the trust. `trustedUntil` is
        // capped at the trust horizon, not the session's longer expiry.
        const trusted = deviceToken
          ? await tx.trustedDevice.create({
              data: {
                userId: user.id,
                tokenHash: hashToken(deviceToken),
                deviceName: device.name,
                trustedUntil: addDays(new Date(), this.TRUSTED_DEVICE_TTL_DAYS),
              },
              select: { id: true },
            })
          : null;
        const created = await tx.deviceSession.create({
          data: {
            userId: user.id,
            refreshTokenHash: hashToken(refreshToken),
            deviceName: device.name,
            ipAddress: device.ip,
            userAgent: device.userAgent,
            // The device trusted just now, or the remembered device the
            // sign-in skipped the code on. Trust itself is granted only after
            // a passed two-step challenge with explicit consent (`trust`).
            trustedDeviceId: trusted?.id ?? device.trustedDeviceId,
            expiresAt: addDays(new Date(), this.REFRESH_TOKEN_TTL_DAYS),
          },
          select: { id: true, familyId: true },
        });

        await tx.user.update({
          where: { id: user.id },
          data: { lastLoginAt: new Date() },
        });

        return created;
      });
    // Signed once the row exists: the token names its family.
    const accessToken = this.generateAccessToken(
      this.buildJwtPayload(user, session.familyId),
    );

    return {
      accessToken,
      refreshToken,
      deviceToken,
      user: answered,
    };
  }

  /** Loads a user with everything the JWT payload and mapper need. */
  async loadUserForAuth(userId: string): Promise<UserWithAccess> {
    const user = await this.prisma.unscoped('before a tenant').user.findUnique({
      where: { id: userId, deletedAt: null },
      include: USER_WITH_ACCESS,
    });
    if (!user) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'User not found',
      });
    }

    return user;
  }

  /**
   * Step 1 of the reset flow. ALWAYS succeeds, whether or not the address
   * exists — otherwise this endpoint is the account-enumeration oracle avoided
   * everywhere else.
   */
  async forgotPassword(
    request: ForgotPasswordRequest,
    device: RequestOrigin,
  ): Promise<ForgotPasswordResponse> {
    const email = normalizeEmail(request.email);
    const started = performance.now();

    // findMany: one address may hold accounts in several tenants, and each
    // needs its own reset token.
    const users = await this.prisma.unscoped('before a tenant').user.findMany({
      where: { email, deletedAt: null },
      select: {
        id: true,
        email: true,
        fullName: true,
        isLocked: true,
        organization: { select: { name: true } },
      },
    });

    // Unchanged contract: ALWAYS accepted, whether or not anything matched.
    // Throwing NOT_FOUND here — as this used to — turns the endpoint into an
    // account-enumeration oracle, and a locked account must not be
    // distinguishable from a missing one either. Nor its time: every path
    // finishes no sooner than FORGOT_PASSWORD_FLOOR_MS.
    if (users.length === 0) {
      await untilElapsed(started, FORGOT_PASSWORD_FLOOR_MS);
      return {};
    }

    const links = await Promise.all(
      users
        .filter((user) => !user.isLocked)
        .map(async (user) => ({
          organizationName: user.organization?.name ?? 'your account',
          url: await this.issueResetToken(user.id, device),
        })),
    );

    if (links.length === 0) {
      await untilElapsed(started, FORGOT_PASSWORD_FLOOR_MS);
      return {};
    }

    // ONE email with one labeled link per organization, not N near-identical
    // messages the recipient cannot tell apart.
    this.notifications.sendEmail({
      template: EmailTemplateName.PASSWORD_RESET,
      to: users[0].email,
      data: {
        fullName: users[0].fullName,
        links,
        expiresInMinutes: this.PASSWORD_RESET_TTL_MINUTES,
        origin: device,
      },
    });

    await untilElapsed(started, FORGOT_PASSWORD_FLOOR_MS);
    return {};
  }

  /**
   * Issues one reset token and returns the SPA link carrying it.
   *
   * The link points at the SPA, not the API — a mail client can only issue a
   * GET, so it has to land on a page where a new password can be typed. That
   * page then calls GET /auth/password/reset/:token to pre-validate and
   * POST /auth/password/reset to submit. The path comes from the shared
   * WEB_ROUTES map so the link and the SPA router cannot drift apart.
   */
  private async issueResetToken(
    userId: string,
    device: RequestOrigin,
    welcome = false,
  ): Promise<string> {
    const token = generateSecureToken();

    await this.prisma.unscoped('before a tenant').$transaction(async (tx) => {
      // Five clicks on "forgot password" must not leave five live tokens.
      await tx.passwordResetToken.updateMany({
        where: { userId, isUsed: false },
        data: { isUsed: true },
      });

      await tx.passwordResetToken.create({
        data: {
          userId,
          // Only the hash is stored. The raw token exists in the email and
          // nowhere else.
          tokenHash: hashToken(token),
          ipAddress: device.ip,
          userAgent: device.userAgent,
          expiresAt: welcome
            ? addDays(new Date(), this.WELCOME_LINK_TTL_DAYS)
            : addMinutes(new Date(), this.PASSWORD_RESET_TTL_MINUTES),
          verifiesEmail: welcome,
        },
      });
    });

    return `${this.APP_WEB_URL}${WEB_ROUTES.resetPassword}?token=${encodeURIComponent(token)}`;
  }

  /**
   * A new organization's first admin has no password: their welcome email's
   * link sets one through the reset page, lives as long as an invitation
   * (`INVITATION_TTL_DAYS`), and marks the address verified.
   */
  async issueWelcomeLink(
    userId: string,
    device: RequestOrigin,
  ): Promise<{ url: string; expiresInDays: number }> {
    return {
      url: await this.issueResetToken(userId, device, true),
      expiresInDays: this.WELCOME_LINK_TTL_DAYS,
    };
  }

  /**
   * Pre-flight for the reset form, so the UI can show 410 Gone before the user
   * types a new password into a dead form.
   */
  async validatePasswordResetToken(
    request: ValidatePasswordResetTokenRequest,
  ): Promise<ValidatePasswordResetTokenResponse> {
    const record = await this.findUsablePasswordResetToken(request.token);
    if (!record) return { valid: false };

    // Masked: a stolen token must not become a way to read addresses out of
    // the database.
    return { valid: true, email: maskEmail(record.user.email) };
  }

  /**
   * Step 2 of the reset flow. One transaction, three effects — and the third
   * is the one that matters.
   */
  async resetPassword(
    request: ResetPasswordRequest,
  ): Promise<ResetPasswordResponse> {
    const record = await this.findUsablePasswordResetToken(request.token);
    if (!record) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: 'Password reset link is invalid or has expired',
      });
    }

    const passwordHash = await bcrypt.hash(
      request.newPassword,
      this.BCRYPT_ROUNDS,
    );

    const reset = await this.prisma
      .unscoped('before a tenant')
      .$transaction(async (tx) => {
        // A first password counts toward the address's cap, as an account
        // born with one does: the token proves its holder owns the address.
        const target = await tx.user.findUniqueOrThrow({
          where: { id: record.userId },
          select: { email: true, passwordHash: true },
        });
        if (!target.passwordHash) await refuseOverAccountCap(tx, target.email);

        // Invalidate all reset tokens for this user (including the one used)
        await tx.passwordResetToken.updateMany({
          where: { userId: record.userId },
          data: { isUsed: true },
        });

        await tx.user.update({
          where: { id: record.userId },
          data: {
            passwordHash,
            ...(record.verifiesEmail ? { isEmailVerified: true } : {}),
          },
        });

        // The point of the whole flow. A reset that leaves the attacker's
        // session alive accomplishes nothing — and that includes their trusted
        // devices, which would otherwise let them back in without 2FA.
        const families = await tx.deviceSession.findMany({
          where: { userId: record.userId },
          select: { familyId: true },
          distinct: ['familyId'],
        });
        const { count } = await tx.deviceSession.deleteMany({
          where: { userId: record.userId },
        });
        // Trust lives apart from the sessions now, so it goes on its own.
        await tx.trustedDevice.deleteMany({ where: { userId: record.userId } });

        return { count, families: families.map(({ familyId }) => familyId) };
      });
    // After the commit: their access tokens stop now, not at expiry.
    await this.sessionsService.markRevoked(reset.families);

    return { revokedSessionCount: reset.count };
  }

  /**
   * "Remember this device for 30 days" — suppresses the 2FA prompt.
   *
   * Identified ONLY by a secret the server issued and the client stores in its
   * own HttpOnly cookie. Never by `deviceName` or the user-agent: those are
   * attacker-supplied strings, so trusting them would mean anyone who guesses
   * that the victim uses "Chrome on macOS" skips 2FA entirely.
   *
   * The lookup is a plain indexed read because `tokenHash` is SHA-256 of the
   * presented value — deterministic, and therefore findable. A match is the
   * device's row, which the new session then names; using it stamps
   * `lastUsedAt`.
   */
  private async findTrustedDevice(
    userId: string,
    deviceTokens: string[],
  ): Promise<{ id: string } | null> {
    if (deviceTokens.length === 0) return null;

    // Matched against THIS user's rows only: another account's token in the
    // browser's list (or one planted there) counts for nobody but its owner.
    const trusted = await this.prisma
      .unscoped('before a tenant')
      .trustedDevice.findFirst({
        where: {
          userId,
          tokenHash: { in: deviceTokens.map(hashToken) },
          trustedUntil: { gt: new Date() },
        },
        select: { id: true },
      });
    if (!trusted) return null;

    // `updateMany`, and its count decides: a device forgotten or pruned between
    // the find and here is simply not trusted, rather than an update of a
    // missing row failing the sign-in.
    const { count } = await this.prisma
      .unscoped('before a tenant')
      .trustedDevice.updateMany({
        where: { id: trusted.id, trustedUntil: { gt: new Date() } },
        data: { lastUsedAt: new Date() },
      });
    return count === 1 ? trusted : null;
  }

  /** Shared lookup: unused, unexpired, and belonging to a live account. */
  private async findUsablePasswordResetToken(token: string) {
    if (!token) return null;

    return this.prisma
      .unscoped('before a tenant')
      .passwordResetToken.findFirst({
        where: {
          tokenHash: hashToken(token),
          isUsed: false,
          expiresAt: { gt: new Date() },
          user: { deletedAt: null, isLocked: false },
        },
        include: { user: { select: { email: true } } },
      });
  }

  /** The access token's claims; `sid` is the session family it belongs to. */
  private buildJwtPayload(user: UserWithAccess, sid: string): JwtPayload {
    return {
      sub: user.id,
      sid,
      organizationId: user.organizationId,
      isSuperAdmin: user.isSuperAdmin,
      departmentIds: user.userDepartments.map((ud) => ud.departmentId),
      isEmailVerified: user.isEmailVerified,
      // Shared with UserService.GetUserPermissions. Two copies of this would
      // drift silently: the token would grant a set the "what can this user
      // do?" endpoint disagrees with, and only one of them decides reality.
      permissionCodes: flattenPermissionCodes(user.roles),
    };
  }

  private generateAccessToken(payload: JwtPayload): string {
    // TTL comes from AuthModule; setting expiresIn here would override it.
    return this.jwtService.sign(payload);
  }

  /**
   * Short-lived proof that these user ids already passed a password check.
   *
   * Without it, `POST /auth/login/tenant` would accept any organizationId for
   * any address and become exactly the "which tenants own this address?" oracle
   * the two-step flow exists to prevent.
   *
   * Signed with the 2FA keypair rather than a third one: same trust domain —
   * pre-authentication, short-lived, minted and verified only by this service.
   * `purpose` is the discriminant that stops a 2FA token being presented here
   * and vice versa, the same job `is2faPending` does for the other.
   */
  private generateTenantSelectionToken(userIds: string[]): string {
    return this.jwtService.sign(
      {
        userIds,
        purpose: 'tenant_selection',
      } satisfies TenantSelectionJwtPayload,
      {
        privateKey: this.JWT_2FA_PRIVATE_KEY,
        algorithm: JWT_ALGORITHM,
        expiresIn: this.JWT_TENANT_SELECTION_EXPIRES_IN,
      } as JwtSignOptions,
    );
  }

  /**
   * The 2FA challenge token: RS256, signed with its OWN key pair.
   *
   * Its own, not the access token's, and that is the point — the SIGNATURE now
   * distinguishes the two token types, so a challenge token simply does not
   * verify where an access token is expected. Sharing one pair worked but left
   * the `is2faPending` claim checks load-bearing: one forgotten check anywhere
   * and a half-authenticated caller passes as a complete one. Separate keys make
   * those checks defense-in-depth instead of the only line of defense, and let
   * either pair be rotated without invalidating the other's tokens.
   */
  private generate2faToken(userId: string): string {
    return this.jwtService.sign(
      {
        sub: userId,
        is2faPending: true,
      } satisfies TwoFactorJwtPayload,
      {
        privateKey: this.JWT_2FA_PRIVATE_KEY,
        algorithm: JWT_ALGORITHM,
        expiresIn: this.JWT_2FA_EXPIRES_IN,
      } as JwtSignOptions,
    );
  }

  /**
   * Backfills profile fields Google can supply and we do not have yet.
   *
   * Only ever FILLS GAPS: a name the user has since edited here is never
   * overwritten from their Google profile, because ours is the more deliberate
   * choice.
   *
   * `avatar_url` is deliberately NOT backfilled. It holds an internal storage
   * object path, and `identity.avatarUrl` is Google's CDN URL — a different
   * kind of value entirely. Storing it made the column mean two things, so
   * `organizationIdFromObjectPath` and `resolveReadUrls` silently mishandled
   * those rows, and replacing such an avatar emitted an external URL as an
   * `objectPath` to storage-service's delete path. A Google user has no avatar
   * until they upload one through presign -> confirm.
   */
  private async linkGoogleIdentity(
    user: UserWithAccess,
    identity: GoogleIdentity,
  ): Promise<UserWithAccess> {
    const patch: Prisma.UserUpdateInput = {};

    // Google has already verified the address, so our own email OTP is
    // redundant for this user.
    if (!user.isEmailVerified && identity.emailVerified) {
      patch.isEmailVerified = true;
    }

    if (Object.keys(patch).length === 0) return user;

    // Write, then re-read. A write carrying a multi-relation include makes
    // Prisma open an implicit transaction and load the relations concurrently
    // on its one connection — the pg deprecation. Two plain statements instead.
    await this.prisma.unscoped('before a tenant').user.update({
      where: { id: user.id },
      data: patch,
      select: { id: true },
    });

    return this.prisma.unscoped('before a tenant').user.findUniqueOrThrow({
      where: { id: user.id },
      include: USER_WITH_ACCESS,
    });
  }

  /**
   * First Google sign-in: creates the account under the same tenant-resolution
   * and founder rules as `register()` (`signUpTerms`): whoever creates the
   * organization is its Org Admin, and whoever joins one by domain is an End
   * User.
   */
  private async createUserFromGoogle(
    identity: GoogleIdentity,
    device: RequestOrigin,
    emailDomain: string,
  ): Promise<UserWithAccess> {
    const created = await this.prisma
      .unscoped('before a tenant')
      .$transaction(async (tx) => {
        // **Bound to a name rather than left inline.** Whether this sign-up
        // found the tenant or created it decides the role and the seat alarm
        // (`signUpTerms`), and an inline `findFirst() || create()` would discard
        // which branch ran.
        const existingOrg = await this.soleOrganizationAllowing(
          tx,
          emailDomain,
        );

        const org =
          existingOrg ||
          (await tx.organization.create({
            data: {
              // The same free tier as password registration. Two sign-up paths
              // that provisioned differently would be a difference nobody chose.
              ...FREE_TIER_ORGANIZATION_GRANTS,
              name: `Workspace for ${identity.email}`,
              slug: await this.freeSlug(tx, identity.email),
              status: OrgStatus.PENDING_ONBOARDING,
              // Empty, as password registration founds one: see there.
              allowedEmailDomains: [],
            },
            select: { id: true, name: true },
          }));

        const { roleId, seatAlarm } = await this.signUpTerms(existingOrg, tx);

        const user = await tx.user.create({
          data: {
            organizationId: org.id,
            email: identity.email,
            // Google may withhold the name; the local part is a usable stand-in
            // and fullName is NOT NULL. Same helper the inbound-email path uses,
            // because it is the same question with a different provider.
            fullName:
              identity.fullName ??
              extractEmailLocalPart(identity.email) ??
              identity.email,
            // No `avatarUrl` — see linkGoogleIdentity. Google's CDN URL is not a
            // storage object path, and this column holds only the latter.
            passwordHash: null,
            isEmailVerified: identity.emailVerified,
            roles: { connect: { id: roleId } },
          },
          select: { id: true },
        });

        return { userId: user.id, organizationName: org.name, seatAlarm };
      });

    this.fireSeatAlarm(created.seatAlarm);

    // Hydrated AFTER the transaction. Unlike the password path, the relations
    // really are needed here — buildJwtPayload reads them — so the read stays,
    // it just moves off the transaction's single pinned connection, where the
    // include's concurrent relation loads had to queue behind one another.
    const user = await this.prisma
      .unscoped('before a tenant')
      .user.findUniqueOrThrow({
        where: { id: created.userId },
        include: USER_WITH_ACCESS,
      });

    this.notifications.sendEmail({
      template: EmailTemplateName.WELCOME,
      to: user.email,
      data: {
        fullName: user.fullName,
        organizationName: created.organizationName,
        origin: device,
      },
    });

    return user;
  }
}

/**
 * A sign-in request whose device-token list may be left out. The wire always
 * carries it (an empty list when the browser remembers nobody); in-process
 * callers, such as the specs, needn't spell out an empty one.
 */
type SignIn<T extends { deviceTokens: string[] }> = Omit<T, 'deviceTokens'> & {
  deviceTokens?: string[];
};

/**
 * The device tokens a sign-in presents: the browser's list (`device_tokens`),
 * plus the superseded single field a gateway of the previous release still
 * sends. Deduplicated, and **truncated to the newest
 * `MAX_REMEMBERED_ACCOUNTS_PER_BROWSER`**: the gateway never sends more, so a
 * longer list came from somewhere else, and refusing the sign-in would fail a
 * person over a cookie they can't see; truncating keeps the lookup bounded.
 *
 * @example deviceTokensOf({ deviceTokens: ['a', 'b'], deviceToken: 'b' }) // ['a', 'b']
 */
export function deviceTokensOf(request: {
  deviceTokens?: string[];
  deviceToken?: string;
}): string[] {
  const all = [
    ...(request.deviceTokens ?? []),
    ...(request.deviceToken ? [request.deviceToken] : []),
  ].filter((token) => token.length > 0);
  return [...new Set(all)].slice(-MAX_REMEMBERED_ACCOUNTS_PER_BROWSER);
}
