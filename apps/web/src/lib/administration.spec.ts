import {
  NOTIFICATION_TYPE_VALUES,
  SystemRoleName,
} from '@synapsedesk/contracts';
import {
  auditActionWords,
  copyRetiredText,
  currentCodeCount,
  inReadingOrder,
  permissionWords,
  retiredText,
  roleDescription,
} from './administration';

describe('administration words', () => {
  it('words a permission, and a retired or unknown code as itself', () => {
    expect(permissionWords('user.read')).toBe('View people');
    expect(permissionWords('ticket.burn')).toBe('ticket.burn');
  });

  it('describes a system role in words, a custom one as written', () => {
    const role = (name: string, isSystemRole: boolean) =>
      roleDescription(
        { name, isSystemRole, description: 'As its admin wrote it.' },
        'Acme',
      );

    expect(role(SystemRoleName.ORG_ADMIN, true)).toBe(
      'Everything in Acme: people, roles, departments, knowledge and settings.',
    );
    expect(role(SystemRoleName.END_USER, true)).toBe(
      'Every member: opens tickets, asks the AI and searches the knowledge base.',
    );
    expect(role(SystemRoleName.ORG_ADMIN, false)).toBe(
      'As its admin wrote it.',
    );
    expect(role('Retired System Role', true)).toBe('As its admin wrote it.');
  });

  it('words an audit action, and an unknown one as itself', () => {
    expect(auditActionWords('USER_LOGOUT_ALL')).toBe('Signed out everywhere');
    expect(auditActionWords('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });

  it('says a role holds retired permissions, one or several, and nothing for none', () => {
    expect(retiredText([])).toBeNull();
    expect(retiredText(['ticket.burn'])).toBe(
      'This role holds a retired permission (ticket.burn). Untick it to save; it can’t be granted again.',
    );
    expect(retiredText(['ticket.burn', 'ticket.melt'])).toBe(
      'This role holds retired permissions (ticket.burn and ticket.melt). Untick them to save; they can’t be granted again.',
    );
  });

  it('says why a role can’t be copied, one retired permission or several', () => {
    expect(copyRetiredText('Night shift', ['ticket.burn'])).toBe(
      'Night shift holds a retired permission (ticket.burn). Remove it from that role first, or start from another role.',
    );
    expect(copyRetiredText('Night shift', ['ticket.burn', 'ticket.melt'])).toBe(
      'Night shift holds retired permissions (ticket.burn and ticket.melt). Remove them from that role first, or start from another role.',
    );
  });

  it('counts only current permission codes', () => {
    expect(currentCodeCount(['user.read', 'ticket.burn', 'role.read'])).toBe(2);
  });

  it('orders notification types as the contract reads them, unknown ones last as given', () => {
    const [first, second] = NOTIFICATION_TYPE_VALUES;
    expect(inReadingOrder(['zeta.new', second, 'alpha.new', first])).toEqual([
      first,
      second,
      'zeta.new',
      'alpha.new',
    ]);
  });
});
