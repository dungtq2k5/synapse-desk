import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { formatErrorMsg, assertTablesExist } from '@synapsedesk/nest-common';
import { PrismaService } from './prisma.service';

/**
 * Bootstrap DDL for ticket-service.
 *
 * Unlike auth-service's seeder, this one seeds no ROWS — Domain B has no
 * reference data, no system actor and no catalog. What it does is apply the
 * two constraints `schema.prisma` cannot express, and that is exactly why it
 * still has to exist and still has to run before the first request.
 *
 * Both are idempotent (`IF NOT EXISTS`), so running on every boot is safe and
 * running twice concurrently across replicas is safe. No advisory lock is
 * needed here for the same reason: `CREATE... IF NOT EXISTS` has no read-then-
 * write race to lose, whereas auth-service's row seeding did.
 */
@Injectable()
export class DatabaseSeeder implements OnApplicationBootstrap {
  private readonly logger = new Logger(DatabaseSeeder.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Schema objects and the seed cross every tenant by nature. */
  private get db() {
    return this.prisma.unscoped('schema');
  }

  /**
   * The schema objects, on EVERY boot.
   *
   * **There is no `SEED_ON_BOOTSTRAP` branch here any more, and there never
   * should have been one.** This service seeds no rows — `seed()` is
   * `assertSchemaExists()` plus DDL and nothing else — so the flag gated
   * nothing a person could want to skip while removing partial indexes and
   * CHECK constraints that Prisma cannot express and nothing else creates.
   * Every statement is `IF NOT EXISTS` or equivalent, so running it
   * unconditionally is idempotent by construction, which is why the flag was
   * never load-bearing here.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      // **The hook ASSERTS; it no longer applies.** ADR 0043 moved the schema
      // objects to the deploy step — `prisma migrate deploy` then
      // `src/schema-apply.ts`, both in the init container, both before this pod
      // is in the endpoint list. `CREATE INDEX` takes a `ShareLock` even when
      // `IF NOT EXISTS` makes it a no-op, and that lock queues behind any open
      // write transaction; on the boot path that wait sat in front of readiness.
      //
      // The check STAYS, and that is the load-bearing half: ADR 0042's
      // finding was a schema step that could be skipped without anything
      // noticing, and a boot path that fell silent along with the step would
      // recreate it. A service started outside Kubernetes gets no init
      // container, so this is the only thing between it and serving against an
      // unmigrated database.
      await this.assertSchemaExists();
    } catch (error) {
      // Serving traffic without these constraints is worse than not serving:
      // two concurrent reassigns would both succeed and the ticket would have
      // two live assignees with no way to tell which is real.
      this.logger.error(`Schema check failed: ${formatErrorMsg(error)}`);
      throw error;
    }
  }

  /**
   * Both halves — which here is one half: this service seeds no rows.
   *
   * **Kept deliberately, and not because five call sites would need editing.**
   * `seed()` means "put this database into the state a service expects", and
   * that sentence stays true the day this service grows rows;
   * `applySchemaObjects()` would not, and a fixture calling the narrower name
   * would keep compiling, keep passing, and silently stop applying them — the
   * same shape as the flag this phase removed, arriving through a rename.
   *
   * **The hook calls this same method for the reason `.env.test` turns the
   * hook off:** two seeding paths where one only sometimes runs is worse than
   * one. Inlining `applySchemaObjects()` into the hook while the fixtures call
   * `seed()` would recreate exactly that split. The chain is two levels here,
   * not three, and it exists so both callers reach the same code.
   */
  async seed(): Promise<void> {
    await this.applySchemaObjects();
  }

  /**
   * Everything Prisma cannot express, plus the check that the schema is there
   * at all. One name across all four services, so ADR 0039 and
   * `development-conventions.md` §7 can point at a method that exists.
   */
  async applySchemaObjects(): Promise<void> {
    await this.assertSchemaExists();

    const startedAt = Date.now();

    await this.applyPartialIndexes();
    await this.applyCheckConstraints();

    this.logger.log(`Schema seed completed in ${Date.now() - startedAt}ms`);
  }

  /**
   * Every table this service cannot start without — COUNTED, not probed.
   *
   * A single probe answers "is the database empty", and that is not the only
   * way a schema arrives incomplete: a schema step interrupted partway
   * leaves `tickets` present and the rest missing, which reads as success. The
   * expected set is small on purpose — the tables the seeder and the boot path
   * touch — because this is a smoke check, not a schema diff.
   */
  async assertSchemaExists(): Promise<void> {
    await assertTablesExist(this.db, [
      'tickets',
      'ticket_assignments',
      'ticket_messages',
    ]);
  }

  /**
   * The partial unique index `schema.prisma` cannot declare.
   *
   * Prisma has no syntax for `WHERE`, so `@@unique([ticketId])` would forbid a
   * ticket from having more than ONE assignment ever — destroying the history
   * the table exists for. Partial on `is_current = true` is what allows a full
   * audit trail alongside exactly one live row.
   *
   * This is not belt-and-braces over the service's own transaction. The service
   * closes the old row and opens the new one in one transaction, which is
   * correct in isolation — but two concurrent transactions both read "no
   * current assignment" and both insert. Only the index makes one of them lose.
   */
  private async applyPartialIndexes(): Promise<void> {
    await this.db.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ticket_assignments_current_key"
        ON "ticket_assignments" ("ticket_id") WHERE "is_current" = true;

      -- The WebSocket idempotency guard.
      --
      -- A socket that reconnects holding an unacked message re-emits it. That
      -- is correct client behavior, and without this index it double-posts:
      -- the service's own "have I seen this id?" read and the insert are two
      -- statements, so two concurrent re-emits both read "no" and both write.
      --
      -- PARTIAL on \`client_message_id IS NOT NULL\` because the column is NULL
      -- for every HTTP-created message, and Postgres does not treat NULLs as
      -- equal — a full unique index would admit unlimited NULL rows while
      -- still costing a full index. The filter makes that deliberate.
      CREATE UNIQUE INDEX IF NOT EXISTS "ticket_messages_client_key"
        ON "ticket_messages" ("ticket_id", "client_message_id")
        WHERE "client_message_id" IS NOT NULL;
    `);

    // What the lost-answer sweep reads every minute, on the two tables that
    // only grow. Partial: most messages never asked the assistant.
    await this.db.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "ticket_messages_answer_asked_idx"
        ON "ticket_messages" ("answer_asked_at")
        WHERE "answer_asked_at" IS NOT NULL;
      CREATE INDEX IF NOT EXISTS "tickets_opening_asked_idx"
        ON "tickets" ("opening_answer_requested_at")
        WHERE "opening_answer_requested_at" IS NOT NULL;
      CREATE INDEX IF NOT EXISTS "ticket_status_changes_unannounced_idx"
        ON "ticket_status_changes" ("unannounced_since")
        WHERE "unannounced_since" IS NOT NULL;
    `);

    // The analytics rollup's uniqueness guard.
    //
    // A PAIR, because `department_id` is NULLable and Postgres treats NULLs as
    // DISTINCT in a unique index: a plain `@@unique([organizationId, day,
    // departmentId])` would happily accept ten tenant-wide rows for the same
    // day, and the endpoints would sum them. The pair says what is actually
    // meant — one row per (tenant, day, department), and one per (tenant, day)
    // for tickets with no department.
    //
    // The job deletes and re-inserts rather than upserting, so this is not the
    // mechanism it relies on. It is the guard that turns a future bug into a
    // constraint violation instead of a silently doubled number.
    await this.db.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ticket_daily_stats_dept_key"
        ON "ticket_daily_stats" ("organization_id", "day", "department_id")
        WHERE "department_id" IS NOT NULL;
    `);
    await this.db.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ticket_daily_stats_org_key"
        ON "ticket_daily_stats" ("organization_id", "day")
        WHERE "department_id" IS NULL;
    `);
  }

  /**
   * Value constraints Prisma cannot express either.
   *
   * The service validates `rating` too, and that check is the one that produces
   * a good error message. This one exists because the service is not the only
   * way rows arrive — a migration, a backfill or a psql session all bypass it,
   * and a rating of 7 silently poisons every quality metric computed from this
   * table.
   *
   * `DO $$` rather than `ADD CONSTRAINT IF NOT EXISTS`: Postgres has no
   * `IF NOT EXISTS` for constraints, so re-running would fail on the second
   * boot without the catalog check.
   */
  private async applyCheckConstraints(): Promise<void> {
    await this.db.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'ai_response_feedbacks_rating_check'
        ) THEN
          ALTER TABLE "ai_response_feedbacks"
            ADD CONSTRAINT "ai_response_feedbacks_rating_check"
            CHECK ("rating" IN (1, -1));
        END IF;
      END $$;
    `);
    // A file belongs to a message or to the ticket's opening, never both and
    // never neither: one owner is what every read joins through.
    await this.db.$executeRawUnsafe(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'message_attachments_one_owner_check'
        ) THEN
          ALTER TABLE "message_attachments"
            ADD CONSTRAINT "message_attachments_one_owner_check"
            CHECK (("message_id" IS NULL) <> ("ticket_id" IS NULL));
        END IF;
      END $$;
    `);
  }
}
