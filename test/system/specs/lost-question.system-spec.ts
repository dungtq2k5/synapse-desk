/**
 * @file A question whose answer was lost, handed to a person by the sweep.
 *
 * A job's calls carry no user id, and each service decides for itself whether
 * to answer a job. So only the services together show that the sweep's hand-over
 * gets through: on a ticket with no department, ticket-service asks
 * auth-service for one before it can tell anybody.
 */

import { ANSWER_LOST_MS } from '@synapsedesk/contracts';
import { expectOk, Session } from '../utils/client';
import { authDb, ticketDb } from '../utils/db';
import { DEMO_PASSWORD, seededActors } from '../utils/seeded-actor';

describe('A lost question', () => {
  it('**on a ticket with no department is handed over, routed and announced**', async () => {
    const auth = authDb();
    const tickets = ticketDb();
    try {
      const { admin } = await seededActors();
      const session = new Session();
      expectOk(
        await session.post('/auth/login', {
          email: admin.email,
          password: DEMO_PASSWORD,
        }),
        'login as the seeded admin',
      );
      const { id: ticketId } = expectOk(
        await session.post<{ id: string }>('/tickets', {
          title: `Lost question ${Date.now().toString(36)}`,
          description: 'The gateway died before the answer was stored.',
        }),
        'POST /tickets',
      );
      const ticket = await tickets.ticket.findUniqueOrThrow({
        where: { id: ticketId },
      });
      expect(ticket.currentDepartmentId).toBeNull();

      // As a gateway that died mid-answer leaves it: asked, and nothing since.
      const asked = new Date(Date.now() - ANSWER_LOST_MS - 60_000);
      await tickets.ticketMessage.create({
        data: {
          ticketId,
          senderId: admin.id,
          content: 'Can I carry over leave?',
          createdAt: asked,
          answerAskedAt: asked,
        },
      });

      // The sweep runs every minute.
      const handedOver = () =>
        tickets.ticketStatusChange.findFirst({
          where: { ticketId, toStatus: 'ESCALATED' },
        });
      const deadline = Date.now() + 100_000;
      let change = await handedOver();
      while (change?.unannouncedSince !== null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        change = await handedOver();
      }

      expect(change).toMatchObject({ unannouncedSince: null });
      const oldest = await auth.department.findFirstOrThrow({
        where: { organizationId: ticket.organizationId, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      await expect(
        tickets.ticket.findUniqueOrThrow({ where: { id: ticketId } }),
      ).resolves.toMatchObject({
        status: 'ESCALATED',
        currentDepartmentId: oldest.id,
      });
    } finally {
      await Promise.all([auth.$disconnect(), tickets.$disconnect()]);
    }
  }, 120_000);
});
