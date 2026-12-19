import { UUID_IN_TEXT, UUID_PATTERN, UUID_V4_PATTERN } from './uuid.config';

const V1 = '3f2b8c1e-9d4a-11ee-8c90-0242ac120002';
const V4 = '6b1d0f3a-2c4e-4a8b-9f10-3e5d7c9a1b2f';

describe('UUID_PATTERN', () => {
  it.each([V1, V4, V4.toUpperCase()])('**accepts %s**', (id) => {
    expect(UUID_PATTERN.test(id)).toBe(true);
  });

  it.each([
    ['a longer text around one', `id ${V4}`],
    ['a trailing character', `${V4}x`],
    ['a missing hyphen', V4.replace('-', '')],
    ['a non-hex digit', V4.replace('6', 'g')],
    ['nothing', ''],
  ])('**refuses %s**', (_label, text) => {
    expect(UUID_PATTERN.test(text)).toBe(false);
  });
});

describe('UUID_V4_PATTERN', () => {
  it('**accepts what crypto.randomUUID() writes**', () => {
    expect(UUID_V4_PATTERN.test(crypto.randomUUID())).toBe(true);
    expect(UUID_V4_PATTERN.test(V4)).toBe(true);
  });

  it.each([
    ['a version 1 UUID', V1],
    ['the wrong variant', V4.replace('-9f10-', '-7f10-')],
    ['uppercase', V4.toUpperCase()],
    ['a trailing character', `${V4}x`],
  ])('**refuses %s**', (_label, text) => {
    expect(UUID_V4_PATTERN.test(text)).toBe(false);
  });
});

describe('UUID_IN_TEXT', () => {
  it('**finds every UUID inside a text, either case, on every call**', () => {
    const text = `a ${V1} b ${V4.toUpperCase()} c`;

    expect(text.replace(UUID_IN_TEXT, '<uuid>')).toBe('a <uuid> b <uuid> c');
    expect(text.replace(UUID_IN_TEXT, '<uuid>')).toBe('a <uuid> b <uuid> c');
  });
});
