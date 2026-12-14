import {
  isWithinQuietHours,
  minutesInZone,
  parseTimeOfDay,
  unreadableQuietHours,
} from './quiet-hours';

describe('quiet hours at their edges', () => {
  it.each([
    ['23:59', 23 * 60 + 59],
    ['0:00', 0],
    [' 07:30 ', 7 * 60 + 30],
  ])('**reads %s**', (value, minutes) => {
    expect(parseTimeOfDay(value)).toBe(minutes);
  });

  it.each(['24:00', '12:60', 'x07:00', '07:00x', '7:0', '123:00'])(
    '**refuses %s**',
    (value) => {
      expect(parseTimeOfDay(value)).toBeNull();
    },
  );

  it('reads an unknown zone as UTC, to the minute', () => {
    const instant = new Date('2026-12-11T13:47:00Z');

    expect(minutesInZone(instant, 'Mars/Olympus')).toBe(13 * 60 + 47);
  });

  describe('a daytime window, 09:00–17:00 UTC', () => {
    const window = {
      quietHoursStart: '09:00',
      quietHoursEnd: '17:00',
      timezone: null,
    };
    const at = (time: string) => new Date(`2026-12-11T${time}:00Z`);

    it('**starts at its start and ends before its end**', () => {
      expect(isWithinQuietHours(at('08:59'), window)).toBe(false);
      expect(isWithinQuietHours(at('09:00'), window)).toBe(true);
      expect(isWithinQuietHours(at('16:59'), window)).toBe(true);
      expect(isWithinQuietHours(at('17:00'), window)).toBe(false);
    });
  });

  describe('a window across midnight, 22:00–07:00 UTC', () => {
    const window = {
      quietHoursStart: '22:00',
      quietHoursEnd: '07:00',
      timezone: null,
    };
    const at = (time: string) => new Date(`2026-12-11T${time}:00Z`);

    it('**holds at its start and until its end**, and not between', () => {
      expect(isWithinQuietHours(at('21:59'), window)).toBe(false);
      expect(isWithinQuietHours(at('22:00'), window)).toBe(true);
      expect(isWithinQuietHours(at('06:59'), window)).toBe(true);
      expect(isWithinQuietHours(at('07:00'), window)).toBe(false);
    });
  });

  it('names exactly the unreadable values, start, end and zone', () => {
    expect(
      unreadableQuietHours({
        quietHoursStart: '25:00',
        quietHoursEnd: '07:00',
        timezone: 'UTC',
      }),
    ).toEqual([{ field: 'quietHoursStart', value: '25:00' }]);
    expect(
      unreadableQuietHours({
        quietHoursStart: null,
        quietHoursEnd: 'late',
        timezone: 'Mars/Olympus',
      }),
    ).toEqual([
      { field: 'quietHoursEnd', value: 'late' },
      { field: 'timezone', value: 'Mars/Olympus' },
    ]);
  });
});
