import { auditChanges } from './audit-changes';

describe('auditChanges', () => {
  it('records every field the update wrote that changed, before and after', () => {
    const changes = auditChanges(
      { enforceTwoFactor: true, allowedEmailDomains: ['a.test'] },
      { enforceTwoFactor: false, allowedEmailDomains: ['a.test'], name: 'x' },
      { enforceTwoFactor: true, allowedEmailDomains: ['a.test'], name: 'x' },
    );

    expect(changes).toEqual({
      before: { enforceTwoFactor: false },
      after: { enforceTwoFactor: true },
    });
  });

  it('turns a bigint into a number, so the command serializes', () => {
    const changes = auditChanges(
      { maxDocumentBytesOverride: 5_242_880n },
      { maxDocumentBytesOverride: null },
      { maxDocumentBytesOverride: 5_242_880n },
    );

    expect(changes).toEqual({
      before: { maxDocumentBytesOverride: null },
      after: { maxDocumentBytesOverride: 5_242_880 },
    });
    expect(() => JSON.stringify(changes)).not.toThrow();
  });

  it('records a Date as its ISO string, and a list item by item', () => {
    const changes = auditChanges(
      { trialEndsAt: new Date('2026-04-01T00:00:00.000Z'), limits: [1n, 2n] },
      { trialEndsAt: null, limits: [] },
      { trialEndsAt: new Date('2026-04-01T00:00:00.000Z'), limits: [1n, 2n] },
    );

    expect(changes).toEqual({
      before: { trialEndsAt: null, limits: [] },
      after: { trialEndsAt: '2026-04-01T00:00:00.000Z', limits: [1, 2] },
    });
  });

  it('names a personal field that changed, without its value', () => {
    const changes = auditChanges(
      { fullName: 'Ada L', dob: new Date('1990-01-02'), gender: 'FEMALE' },
      { fullName: 'Ada', dob: new Date('1990-01-01'), gender: 'FEMALE' },
      { fullName: 'Ada L', dob: new Date('1990-01-02'), gender: 'FEMALE' },
      { personal: ['dob', 'gender'] },
    );

    expect(changes).toEqual({
      before: { fullName: 'Ada' },
      after: { fullName: 'Ada L' },
      personalFields: ['dob'],
    });
  });

  it('never values a field whose name marks a secret', () => {
    const changes = auditChanges(
      { signingSecret: 'new', passwordHash: 'h2' },
      { signingSecret: 'old', passwordHash: 'h1' },
      { signingSecret: 'new', passwordHash: 'h2' },
    );

    expect(changes).toEqual({
      before: {},
      after: {},
      redacted: ['signingSecret', 'passwordHash'],
    });
  });

  it('records a field that only mentions a token, like a token budget', () => {
    expect(
      auditChanges(
        { monthlyAiTokenBudget: 30_000_000n, inboundToken: 'b' },
        { monthlyAiTokenBudget: 25_000_000n, inboundToken: 'a' },
        { monthlyAiTokenBudget: 30_000_000n, inboundToken: 'b' },
      ),
    ).toEqual({
      before: { monthlyAiTokenBudget: 25_000_000 },
      after: { monthlyAiTokenBudget: 30_000_000 },
      redacted: ['inboundToken'],
    });
  });

  it('skips a field the update left out (undefined)', () => {
    expect(
      auditChanges({ name: undefined }, { name: 'a' }, { name: 'b' }),
    ).toEqual({ before: {}, after: {} });
  });
});
