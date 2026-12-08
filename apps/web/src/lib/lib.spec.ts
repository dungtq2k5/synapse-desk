/**
 * @jest-environment node
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WEB_ROUTES } from '@synapsedesk/contracts';
import { historyTimeline } from './history';
import { ok, stubApi } from '@/test/api';
import {
  afterSignIn,
  deviceName,
  minutesFrom,
  safeNext,
  signInStep,
} from './sign-in';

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
  ])('%j → %s', (next, expected) => {
    expect(safeNext(next)).toBe(expected);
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

  it('goes straight on when the check fails', async () => {
    stubApi({});
    await expect(afterSignIn('/tickets/42')).resolves.toBe('/tickets/42');
  });
});

describe('signInStep', () => {
  const user = {} as never;

  it('reads each answer of a sign-in leg', () => {
    expect(signInStep({ requiresTwoFactor: false, user })).toEqual({
      kind: 'signed-in',
    });
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: false,
        canRememberDevice: true,
      }),
    ).toEqual({ kind: 'code', canRememberDevice: true });
    // A Super Admin's challenge can't remember the device.
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: false,
        canRememberDevice: false,
      }),
    ).toEqual({ kind: 'code', canRememberDevice: false });
    // Setup wins: there is no code to ask for yet.
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: true,
        canRememberDevice: true,
      }),
    ).toEqual({ kind: 'setup', superAdmin: false });
    // Only a Super Admin's setup can't remember the device: their wording.
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: true,
        canRememberDevice: false,
      }),
    ).toEqual({ kind: 'setup', superAdmin: true });
    const tenants = [{ organizationId: 'o', name: 'Northwind', slug: 'nw' }];
    expect(signInStep({ requiresTenantSelection: true, tenants })).toEqual({
      kind: 'tenant',
      tenants,
    });
  });
});

describe('deviceName and minutesFrom', () => {
  it('names the browser and system', () => {
    expect(
      deviceName(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36',
      ),
    ).toBe('Chrome on macOS');
    expect(
      deviceName(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0 Safari/537.36 Edg/141.0',
      ),
    ).toBe('Edge on Windows');
    expect(
      deviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iOS');
    expect(deviceName('curl/8')).toBe('Browser');
  });

  it('rounds Retry-After up to whole minutes, at least one', () => {
    expect(minutesFrom(1)).toBe(1);
    expect(minutesFrom(60)).toBe(1);
    expect(minutesFrom(61)).toBe(2);
    expect(minutesFrom(900)).toBe(15);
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
});
