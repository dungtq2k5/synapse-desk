import type { INestApplication } from '@nestjs/common';
import { ShutdownCoordinator } from './shutdown.coordinator';

/**
 * Shuts the app down on a signal, then ends the process: exit 0, or 1 when a
 * step of the {@link ShutdownCoordinator} failed or its deadline cut it.
 *
 * @example exitAfterShutdown(app); // in place of app.enableShutdownHooks()
 */
export function exitAfterShutdown(app: INestApplication): void {
  // Without `useProcessExit` Nest signals itself again after its hooks: that
  // reads as a crash, and a container's first process ignores it.
  app.enableShutdownHooks([], { useProcessExit: true });
  // Nest logs a hook that throws and exits 0. An `exit` listener has the last
  // word on the code, `process.exit(0)` included.
  const coordinator = app.get(ShutdownCoordinator);
  coordinator.onFailure = () => {
    process.once('exit', () => {
      process.exitCode = 1;
    });
  };
  // Not left to Nest: its own close waits for the servers, without a limit.
  coordinator.onDeadline = () => process.exit(1);
}
