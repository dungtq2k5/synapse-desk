import { canceledPopup } from './canceled-popup';

describe('canceledPopup', () => {
  it('is a closed or superseded popup, and nothing else', () => {
    expect(canceledPopup({ code: 'auth/popup-closed-by-user' })).toBe(true);
    expect(canceledPopup({ code: 'auth/cancelled-popup-request' })).toBe(true);
    expect(canceledPopup({ code: 'auth/network-request-failed' })).toBe(false);
    expect(canceledPopup(new Error('popup'))).toBe(false);
    expect(canceledPopup(null)).toBe(false);
  });
});
