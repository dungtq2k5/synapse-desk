import { Logger } from '@nestjs/common';
import {
  DigestMode,
  NotificationChannel,
  NotificationPriority,
} from '@synapsedesk/contracts';
import type { PrismaService } from '../prisma/prisma.service';
import {
  PreferenceResolver,
  type ResolveInput,
} from './preference-resolver.service';

/**
 * Corrupt stored quiet hours: named in an error, and read as they always were.
 * Nest's logger prints nothing under the test console guard (quiet-logs), so
 * each row spies on the call itself.
 */
describe('PreferenceResolver on unreadable stored quiet hours', () => {
  const resolver = new PreferenceResolver({} as PrismaService);
  // 03:00 UTC: inside a 22:00–07:00 window read in UTC.
  const NOW = new Date('2026-12-11T03:00:00Z');
  const input = (quietHours: ResolveInput['quietHours']): ResolveInput => ({
    userId: 'u-7',
    organizationId: 'o-1',
    type: 'ticket.assigned',
    channel: NotificationChannel.EMAIL,
    priority: NotificationPriority.NORMAL,
    quietHours,
    now: NOW,
  });

  let error: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(resolver, 'resolveOne').mockResolvedValue({
      isEnabled: true,
      digest: DigestMode.IMMEDIATE,
    } as never);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('**a start that is not a time of day is named**, and the window is off as before', async () => {
    await expect(
      resolver.resolve(
        input({
          quietHoursStart: '25:00',
          quietHoursEnd: '07:00',
          timezone: null,
        }),
      ),
    ).resolves.toMatchObject({ allowed: true });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      'User u-7\'s quietHoursStart is unreadable ("25:00"), so it is read as no quiet hours',
    );
  });

  it('**an end that is not a time of day is named**, and the window is off as before', async () => {
    await expect(
      resolver.resolve(
        input({
          quietHoursStart: '22:00',
          quietHoursEnd: '7h',
          timezone: null,
        }),
      ),
    ).resolves.toMatchObject({ allowed: true });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      'User u-7\'s quietHoursEnd is unreadable ("7h"), so it is read as no quiet hours',
    );
  });

  it('**a zone Intl does not know is named**, and read as UTC as before', async () => {
    await expect(
      resolver.resolve(
        input({
          quietHoursStart: '22:00',
          quietHoursEnd: '07:00',
          timezone: 'Mars/Olympus',
        }),
      ),
    ).resolves.toMatchObject({ allowed: false, reason: 'QUIET_HOURS' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      'User u-7\'s timezone is unreadable ("Mars/Olympus"), so it is read as UTC',
    );
  });

  it('says nothing about readable or absent values', async () => {
    await resolver.resolve(
      input({
        quietHoursStart: '22:00',
        quietHoursEnd: '07:00',
        timezone: 'Asia/Ho_Chi_Minh',
      }),
    );
    await resolver.resolve(
      input({ quietHoursStart: null, quietHoursEnd: null, timezone: null }),
    );
    await resolver.resolve(input(undefined));

    expect(error).not.toHaveBeenCalled();
  });
});
