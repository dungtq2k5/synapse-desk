/**
 * @jest-environment ./jest/node-environment.cjs
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WEB_ROUTES } from '@synapsedesk/contracts';
import { historyTimeline } from './history';
import { ok, stubApi } from '@/test/api';
import { afterSignIn, safeNext } from './sign-in';
import { home } from './home';
import { cn, isKeyOf } from './utils';

describe('safeNext', () => {
  it.each([
    ['/tickets/42?tab=1', '/tickets/42?tab=1'],
    ['/', '/'],
    [null, '/'],
    ['', '/'],
    ['//evil.example/x', '/'],
    ['/\\evil.example', '/'],
    ['\\/evil.example', '/'],
    ['/%2F%2Fevil.example', '/'],
    ['/%5Cevil.example', '/'],
    ['https://evil.example', '/'],
    ['javascript:alert(1)', '/'],
    ['/\t/evil.example', '/'],
    ['/\n/evil.example', '/'],
    ['/\r/evil.example', '/'],
    [`/tickets/${'x'.repeat(2001)}`, '/'],
    ['tickets', '/'],
    ['/tickets/42#reply', '/tickets/42#reply'],
    // Encoded slashes and backslashes, alone and mixed: decoded, each starts
    // the path `//` or `/\`.
    ['/%2F%2Fevil', '/'],
    ['/%2F\\evil.example', '/'],
    ['/%2F%5Cevil.example', '/'],
    ['/%5C%2Fevil.example', '/'],
    // `//` further in is a path on this origin, kept.
    ['/tickets//42', '/tickets//42'],
    ['/tickets/%2F%2F42', '/tickets/%2F%2F42'],
  ])('%j → %s', (next, expected) => {
    expect(safeNext(next)).toBe(expected);
  });

  it('keeps a path of exactly 2000 characters, and sends one longer home', () => {
    const exactly = `/tickets/${'x'.repeat(2000 - '/tickets/'.length)}`;

    expect(exactly).toHaveLength(2000);
    expect(safeNext(exactly)).toBe(exactly);
    expect(safeNext(`${exactly}x`)).toBe('/');
  });
});

it.each([
  WEB_ROUTES.resetPassword,
  // The sign-up attempt email's two links.
  WEB_ROUTES.login,
  WEB_ROUTES.forgotPassword,
  WEB_ROUTES.acceptInvitation,
])('serves %s, where an email links', (route) => {
  const page = join(__dirname, '../app/(auth)', route, 'page.tsx');
  expect(existsSync(page)).toBe(true);
});

it('serves the billing settings and a ticket, where a notification links', () => {
  const app = join(__dirname, '../app/(app)');
  expect(existsSync(join(app, WEB_ROUTES.billingSettings, 'page.tsx'))).toBe(
    true,
  );
  expect(WEB_ROUTES.ticket(1042)).toBe('/tickets/1042');
  expect(existsSync(join(app, 'tickets/[ticketId]/page.tsx'))).toBe(true);
});

describe('afterSignIn', () => {
  const status = (pending: boolean) =>
    ok({ pending, target: null, expiresAt: null, attemptsRemaining: 5 });
  const me = (isEmailVerified: boolean) =>
    ok({ user: { isEmailVerified }, permissionCodes: [], hasPassword: true });

  it.each([
    [true, false, '/verify-email?next=%2Ftickets%2F42'],
    [true, true, '/tickets/42'],
    [false, false, '/tickets/42'],
  ])(
    'a code pending: %s, the address verified: %s, goes to %s',
    async (pending, verified, where) => {
      stubApi({
        'GET /api/v1/auth/otp/status': status(pending),
        'GET /api/v1/users/me': me(verified),
      });
      await expect(afterSignIn('/tickets/42')).resolves.toBe(where);
    },
  );

  it('asks whether an email-verification code is out', async () => {
    const calls = stubApi({
      'GET /api/v1/auth/otp/status': status(false),
    });

    await afterSignIn('/tickets/42');

    expect(calls.map((call) => call.url)).toEqual([
      expect.stringMatching(
        /\/api\/v1\/auth\/otp\/status\?purpose=EMAIL_VERIFICATION$/,
      ),
    ]);
  });

  it('goes straight on when the code check answers with no data', async () => {
    stubApi({ 'GET /api/v1/auth/otp/status': ok(undefined) });

    await expect(afterSignIn('/tickets/42')).resolves.toBe('/tickets/42');
  });

  it('asks to verify when a code is out and the person comes back without data', async () => {
    stubApi({
      'GET /api/v1/auth/otp/status': status(true),
      'GET /api/v1/users/me': ok(undefined),
    });

    await expect(afterSignIn('/tickets/42')).resolves.toBe(
      '/verify-email?next=%2Ftickets%2F42',
    );
  });

  it('goes straight on when the check fails', async () => {
    stubApi({});
    await expect(afterSignIn('/tickets/42')).resolves.toBe('/tickets/42');
  });
});

describe('historyTimeline', () => {
  const assignment = (
    id: string,
    assignedAt: string,
    unassignedAt: string | null,
    reason: 'INITIAL' | 'DEPARTMENT_CHANGE',
  ) => ({
    id,
    ticketId: 't1',
    assignedToId: `person-${id}`,
    assignedById: 'maya',
    departmentId: `department-${id}`,
    assignedAt,
    unassignedAt,
    reason,
    isCurrent: unassignedAt === null,
    createdAt: assignedAt,
  });

  it('merges both lists newest first, and finds the unassign', () => {
    const events = historyTimeline(
      [
        {
          id: 's1',
          ticketId: 't1',
          fromStatus: 'NEW',
          toStatus: 'OPEN',
          changedById: 'maya',
          reason: 'Asked for the price',
          changedAt: '2026-10-10T09:13:00.000Z',
          noticeId: null,
        },
      ],
      [
        // Ended when the next began: a reassign, no unassign of its own.
        assignment(
          'a1',
          '2026-10-10T09:14:00.000Z',
          '2026-10-10T09:16:00.000Z',
          'INITIAL',
        ),
        assignment(
          'a2',
          '2026-10-10T09:16:00.000Z',
          '2026-10-10T09:20:00.000Z',
          'DEPARTMENT_CHANGE',
        ),
      ],
    );

    expect(events.map(({ kind, at }) => [kind, at.slice(11, 16)])).toEqual([
      ['unassigned', '09:20'],
      ['moved', '09:16'],
      ['assigned', '09:14'],
      ['status', '09:13'],
    ]);
    expect(events[1]).toMatchObject({ reason: 'department change' });
    expect(events[3]).toMatchObject({ from: 'New', to: 'Open' });
  });

  it('keys an unassign apart from its assignment, and shows a missing status as a dash', () => {
    const events = historyTimeline(
      [
        {
          id: 's1',
          ticketId: 't1',
          fromStatus: null,
          toStatus: null,
          changedById: 'maya',
          reason: null,
          changedAt: '2026-10-10T09:13:00.000Z',
        } as never,
      ],
      [
        assignment(
          'a1',
          '2026-10-10T09:14:00.000Z',
          '2026-10-10T09:15:00.000Z',
          'INITIAL',
        ),
      ],
    );

    expect(events.map((event) => event.id)).toEqual(['a1-end', 'a1', 's1']);
    expect(events[2]).toMatchObject({ from: '—', to: '—' });
  });
});

describe('isKeyOf', () => {
  const RANGES = { '7d': 'Last 7 days', '30d': 'Last 30 days' };

  it('reads a select value back as the option it names, and nothing else', () => {
    expect(isKeyOf(RANGES, '30d')).toBe(true);
    expect(isKeyOf(RANGES, 'all')).toBe(false);
    // An inherited name isn't an option: `in` would say it is.
    expect(isKeyOf(RANGES, 'toString')).toBe(false);
  });
});

describe('home', () => {
  it('sends a Super Admin to the platform, an agent to tickets, anyone else to Ask', () => {
    expect(home(true, true)).toBe('/platform');
    expect(home(false, true)).toBe('/tickets');
    expect(home(false, false)).toBe('/ask');
  });
});

describe('cn', () => {
  it('joins classes, the later of two conflicting ones winning', () => {
    const hidden = Math.random() > 2;
    expect(cn('p-2', hidden && 'hidden', 'p-4', ['text-sm'])).toBe(
      'p-4 text-sm',
    );
  });
});
