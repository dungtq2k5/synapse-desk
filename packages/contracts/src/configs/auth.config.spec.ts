import {
  AVATAR_MIME_TYPES,
  isAvatarMimeType,
  REFRESH_DEADLINE_MS,
  REFRESH_REANSWER_WINDOW_MS,
  REFRESH_RETRY_DELAY_MS,
} from './auth.config';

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

describe('the refresh re-answer window', () => {
  it('outlasts a refresh that timed out plus the client’s retry after it', () => {
    // Timed out at the gateway after the rotation committed, then retried:
    // the retry must still land inside the window, or it is a replay that
    // ends the session it was retrying for.
    expect(REFRESH_REANSWER_WINDOW_MS).toBeGreaterThan(
      REFRESH_DEADLINE_MS + REFRESH_RETRY_DELAY_MS,
    );
  });
});
