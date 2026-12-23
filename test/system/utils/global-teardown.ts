/**
 * @file Reap the fleet, then the stores.
 *
 * Order matters: the services are killed first so nothing is still writing
 * schedules into Redis while it is being flushed. Reversed, a service's
 * shutdown could re-register a repeat entry after the flush and leave exactly
 * the mess known-gap #7 describes.
 *
 * It fails the run when a service didn't stop cleanly, naming it.
 */

import { stopFakeStripe } from './fake-stripe';
import { stopStack } from './stack';
import { resetStores } from './stores';

export default async function globalTeardown(): Promise<void> {
  const faults = await stopStack();
  await stopFakeStripe();
  await resetStores();
  // Last, so a fault leaves nothing behind.
  if (faults.length > 0) {
    throw new Error(
      `A service did not stop cleanly:\n${faults.map((line) => `  - ${line}`).join('\n')}`,
    );
  }
}
