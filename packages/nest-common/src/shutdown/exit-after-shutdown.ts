import type { INestApplication } from '@nestjs/common';
import { ShutdownCoordinator } from './shutdown.coordinator';

/**
 * Shuts the app down on a signal, then ends the process: exit 0, or 1 when a
 * step of the {@link ShutdownCoordinator} failed.
 *
 * @example exitAfterShutdown(app); // in place of app.enableShutdownHooks()
 */
export function exitAfterShutdown(app: INestApplication): void {
  // Without `useProcessExit` Nest signals itself again after its hooks: that
  // reads as a crash, and a container's first process ignores it.
  app.enableShutdownHooks([], { useProcessExit: true });
  // Nest logs a hook that throws and exits 0. An `exit` listener has the last
  // word on the code, `process.exit(0)` included.
  app.get(ShutdownCoordinator).onFailure = () => {
    process.once('exit', () => {
      process.exitCode = 1;
    });
  };
}
