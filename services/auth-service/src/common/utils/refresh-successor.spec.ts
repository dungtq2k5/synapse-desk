import { openSuccessor, sealSuccessor } from './refresh-successor';

const ROW = '0b6c2a0e-7a1d-4b8f-9c3e-2f1d5a6b7c8d';
const OTHER_ROW = '1c7d3b1f-8b2e-4c9a-8d4f-3a2e6b7c8d9e';

describe('the sealed refresh successor', () => {
  it('opens with the token it was sealed for, on the row it was sealed for', () => {
    const sealed = sealSuccessor('next-token', 'old-token', ROW);

    expect(openSuccessor(sealed, 'old-token', ROW)).toBe('next-token');
  });

  it('carries a fresh nonce each time, so the same successor never seals the same', () => {
    expect(sealSuccessor('next-token', 'old-token', ROW)).not.toEqual(
      sealSuccessor('next-token', 'old-token', ROW),
    );
  });

  it.each([
    ['another token', 'not-the-old-token', ROW],
    ['another row', 'old-token', OTHER_ROW],
  ])('refuses %s: no successor, no throw', (_, token, row) => {
    const sealed = sealSuccessor('next-token', 'old-token', ROW);

    expect(openSuccessor(sealed, token, row)).toBeNull();
  });

  it('refuses tampered or truncated bytes', () => {
    const sealed = sealSuccessor('next-token', 'old-token', ROW);
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] ^= 1;

    expect(openSuccessor(tampered, 'old-token', ROW)).toBeNull();
    expect(openSuccessor(sealed.subarray(0, 28), 'old-token', ROW)).toBeNull();
    expect(openSuccessor(Buffer.alloc(0), 'old-token', ROW)).toBeNull();
  });
});
