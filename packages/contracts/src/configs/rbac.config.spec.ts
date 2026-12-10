import {
  holdsAgentPermission,
  isPermissionCode,
  PERMISSION_CODES,
  PERMISSION_NAMES,
  SYSTEM_ROLE_DESCRIPTIONS,
  SYSTEM_ROLE_PERMISSIONS,
  SystemRoleName,
} from './rbac.config';

/**
 * A system role that may assign tickets can also fill the Assign dialog, which
 * lists the people (`user.read`) and the departments (`department.read`) to
 * assign to. Without them the dialog loads nothing to choose.
 */
describe('system roles that assign tickets', () => {
  const assigning = Object.values(SystemRoleName).filter((role) =>
    SYSTEM_ROLE_PERMISSIONS[role].some((code) =>
      ['ticket.assign', 'ticket.assign.self', 'ticket.reassign'].includes(code),
    ),
  );

  it('there is at least one', () => {
    expect(assigning).toContain(SystemRoleName.SUPPORT_AGENT);
  });

  it.each(assigning)('%s can list people and departments', (role) => {
    expect(SYSTEM_ROLE_PERMISSIONS[role]).toEqual(
      expect.arrayContaining(['user.read', 'department.read']),
    );
  });
});

describe('the End User role', () => {
  it('may open a ticket from the form, and nothing else', () => {
    expect(SYSTEM_ROLE_PERMISSIONS[SystemRoleName.END_USER]).toEqual([
      'ticket.create',
    ]);
  });
});

describe('isPermissionCode', () => {
  it('knows a current code and not a retired or unknown one', () => {
    expect(isPermissionCode('department.read')).toBe(true);
    expect(isPermissionCode('ticket.teleport')).toBe(false);
  });
});

describe('holdsAgentPermission', () => {
  it('either agent code makes an agent; neither makes a requester', () => {
    expect(holdsAgentPermission(['ticket.read.all'])).toBe(true);
    expect(holdsAgentPermission(['ticket.message.moderate'])).toBe(true);
    expect(holdsAgentPermission(['ticket.create'])).toBe(false);
  });
});

describe('what the role editor shows', () => {
  it('labels every permission, each with its own name', () => {
    const names = PERMISSION_CODES.map((code) => PERMISSION_NAMES[code]);

    for (const name of names) expect(name.trim()).not.toBe('');
    expect(new Set(names).size).toBe(names.length);
  });

  it('describes every system role', () => {
    for (const role of Object.values(SystemRoleName)) {
      expect(SYSTEM_ROLE_DESCRIPTIONS[role].trim()).not.toBe('');
    }
  });

  it('grants every system role real permissions, and at least one', () => {
    for (const role of Object.values(SystemRoleName)) {
      const codes = SYSTEM_ROLE_PERMISSIONS[role];
      expect(codes.length).toBeGreaterThan(0);
      for (const code of codes) expect(isPermissionCode(code)).toBe(true);
    }
  });
});
