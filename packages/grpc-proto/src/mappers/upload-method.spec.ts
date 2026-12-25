import { PeerContractError } from './peer-contract-error';
import { requireField, requireProtoTimestamp } from './timestamp';
import { toPresignedUpload, uploadMethodOf } from './upload-method';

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

  it('**throws a PeerContractError carrying the field**, as requireProtoTimestamp does', () => {
    for (const thrown of [
      () => requireField(undefined, 'expiresAt'),
      () => requireProtoTimestamp(undefined, 'createdAt'),
    ]) {
      expect(thrown).toThrow(PeerContractError);
    }
    try {
      requireProtoTimestamp(undefined, 'createdAt');
    } catch (error) {
      expect(error).toMatchObject({
        name: 'PeerContractError',
        field: 'createdAt',
        message: 'Received a message without the required createdAt',
      });
    }
    expect(
      requireProtoTimestamp({ seconds: 0, nanos: 0 }, 'createdAt'),
    ).toEqual(new Date(0));
  });

  it('passes a present value through, falsy ones included', () => {
    expect(requireField(0, 'count')).toBe(0);
    expect(requireField('', 'name')).toBe('');
    expect(requireField(false, 'flag')).toBe(false);
  });
});

describe('toPresignedUpload', () => {
  const wire = {
    uploadUrl: 'https://files.test/up',
    uploadMethod: '',
    uploadHeaders: { 'content-type': 'image/png' },
    objectPath: 'organizations/o/tickets/t/f.png',
  };

  it('carries where, how and with which headers to upload, and until when', () => {
    expect(
      toPresignedUpload({ ...wire, expiresAt: { seconds: 60, nanos: 0 } }),
    ).toEqual({
      ...wire,
      uploadMethod: 'PUT',
      expiresAt: new Date(60_000),
    });
  });

  it('refuses one without its expiry, naming the field', () => {
    expect(() => toPresignedUpload(wire)).toThrow(
      'Received a message without the required expiresAt',
    );
  });
});
