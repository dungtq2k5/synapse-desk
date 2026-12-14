import { requireField } from './timestamp';
import { uploadMethodOf } from './upload-method';

describe('uploadMethodOf', () => {
  it('reads POST as POST, and anything else as PUT', () => {
    expect(uploadMethodOf('POST')).toBe('POST');
    expect(uploadMethodOf('PUT')).toBe('PUT');
    expect(uploadMethodOf('')).toBe('PUT');
    expect(uploadMethodOf('post')).toBe('PUT');
  });
});

describe('requireField', () => {
  it('**refuses an absent or null field**, naming it', () => {
    expect(() => requireField(undefined, 'expiresAt')).toThrow(
      'Received a message without the required expiresAt',
    );
    expect(() => requireField(null, 'status')).toThrow(
      'Received a message without the required status',
    );
  });

  it('passes a present value through, falsy ones included', () => {
    expect(requireField(0, 'count')).toBe(0);
    expect(requireField('', 'name')).toBe('');
    expect(requireField(false, 'flag')).toBe(false);
  });
});
