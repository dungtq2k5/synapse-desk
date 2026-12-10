import { maskPhoneNumber } from './masking';

describe('maskPhoneNumber', () => {
  it.each([
    // Ten digits or more: the leading two (and a `+`), the last four.
    ['+447700900123', '+44******0123'],
    ['0447700900123', '04******0123'],
    ['+1 650 253 0000', '+16******0000'],
    ['6502530000', '65******0000'],
    ['  +44 (7700) 900-123  ', '+44******0123'],
    // Fewer: only the last two, so a short number is never shown nearly whole.
    ['+683 4002', '******02'],
    ['12345678', '******78'],
    ['+123456789', '******89'],
    ['1234', '******34'],
    // Fewer than four: nothing.
    ['123', '******'],
    ['', '******'],
  ])('%j -> %j', (phoneNumber, masked) => {
    expect(maskPhoneNumber(phoneNumber)).toBe(masked);
  });

  it('carries the same stars whatever the length, so the length stays hidden', () => {
    const stars = (masked: string) => masked.replace(/[^*]/g, '');
    expect(stars(maskPhoneNumber('+6834002'))).toBe(
      stars(maskPhoneNumber('+447700900123')),
    );
  });
});
