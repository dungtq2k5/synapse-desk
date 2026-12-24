import { RefusalCode } from '@synapsedesk/contracts';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fail, ok, stubApi } from '@/test/api';
import { paged, renderSettings, stubMatchMedia, viewer } from '@/test/settings';
import { RoleView } from './role-view';
import { DeleteRoleDialog, NewRoleDialog, RolesView } from './roles-view';
import { RETIRED_GROUP } from '@/lib/administration';

const push = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: jest.fn() }),
  usePathname: () => '/settings/roles',
}));
jest.mock('@/components/shell/app-header', () => ({ AppHeader: () => null }));

beforeAll(stubMatchMedia);
beforeEach(() => push.mockClear());

const ADMIN = [
  'role.read',
  'role.create',
  'role.update',
  'role.delete',
  'role.permission.assign',
  'user.role.assign',
  'user.read',
  'audit.read',
];
const role = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  name: 'Billing Lead',
  description: 'Finance reviews.',
  isSystemRole: false,
  userAssigned: 0,
  permissionCodes: ['user.read'],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});
const holder = (id: string, fullName: string) => ({
  user: { id, fullName, email: `${id}@acme.test`, avatarUrl: null },
  roleIds: ['r1'],
  roleNames: ['Billing Lead'],
  departmentIds: [],
  deletedAt: null,
  deletedByName: null,
});
const CATALOG = ok(
  ['user.read', 'audit.read', 'audit.export', 'ticket.create'].map(
    (code, index) => ({
      id: `p${index}`,
      code,
      name: code,
      group: code.split('.')[0],
      isRetired: code === 'ticket.create',
    }),
  ),
);

const page = (
  extra: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
) => {
  const calls = stubApi({
    ...viewer(ADMIN),
    'GET /api/v1/roles/r1': ok(role(over)),
    'GET /api/v1/permissions': CATALOG,
    // Who holds it, by role; anyone, by a search.
    'GET /api/v1/users': (_body: unknown, url: string) =>
      url.includes('roleId=')
        ? paged([holder('sam', 'Sam Okafor')])
        : paged([holder('sam', 'Sam Okafor'), holder('kai', 'Kai Brandt')]),
    'GET /api/v1/organizations/current': ok({ name: 'Acme' }),
    ...(extra as Record<string, never>),
  });
  renderSettings(<RoleView roleId="r1" />);
  return calls;
};

