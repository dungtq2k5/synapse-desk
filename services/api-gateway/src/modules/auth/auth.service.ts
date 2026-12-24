import { grpcDetailsOf } from '@synapsedesk/nest-common';
import { Injectable } from '@nestjs/common';
import {
  REFRESH_REPLAYED_MESSAGE,
  RequestContext,
  RequestOrigin,
} from '@synapsedesk/contracts';
import { grpcCodeOf } from '../../common/grpc/base-grpc.client';
import { MetricsRegistry } from '../metrics/metrics.registry';
import { AuthServiceGrpcClient } from './auth-service-grpc.client';
import {
  type LoginResult,
  type RefreshResult,
  toLoginResult,
  toRefreshResult,
  toRegisterResponseDto,
  toValidatePasswordResetTokenResponseDto,
} from './auth.mapper';
import { RegisterDto } from '../auth/dto/rest/register.dto';
import { RegisterResponseDto } from '../auth/dto/rest/register-response.dto';
import { LoginDto, LoginWithTenantDto } from './dto/rest/login.dto';
import { GoogleSignInDto } from './dto/rest/google-sign-in.dto';
import {
  LogoutAllResponseDto,
  LogoutResponseDto,
} from './dto/rest/logout-response.dto';
import { ChangePasswordDto } from './dto/rest/reset-password.dto';
import {
  ChangePasswordResponseDto,
  ResetPasswordResponseDto,
  ValidatePasswordResetTokenResponseDto,
} from './dto/rest/reset-password-response.dto';

export type { LoginResult, RefreshResult } from './auth.mapper';

/** What a refresh came to, as `auth_refresh_total` counts it. */
export type RefreshOutcome =
  'rotated' | 'reanswered' | 'replayed' | 'refused' | 'failed';

/**
 * A failed refresh's outcome: a 401 carrying auth's replay message is a
 * replay, any other 401 a refusal, and anything else (a deadline, an outage)
 * an answer that never came.
 *
 * @example refreshFailureOutcome({ code: 16, details: 'Session has expired' }) // 'refused'
 */
export function refreshFailureOutcome(error: unknown): RefreshOutcome {
  if (grpcCodeOf(error) !== 'UNAUTHENTICATED') return 'failed';
  return grpcDetailsOf(error) === REFRESH_REPLAYED_MESSAGE
    ? 'replayed'
    : 'refused';
}

/** The gateway's auth surface. Returns REST DTOs; the wire stays in the client. */
@Injectable()
export class AuthService {
  constructor(
    private readonly authGrpcClient: AuthServiceGrpcClient,
    private readonly metrics: MetricsRegistry,
  ) {}

  async register(
    dto: RegisterDto,
    origin: RequestOrigin,
  ): Promise<RegisterResponseDto> {
    return toRegisterResponseDto(
      await this.authGrpcClient.register(
        { email: dto.email, password: dto.password, fullName: dto.fullName },
        origin,
      ),
    );
  }

  /** @param deviceTokens From the HttpOnly cookie's list, never from the request body. */
  async login(
    dto: LoginDto,
    origin: RequestOrigin,
    deviceTokens: string[],
  ): Promise<LoginResult> {
    return toLoginResult(
      await this.authGrpcClient.login(
        {
          email: dto.email,
          password: dto.password,
          deviceName: dto.deviceName,
          deviceTokens,
        },
        origin,
      ),
    );
  }

  async googleSignIn(
    dto: GoogleSignInDto,
    origin: RequestOrigin,
    deviceTokens: string[],
  ): Promise<LoginResult> {
    return toLoginResult(
      await this.authGrpcClient.googleSignIn(
        { idToken: dto.idToken, deviceName: dto.deviceName, deviceTokens },
        origin,
      ),
    );
  }

  async loginWithTenant(
    dto: LoginWithTenantDto,
    tenantSelectionToken: string,
    origin: RequestOrigin,
    deviceTokens: string[],
  ): Promise<LoginResult> {
    return toLoginResult(
      await this.authGrpcClient.loginWithTenant(
        {
          tenantSelectionToken,
          organizationId: dto.organizationId,
          deviceName: dto.deviceName,
          deviceTokens,
        },
        origin,
      ),
    );
  }

  logout(
    refreshToken: string,
    allDevices: boolean,
    origin: RequestOrigin,
  ): Promise<LogoutResponseDto> {
    return this.authGrpcClient.logout(refreshToken, allDevices, origin);
  }

  logoutAll(context: RequestContext): Promise<LogoutAllResponseDto> {
    return this.authGrpcClient.logoutAll(context);
  }

  /** @param refreshToken Identifies the ONE session the change spares. */
  changePassword(
    dto: ChangePasswordDto,
    refreshToken: string | undefined,
    context: RequestContext,
  ): Promise<ChangePasswordResponseDto> {
    return this.authGrpcClient.changePassword(
      {
        currentPassword: dto.currentPassword,
        newPassword: dto.newPassword,
        refreshToken,
      },
      context,
    );
  }

  /** Refreshes the session, counting the outcome in `auth_refresh_total`. */
  async refreshToken(
    refreshToken: string,
    origin: RequestOrigin,
  ): Promise<RefreshResult> {
    let response: Awaited<ReturnType<AuthServiceGrpcClient['refreshToken']>>;
    try {
      response = await this.authGrpcClient.refreshToken(refreshToken, origin);
    } catch (error) {
      this.metrics.authRefresh.inc({ outcome: refreshFailureOutcome(error) });
      throw error;
    }
    const outcome: RefreshOutcome = response.reanswered
      ? 'reanswered'
      : 'rotated';
    this.metrics.authRefresh.inc({ outcome });
    return toRefreshResult(response);
  }

  forgotPassword(email: string, origin: RequestOrigin): Promise<void> {
    return this.authGrpcClient.forgotPassword(email, origin);
  }

  async validatePasswordResetToken(
    token: string,
    origin: RequestOrigin,
  ): Promise<ValidatePasswordResetTokenResponseDto> {
    return toValidatePasswordResetTokenResponseDto(
      await this.authGrpcClient.validatePasswordResetToken(token, origin),
    );
  }

  resetPassword(
    token: string,
    newPassword: string,
    origin: RequestOrigin,
  ): Promise<ResetPasswordResponseDto> {
    return this.authGrpcClient.resetPassword(token, newPassword, origin);
  }
}
