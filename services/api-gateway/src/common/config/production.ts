import type { ConfigService } from '@nestjs/config';
import type { NodeEnv } from '@synapsedesk/contracts';

/**
 * Whether this is a production process: what hides an internal error's text and
 * marks a cookie `Secure`.
 *
 * @example this.isProduction = isProduction(configService);
 */
export function isProduction(configService: ConfigService): boolean {
  return configService.getOrThrow<NodeEnv>('NODE_ENV') === 'production';
}
