import { render, screen } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { SecurityView } from './security-view';

let mockOrganization: { name: string; enforceTwoFactor: boolean } | undefined;
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  useOrganizationsControllerGetV1: () => ({
    data: mockOrganization && { data: mockOrganization },
  }),
}));
let mockHasPassword = true;
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      warning: null,
      me: {
        user: { email: 'priya@n.health', isTwoFactorEnabled: true },
        hasPassword: mockHasPassword,
        organizationName: 'Northwind Health',
      },
    },
  }),
}));
// The sections have their own specs; here, what the screen hands them.
jest.mock('./password-section', () => ({
  PasswordSection: ({ hasPassword }: { hasPassword: boolean }) => {
    const { Text } =
      jest.requireActual<typeof import('react-native')>('react-native');
    return <Text>{`password: ${String(hasPassword)}`}</Text>;
  },
}));
jest.mock('./two-step-section', () => ({
  TwoStepSection: (props: {
    enabled: boolean;
    required: boolean;
    organizationName: string;
    hasPassword: boolean;
  }): ReactNode => {
    const { Text } =
      jest.requireActual<typeof import('react-native')>('react-native');
    return (
      <Text>{`two-step: ${String(props.enabled)} ${String(props.required)} ${props.organizationName} ${String(props.hasPassword)}`}</Text>
    );
  },
}));
jest.mock('./sessions-section', () => ({ SessionsSection: () => null }));

beforeEach(() => {
  mockOrganization = undefined;
  mockHasPassword = true;
});

describe('SecurityView', () => {
  it('says whether the organization requires two-step, by its name', async () => {
    mockOrganization = { name: 'Northwind', enforceTwoFactor: true };
    await render(<SecurityView />);
    expect(screen.getByText('Security')).toBeOnTheScreen();
    expect(
      screen.getByText('two-step: true true Northwind true'),
    ).toBeOnTheScreen();
  });

  it('doesn’t require it before the organization is known, naming the session’s organization', async () => {
    mockHasPassword = false;
    await render(<SecurityView />);
    expect(screen.getByText('password: false')).toBeOnTheScreen();
    expect(
      screen.getByText('two-step: true false Northwind Health false'),
    ).toBeOnTheScreen();
  });
});
