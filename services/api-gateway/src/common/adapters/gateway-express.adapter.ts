import { ExpressAdapter } from '@nestjs/platform-express';

/**
 * Express, with Nest's 404 answering every unknown path, the global prefix's
 * and the root's alike.
 *
 * Nest mounts its not-found handler under the global prefix only, so a path
 * outside it (`/does-not-exist`) would fall through to Express's own HTML
 * page instead of the error envelope. Mounted once more at the root, behind
 * the prefix router and the excluded ops routes, it answers there too:
 * `404 { success: false, error: "Cannot GET /does-not-exist!" }`.
 *
 * @example NestFactory.create(AppModule, new GatewayExpressAdapter(), options)
 */
export class GatewayExpressAdapter extends ExpressAdapter {
  override setNotFoundHandler(
    ...args: Parameters<ExpressAdapter['setNotFoundHandler']>
  ): void {
    super.setNotFoundHandler(...args);
    const [handler, prefix] = args;
    if (prefix) this.use(handler);
  }
}
