import { validateSync } from 'class-validator';
import { IsFutureDate } from './is-future-date.decorator';

class Expiry {
  @IsFutureDate()
  expiresAt: unknown;
}

const constraints = (expiresAt: unknown) =>
  validateSync(Object.assign(new Expiry(), { expiresAt })).map(
    (error) => error.constraints ?? {},
  );

describe('IsFutureDate', () => {
  const NOW = Date.parse('2026-12-12T10:00:00.000Z');
  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(NOW));
  afterEach(() => jest.restoreAllMocks());

  it('**a later instant is accepted**', () => {
    expect(constraints('2026-12-12T10:00:00.001Z')).toEqual([]);
  });

  it('**now itself is not the future**, and an earlier instant is refused, by name', () => {
    expect(constraints('2026-12-12T10:00:00.000Z')).toEqual([
      { isFutureDate: 'expiresAt must be a date in the future' },
    ]);
    expect(constraints('2026-12-11T10:00:00.000Z')).toHaveLength(1);
  });

  it('an unparseable string or a non-string is refused', () => {
    expect(constraints('next tuesday')).toHaveLength(1);
    expect(constraints(NOW + 1000)).toHaveLength(1);
  });
});