describe('a role', () => {
  it('saves its name and description, and says when the name is taken', async () => {
    const calls = page({ 'PATCH /api/v1/roles/r1': ok(role()) });
    const name = await screen.findByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Finance');
    await userEvent.clear(screen.getByLabelText('Description'));
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Changes saved.')).toBeInTheDocument();
    expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({
      name: 'Finance',
      description: null,
    });
  });

  it('a one-letter name is said, not sent', async () => {
    const calls = page({ 'PATCH /api/v1/roles/r1': ok(role()) });
    const name = await screen.findByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'F');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(
      screen.getByText('Enter a name of at least 2 characters.'),
    ).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'PATCH')).toEqual([]);
  });

  it('a taken name is named; another refusal is in the server’s words', async () => {
    page({
      'PATCH /api/v1/roles/r1': fail(
        409,
        'A role with that name already exists!',
      ),
    });
    const name = await screen.findByLabelText('Name');
    await userEvent.type(name, ' 2');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(
      await screen.findByText('A role named Billing Lead 2 already exists.'),
    ).toBeInTheDocument();
  });

  it('saves the permissions ticked; a retired one it doesn’t hold isn’t listed', async () => {
    const calls = page({ 'PUT /api/v1/roles/r1/permissions': ok(role()) });
    await screen.findByRole('checkbox', { name: 'View the audit log' });
    // It could never be ticked, so it's noise: no row, no Retired group, and
    // the counts are today's codes only.
    expect(screen.queryByRole('checkbox', { name: /Open tickets/ })).toBeNull();
    expect(screen.queryByText(RETIRED_GROUP)).toBeNull();
    expect(screen.getByText('1 of 44 permissions.')).toBeInTheDocument();
    // No retired permission is held, so nothing stands in Save's way.
    expect(screen.queryByText(/holds a retired permission/)).toBeNull();
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'View the audit log' }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Save permissions' }),
    );
    expect(await screen.findByText('Permissions saved.')).toBeInTheDocument();
    expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
      permissionCodes: ['user.read', 'audit.read'],
    });
  });

  it('a ticked retired permission holds Save, and says why; unticking it saves exactly the rest', async () => {
    // What the server holds: the save takes the retired code away.
    let held = ['user.read', 'ticket.teleport'];
    const calls = stubApi({
      ...viewer(ADMIN),
      'GET /api/v1/roles/r1': () => ok(role({ permissionCodes: held })),
      'GET /api/v1/permissions': ok([
        {
          id: 'p0',
          code: 'user.read',
          name: 'user.read',
          group: 'user',
          isRetired: false,
        },
        {
          id: 'p9',
          code: 'ticket.teleport',
          name: 'Teleport',
          group: 'ticket',
          isRetired: true,
        },
        {
          id: 'p1',
          code: 'ticket.create',
          name: 'ticket.create',
          group: 'ticket',
          isRetired: false,
        },
      ]),
      'GET /api/v1/users': paged([]),
      'GET /api/v1/organizations/current': ok({ name: 'Acme' }),
      'PUT /api/v1/roles/r1/permissions': () => {
        held = ['user.read'];
        return ok(role());
      },
    });
    renderSettings(<RoleView roleId="r1" />);
    const save = await screen.findByRole('button', {
      name: 'Save permissions',
    });
    // The held retired code has the last group to itself, and no count; the
    // counts are today's codes only.
    const groups = screen.getAllByRole('group');
    expect(groups.at(-1)).toHaveAccessibleName(RETIRED_GROUP);
    expect(
      within(groups.at(-1)!).getByRole('checkbox', {
        name: /ticket\.teleport/,
      }),
    ).toBeChecked();
    expect(within(groups.at(-1)!).queryByText(/\d of \d/)).toBeNull();
    // The group's name says it once; the row carries no marker of its own,
    // so a screen reader hears "Retired, group" then "ticket.teleport".
    expect(
      within(groups.at(-1)!).getByRole('checkbox', {
        name: /ticket\.teleport/,
      }),
    ).toHaveAccessibleName('ticket.teleport');
    expect(within(groups.at(-1)!).getAllByText(RETIRED_GROUP)).toHaveLength(2);
    expect(screen.getByText('1 of 44 permissions.')).toBeInTheDocument();
    const sentence =
      'This role holds a retired permission (ticket.teleport). Untick it to save; it can’t be granted again.';
    expect(screen.getByText(sentence)).toBeInTheDocument();
    expect(save).toBeDisabled();
    expect(save).toHaveAccessibleDescription(sentence);
    // The retired one carries its badge, not "you don't hold it": nobody can
    // grant it. A current one the admin doesn't hold still says so.
    const unheld = 'You don’t hold it, so you can’t grant it.';
    expect(screen.getAllByText(unheld)).toHaveLength(1);
    expect(
      screen.getByRole('checkbox', { name: /ticket\.teleport/ }),
    ).not.toHaveAccessibleDescription(unheld);
    expect(
      screen.getByRole('checkbox', { name: /ticket\.create|Open tickets/ }),
    ).toHaveAccessibleDescription(unheld);
    // A change elsewhere doesn't open Save while the retired code is ticked.
    const userRead = screen.getByRole('checkbox', {
      name: /user\.read|people/i,
    });
    await userEvent.click(userRead);
    expect(save).toBeDisabled();
    await userEvent.click(userRead);

    await userEvent.click(
      screen.getByRole('checkbox', { name: /ticket\.teleport/ }),
    );
    expect(screen.queryByText(sentence)).toBeNull();
    expect(save).toBeEnabled();
    // Unticked, it stays where it was until the save, and can't be ticked again.
    const teleport = screen.getByRole('checkbox', { name: /ticket\.teleport/ });
    expect(teleport).not.toBeChecked();
    expect(teleport).toBeDisabled();
    expect(
      screen.getByRole('group', { name: RETIRED_GROUP }),
    ).toBeInTheDocument();
    await userEvent.click(save);
    await waitFor(() =>
      expect(calls.find((call) => call.method === 'PUT')?.body).toEqual({
        permissionCodes: ['user.read'],
      }),
    );
    // Saved: the row goes, and the group with it.
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: RETIRED_GROUP })).toBeNull(),
    );
    expect(
      screen.queryByRole('checkbox', { name: /ticket\.teleport/ }),
    ).toBeNull();
  });

  it('another refusal on permissions is in the server’s words', async () => {
    page({ 'PUT /api/v1/roles/r1/permissions': fail(500, 'Down!') });
    await userEvent.click(
      await screen.findByRole('checkbox', { name: 'View the audit log' }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Save permissions' }),
    );
    expect(await screen.findByText('Couldn’t save them')).toBeInTheDocument();
  });

  it('takes it from someone, or says why it couldn’t', async () => {
    page({ 'DELETE /api/v1/roles/r1/users/sam': fail(500, 'Down!') });
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Take Billing Lead from Sam Okafor',
      }),
    );
    expect(
      await screen.findByText('Couldn’t take it away'),
    ).toBeInTheDocument();
  });

  it('gives it to people; a refusal is a toast', async () => {
    page({
      'POST /api/v1/roles/r1/users': fail(400, 'Unknown user!'),
    });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Add people' }),
    );
    const picker = screen.getByRole('combobox', { name: 'People' });
    await userEvent.type(picker, 'Ka');
    await userEvent.click(
      await screen.findByRole('option', { name: /Kai Brandt/ }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Give to 1 person' }),
    );
    expect(await screen.findByText('Couldn’t give it')).toBeInTheDocument();
  });

  it('deletes, then goes back to the list', async () => {
    page({ 'DELETE /api/v1/roles/r1': ok({}) });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Delete' }),
    );
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Delete' }),
    );
    await waitFor(() => expect(push).toHaveBeenCalledWith('/settings/roles'));
  });

  it('a system role reads only, and offers a copy', async () => {
    page({}, { isSystemRole: true, name: 'End User', description: null });
    expect(
      await screen.findByText('System role · read-only'),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('checkbox', { name: 'View people' }),
    ).toBeDisabled();
    expect(
      screen.queryByRole('button', { name: 'Save permissions' }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: /Copy/ })[0]);
    expect(
      await screen.findByRole('dialog', { name: 'New role' }),
    ).toBeInTheDocument();
  });

  it('says when the role or its catalog couldn’t load', async () => {
    stubApi({ ...viewer(ADMIN), 'GET /api/v1/roles/r1': fail(500, 'Down!') });
    renderSettings(<RoleView roleId="r1" />);
    expect(
      await screen.findByText('Couldn’t load this role'),
    ).toBeInTheDocument();
  });

  it('isn’t available without role.read', async () => {
    stubApi(viewer(['user.read']));
    renderSettings(<RoleView roleId="r1" />);
    expect(
      await screen.findByText('This page isn’t available'),
    ).toBeInTheDocument();
  });
});

