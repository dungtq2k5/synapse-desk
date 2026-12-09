import { asMember } from './vocabulary';

describe('asMember', () => {
  it('passes a member through and refuses anything else, naming it', () => {
    expect(asMember(['seats', 'storage'] as const, 'seats', 'dimension')).toBe(
      'seats',
    );
    expect(asMember([1, -1] as const, -1, 'rating')).toBe(-1);
    expect(() => asMember(['seats'] as const, 'gpus', 'dimension')).toThrow(
      "Unknown dimension 'gpus'",
    );
  });
});
