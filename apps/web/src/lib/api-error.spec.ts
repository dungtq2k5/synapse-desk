import { ApiError } from '@synapsedesk/api-client';
import { RefusalCode } from '@synapsedesk/contracts';

const refused = (details?: unknown) =>
  new ApiError(409, { error: 'No!', details });

describe('ApiError', () => {
  it('**`refusal` is the code with its data**, null for none or one it doesn’t know', () => {
    const details = {
      code: RefusalCode.DEPARTMENT_HAS_MEMBERS,
      memberCount: 6,
    };

    expect(refused(details).refusal).toEqual(details);
    for (const other of [undefined, {}, { code: 'NEWER_THAN_THIS_CLIENT' }]) {
      expect(refused(other).refusal).toBeNull();
    }
  });

  it('`refusedFields` is the fields a 400 names, empty for none', () => {
    expect(refused({ fields: ['slug'] }).refusedFields).toEqual(['slug']);
    expect(refused().refusedFields).toEqual([]);
  });
});
