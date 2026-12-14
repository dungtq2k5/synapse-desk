import {
  lowerIfString,
  normalizeStringArray,
  trimIfString,
} from './class-transformer';

describe('the @Transform helpers', () => {
  it('trims, lower-cases and de-duplicates a string list, keeping its order', () => {
    expect(
      normalizeStringArray({ value: [' VI ', 'en', 'vi', 'EN '] }),
    ).toEqual(['vi', 'en']);
  });

  it('leaves anything but a list of strings for the validators to refuse', () => {
    const mixed = ['vi', 3];
    expect(normalizeStringArray({ value: mixed })).toBe(mixed);
    expect(normalizeStringArray({ value: 'vi' })).toBe('vi');
    expect(normalizeStringArray({ value: null })).toBeNull();
  });

  it('trims a string and only a string', () => {
    expect(trimIfString({ value: '  Acme  ' })).toBe('Acme');
    expect(trimIfString({ value: 42 })).toBe(42);
  });

  it('lower-cases a string and only a string', () => {
    expect(lowerIfString({ value: 'PDF' })).toBe('pdf');
    expect(lowerIfString({ value: ['PDF'] })).toEqual(['PDF']);
  });
});
