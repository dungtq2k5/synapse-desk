import {
  dismissTwoStepWarning,
  keepTwoStepWarning,
  readTwoStepWarning,
} from './two-step-warning';

describe('the two-step warning', () => {
  it('is kept for the tab, read back, and gone once dismissed', () => {
    expect(readTwoStepWarning()).toBeNull();

    keepTwoStepWarning('Turn on two-step verification by Oct 21, 2026.');
    expect(readTwoStepWarning()).toBe(
      'Turn on two-step verification by Oct 21, 2026.',
    );
    expect(sessionStorage.length).toBe(1);

    dismissTwoStepWarning();
    expect(readTwoStepWarning()).toBeNull();
  });
});
