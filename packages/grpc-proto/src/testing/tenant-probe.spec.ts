import { randomUUID } from 'node:crypto';
import { NOT_IN_WORKSPACE, notInWorkspace } from '../auth-reference';
import { isTenantRefusal, normalized, type Outcome } from './tenant-probe';

/** When the probe reads an INVALID_ARGUMENT as a tenant check's answer. */
describe('the tenant refusal the probe accepts', () => {
  const refused = (details: string): Outcome => ({
    kind: 'rejected',
    code: 3,
    details,
  });
  const judge = (onA: Outcome, onMissing: Outcome) =>
    isTenantRefusal(onA, normalized(onA) === normalized(onMissing));

  it('**the sentence assertResolves sends is the shape the probe recognizes**', () => {
    expect(notInWorkspace('user', randomUUID())).toMatch(NOT_IN_WORKSPACE);
    expect(notInWorkspace('department', randomUUID())).toMatch(
      NOT_IN_WORKSPACE,
    );
  });

  it('**accepts notInWorkspace for A’s id and a missing one alike**', () => {
    expect(
      judge(
        refused(notInWorkspace('user', randomUUID())),
        refused(notInWorkspace('user', randomUUID())),
      ),
    ).toBe(true);
  });

  it('**rejects any other INVALID_ARGUMENT**, still malformed', () => {
    const other = refused('limit must be at most 100');

    expect(judge(other, other)).toBe(false);
  });

  it('**rejects a pair that differs only in wording**: that difference is the leak', () => {
    expect(
      judge(
        refused(notInWorkspace('user', randomUUID())),
        refused(notInWorkspace('member', randomUUID())),
      ),
    ).toBe(false);
  });

  it('rejects the sentence under another code', () => {
    const notFound: Outcome = {
      kind: 'rejected',
      code: 5,
      details: notInWorkspace('user', randomUUID()),
    };

    expect(judge(notFound, notFound)).toBe(false);
  });
});
