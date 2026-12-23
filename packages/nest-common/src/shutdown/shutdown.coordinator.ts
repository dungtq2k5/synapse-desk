import { Injectable, Logger } from '@nestjs/common';
import { formatErrorMsg } from '../utils/format-error';
import { backgroundWorkDone } from './background-work';

/**
 * The phases of a shutdown, in the order they run.
 *
 * 1. `readiness`: the readiness check turns red and stays red.
 * 2. (the grace period: the load balancer stops sending)
 * 3. `accepting`: the servers stop accepting (HTTP, gRPC, NATS, sockets),
 *    letting what's in flight finish.
 * 4. `work`: the work stops: JetStream consumers, BullMQ workers after their
 *    current job, then whatever `inBackground` started.
 * 5. `messaging`: the JetStream connection drains, after its consumers.
 * 6. `database`: Prisma.
 * 7. `stores`: the Redis clients, last.
 */
export const SHUTDOWN_PHASES = [
  'readiness',
  'accepting',
  'work',
  'messaging',
  'database',
  'stores',
] as const;

export type ShutdownPhase = (typeof SHUTDOWN_PHASES)[number];

/** How long readiness is red before the servers stop accepting, by default. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

/**
 * A server transport that closes gracefully: in-flight calls (gRPC) and
 * handlers (NATS) get up to 10 s to finish before the close is forced.
 * Spread into each `connectMicroservice` server's options.
 */
export const DRAINING_SERVER_OPTIONS = {
  gracefulShutdown: true,
  gracePeriod: 10_000,
} as const;

/**
 * A server transport with {@link DRAINING_SERVER_OPTIONS} added.
 *
 * @example app.connectMicroservice(draining(createNatsTransport(config)))
 */
export function draining<T extends { options?: object }>(transport: T): T {
  return {
    ...transport,
    options: { ...transport.options, ...DRAINING_SERVER_OPTIONS },
  };
}

type Step = { name: string; run: () => unknown };

/**
 * One owner per service for the shutdown order: every resource registers its
 * own close under a phase, and {@link run} runs the phases in order, each
 * step awaited, the steps of one phase in registration order. Nest's own hook
 * order (by module distance, and since Nest 12 by dependency depth) decides
 * nothing; `ShutdownTrigger` starts the run from the first hook Nest calls.
 *
 * A failing step is logged and the run goes on: a store that won't close must
 * not keep the rest open.
 *
 * @example coordinator.register('database', 'prisma', () => prisma.$disconnect())
 */
@Injectable()
export class ShutdownCoordinator {
  private readonly logger = new Logger('Shutdown');
  private readonly steps = new Map<ShutdownPhase, Step[]>(
    SHUTDOWN_PHASES.map((phase) => [phase, []]),
  );
  private running?: Promise<void>;
  /** `phase:name` of each step that ran, in order: what the lifecycle rows read. */
  readonly completed: string[] = [];
  /** Called once, at the end of a run in which a step failed. */
  onFailure?: () => void;

  /**
   * How long readiness stays red before the servers close, in ms: set at boot
   * from `SHUTDOWN_GRACE_MS`, and by a test that needs a window to look in.
   */
  graceMs: number;

  constructor(graceMs: number = DEFAULT_SHUTDOWN_GRACE_MS) {
    this.graceMs = graceMs;
  }

  register(phase: ShutdownPhase, name: string, run: () => unknown): void {
    this.steps.get(phase)!.push({ name, run });
  }

  /** Runs once; a second call waits for the first. */
  run(): Promise<void> {
    this.running ??= this.runPhases();

    return this.running;
  }

  private async runPhases(): Promise<void> {
    let failed = false;
    for (const phase of SHUTDOWN_PHASES) {
      for (const step of this.steps.get(phase)!) {
        try {
          await step.run();
        } catch (error) {
          failed = true;
          this.logger.error(
            `Shutdown step ${phase}:${step.name} failed: ${formatErrorMsg(error)}`,
          );
        }
        this.completed.push(`${phase}:${step.name}`);
      }
      if (phase === 'work') await backgroundWorkDone();
      if (phase === 'readiness' && this.graceMs > 0) {
        this.logger.log(
          `Readiness is red; waiting ${this.graceMs} ms before closing the servers`,
        );
        await new Promise((resolve) => setTimeout(resolve, this.graceMs));
      }
    }
    if (failed) this.onFailure?.();
  }
}
