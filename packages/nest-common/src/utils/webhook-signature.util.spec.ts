import { safeCompareHex } from './webhook-signature.util';

describe('safeCompareHex', () => {
  it('matches equal digests and refuses different ones', () => {
    expect(safeCompareHex('ab12', 'ab12')).toBe(true);
    expect(safeCompareHex('ab12', 'ab13')).toBe(false);
  });

  it('**refuses digests of different lengths** rather than throwing', () => {
    expect(safeCompareHex('ab12', 'ab1234')).toBe(false);
  });

  it('**never matches two empty digests**: no signature must not verify', () => {
    expect(safeCompareHex('', '')).toBe(false);
    // Not hex decodes to no bytes, so it is the same empty pair.
    expect(safeCompareHex('zz', 'zz')).toBe(false);
  });
});
