import { AVATAR_MIME_TYPES, isAvatarMimeType } from './auth.config';

describe('avatar types', () => {
  it('takes the listed image types as an avatar and refuses any other', () => {
    for (const type of AVATAR_MIME_TYPES) {
      expect(isAvatarMimeType(type)).toBe(true);
    }
    // An SVG can carry script; a PDF is not an image.
    expect(isAvatarMimeType('image/svg+xml')).toBe(false);
    expect(isAvatarMimeType('application/pdf')).toBe(false);
    expect(isAvatarMimeType('')).toBe(false);
  });
});
