import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { Request } from 'express';
import { readFileSync } from 'node:fs';
import {
  JwtPayload,
  MaybeJwtPayload,
  JWT_ALGORITHM,
} from '@synapsedesk/contracts';
import { RevokedSessionsService } from '../common/redis/revoked-sessions.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private readonly revokedSessions: RevokedSessionsService,
  ) {
    // Resolved before super() — the previous version read it inside the
    // extractor via `this.configService`, which is not available until after
    // super() returns.
    const cookieName = configService.getOrThrow<string>('JWT_ACCESS_NAME');

    super({
      /**
       * Cookie first, Authorization header second.
       *
       * The cookie stays the default because it is HttpOnly, so XSS cannot read
       * it. The Bearer header exists for callers with no cookie jar — mobile
       * clients, server-to-server integrations, curl in a test — where it is
       * the only option.
       *
       * Order matters: cookie-first means a request that somehow carries both
       * resolves to the browser's own session rather than an injected header.
       */
      jwtFromRequest: ExtractJwt.fromExtractors([
        (request: Request): string | null => {
          return (request?.cookies?.[cookieName] as string | undefined) || null;
        },
        ExtractJwt.fromAuthHeaderAsBearerToken(),
      ]),
      ignoreExpiration: false,
      secretOrKey: readFileSync(
        configService.getOrThrow<string>('JWT_ACCESS_PUBLIC_KEY_PATH'),
      ),
      algorithms: [JWT_ALGORITHM],
    });
  }

  async validate(payload: MaybeJwtPayload): Promise<JwtPayload> {
    // Rejects a 2FA CHALLENGE token presented as an access token. Redundant
    // today -- the two token types are signed by separate key pairs, so a
    // challenge token fails verification above and never reaches here -- but
    // kept: it costs one property read, and it still holds if the keys are ever
    // consolidated or a future token is minted from the 2FA key.
    if (payload.is2faPending) {
      throw new UnauthorizedException(
        'Two-factor challenge is not complete; finish it before using this token',
      );
    }

    // A signed-out device stops at once rather than when its token expires:
    // its next call is a 401, its refresh fails (the family is gone), and the
    // client lands on sign-in.
    if (await this.revokedSessions.isRevoked(payload.sid)) {
      throw new UnauthorizedException();
    }

    // Passport attaches this to req.user
    return payload as JwtPayload;
  }
}