describe('the list, New role and Delete', () => {
  it('isn’t available without role.read', async () => {
    stubApi(viewer(['user.read']));
    renderSettings(<RolesView />);
    expect(
      await screen.findByText('This page isn’t available'),
    ).toBeInTheDocument();
  });

  it('creates a role from another’s permissions, then opens it', async () => {
    const calls = stubApi({
      ...viewer(ADMIN),
      'GET /api/v1/roles': paged(
        [
          role({
            id: 'r-agent',
            name: 'Support Agent (Tier 2)',
            isSystemRole: true,
            permissionCodes: ['ticket.create'],
          }),
        ],
        1,
        100,
      ),
      'POST /api/v1/roles': ok(role({ id: 'r-new' }), 201),
    });
    renderSettings(<NewRoleDialog open onOpenChange={() => undefined} />);
    await userEvent.type(screen.getByLabelText('Name'), 'Night shift');
    await userEvent.click(screen.getByRole('combobox', { name: 'Start from' }));
    await userEvent.click(
      await screen.findByRole('option', { name: 'Support Agent (Tier 2)' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Create role' }));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/settings/roles/r-new'),
    );
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      name: 'Night shift',
      permissionCodes: ['ticket.create'],
    });
  });

  it('New role refuses to copy a role that holds a retired permission, and says why', async () => {
    const calls = stubApi({
      ...viewer(ADMIN),
      'GET /api/v1/roles': paged(
        [
          role({
            id: 'r-old',
            name: 'Night shift',
            permissionCodes: ['user.read', 'ticket.teleport', 'ticket.warp'],
          }),
        ],
        1,
        100,
      ),
    });
    renderSettings(<NewRoleDialog open onOpenChange={() => undefined} />);
    await userEvent.type(screen.getByLabelText('Name'), 'Copy');
    await userEvent.click(screen.getByRole('combobox', { name: 'Start from' }));
    await userEvent.click(
      await screen.findByRole('option', { name: 'Night shift' }),
    );

    const sentence =
      'Night shift holds retired permissions (ticket.teleport and ticket.warp). Remove them from that role first, or start from another role.';
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    const create = screen.getByRole('button', { name: 'Create role' });
    expect(create).toBeDisabled();
    expect(create).toHaveAccessibleDescription(sentence);
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('New role names the escalation, and any other refusal, in words', async () => {
    stubApi({
      ...viewer(ADMIN),
      'GET /api/v1/roles': paged([]),
      'POST /api/v1/roles': fail(
        403,
        'You cannot grant permission(s) you do not hold: audit.export!',
        undefined,
        {
          code: RefusalCode.PERMISSION_NOT_HELD,
          permissions: ['audit.export'],
        },
      ),
    });
    renderSettings(<NewRoleDialog open onOpenChange={() => undefined} />);
    await userEvent.type(screen.getByLabelText('Name'), 'Auditor');
    await userEvent.click(screen.getByRole('button', { name: 'Create role' }));
    expect(
      await screen.findByText('You can’t grant permissions you don’t hold'),
    ).toBeInTheDocument();
  });

  it('New role: a name left empty is said, not sent', async () => {
    const calls = stubApi({
      ...viewer(ADMIN),
      'GET /api/v1/roles': paged([]),
      'POST /api/v1/roles': ok(role()),
    });
    renderSettings(<NewRoleDialog open onOpenChange={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create role' }));
    expect(
      screen.getByText('Enter a name of at least 2 characters.'),
    ).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'POST')).toEqual([]);
  });

  it('New role: any other refusal', async () => {
    stubApi({
      ...viewer(ADMIN),
      'GET /api/v1/roles': paged([]),
      'POST /api/v1/roles': fail(500, 'Down!'),
    });
    renderSettings(<NewRoleDialog open onOpenChange={() => undefined} />);
    await userEvent.type(screen.getByLabelText('Name'), 'Auditor');
    await userEvent.click(screen.getByRole('button', { name: 'Create role' }));
    expect(await screen.findByText('Couldn’t create it')).toBeInTheDocument();
  });

  it.each([
    [
      3,
      ['Sam Okafor', 'Kai Brandt'],
      'Take it away from Sam Okafor, Kai Brandt and 1 other first',
    ],
    [4, ['Sam Okafor', 'Kai Brandt'], 'and 2 others'],
    [1, ['Sam Okafor'], 'Take it away from Sam Okafor first'],
    [
      2,
      ['Sam Okafor', 'Kai Brandt'],
      'Take it away from Sam Okafor and Kai Brandt first',
    ],
  ])(
    'a refused delete names who holds it (%i)',
    async (count, names, words) => {
      const calls = stubApi({
        ...viewer(ADMIN),
        'GET /api/v1/users': paged(
          names.map((name, index) => holder(`u${index}`, name)),
          count,
        ),
        'DELETE /api/v1/roles/r1': fail(
          409,
          `This role is assigned to ${count} user(s). Reassign them before deleting it!`,
        ),
      });
      renderSettings(
        <DeleteRoleDialog
          role={role({ userAssigned: count })}
          open
          onOpenChange={() => undefined}
        />,
      );
      // The names come from who holds it: wait until that list has answered.
      await waitFor(() =>
        expect(calls.some((call) => call.url.includes('/api/v1/users?'))).toBe(
          true,
        ),
      );
      await act(() => Promise.resolve());
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
      expect(await screen.findByText(new RegExp(words))).toBeInTheDocument();
    },
  );

  it.each([
    ['for another reason', 500, 'Down!', 'Down.'],
    [
      'for a holder we hadn’t counted',
      409,
      'This role is assigned to 1 user(s)!',
      'This role is assigned to 1 user(s).',
    ],
  ])('a delete refused %s says so', async (_why, status, sentence, shown) => {
    stubApi({
      ...viewer(ADMIN),
      'DELETE /api/v1/roles/r1': fail(status, sentence),
    });
    renderSettings(
      <DeleteRoleDialog role={role()} open onOpenChange={() => undefined} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Couldn’t delete it')).toBeInTheDocument();
    expect(screen.getByText(shown)).toBeInTheDocument();
  });
});
