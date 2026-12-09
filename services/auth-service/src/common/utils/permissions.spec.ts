import { flattenPermissionCodes } from './permissions';

describe('flattenPermissionCodes (unit)', () => {
  it('**drops a retired code a custom role still holds, and duplicates**', () => {
    const codes = flattenPermissionCodes([
      { permissions: [{ code: 'department.read' }, { code: 'retired.test' }] },
      {
        permissions: [
          { code: 'department.read' },
          { code: 'department.create' },
        ],
      },
    ]);

    expect(codes).toEqual(['department.read', 'department.create']);
  });
});
