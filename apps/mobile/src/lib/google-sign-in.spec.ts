import {
  GoogleSignin,
  statusCodes,
} from '@react-native-google-signin/google-signin';
import {
  GoogleAuthProvider,
  signInWithCredential,
  signOut,
} from 'firebase/auth';
import { googleIdToken } from './google-sign-in';

jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: jest.fn(),
    hasPlayServices: jest.fn(),
    signIn: jest.fn(),
    signOut: jest.fn(),
  },
  isCancelledResponse: (response: { type: string }) =>
    response.type === 'cancelled',
  isErrorWithCode: (error: unknown) =>
    typeof (error as { code?: unknown }).code === 'string',
  statusCodes: { IN_PROGRESS: 'IN_PROGRESS' },
}));
jest.mock('firebase/app', () => ({
  getApps: () => [],
  initializeApp: jest.fn(() => ({ name: 'app' })),
}));
const mockAuth = { name: 'auth' };
jest.mock('firebase/auth', () => ({
  getAuth: jest.fn(),
  initializeAuth: jest.fn(() => mockAuth),
  inMemoryPersistence: 'memory',
  GoogleAuthProvider: { credential: jest.fn(() => 'credential') },
  signInWithCredential: jest.fn(),
  signOut: jest.fn(),
}));

const signIn = jest.mocked(GoogleSignin.signIn);
const exchange = jest.mocked(signInWithCredential);

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(GoogleSignin.hasPlayServices).mockResolvedValue(true);
  jest.mocked(GoogleSignin.signOut).mockResolvedValue(null);
  jest.mocked(signOut).mockResolvedValue();
});

describe('googleIdToken', () => {
  it('trades Google’s token for Firebase’s, for the project’s web client, and signs out of both', async () => {
    signIn.mockResolvedValue({
      type: 'success',
      data: { idToken: 'google-token' },
    } as never);
    exchange.mockResolvedValue({
      user: { getIdToken: () => Promise.resolve('firebase-token') },
    } as never);

    await expect(googleIdToken()).resolves.toBe('firebase-token');
    expect(GoogleSignin.configure).toHaveBeenCalledWith({
      webClientId: 'web-client.apps.googleusercontent.com',
    });
    expect(GoogleAuthProvider.credential).toHaveBeenCalledWith('google-token');
    expect(exchange).toHaveBeenCalledWith(mockAuth, 'credential');
    expect(signOut).toHaveBeenCalledWith(mockAuth);
    expect(GoogleSignin.signOut).toHaveBeenCalled();
  });

  it('is null when the person closes the picker, asking Firebase nothing', async () => {
    signIn.mockResolvedValue({ type: 'cancelled', data: null });

    await expect(googleIdToken()).resolves.toBeNull();
    expect(exchange).not.toHaveBeenCalled();
  });

  it('is null when a sign-in is already open', async () => {
    signIn.mockRejectedValue(
      Object.assign(new Error('busy'), { code: statusCodes.IN_PROGRESS }),
    );

    await expect(googleIdToken()).resolves.toBeNull();
  });

  it('fails, naming the cause, when Google returns no ID token', async () => {
    signIn.mockResolvedValue({
      type: 'success',
      data: { idToken: null },
    } as never);

    await expect(googleIdToken()).rejects.toThrow(
      'Google returned no ID token',
    );
    expect(exchange).not.toHaveBeenCalled();
  });

  it('passes on any other failure, Play services missing included', async () => {
    jest.mocked(GoogleSignin.hasPlayServices).mockRejectedValue(
      Object.assign(new Error('no play'), {
        code: 'PLAY_SERVICES_NOT_AVAILABLE',
      }),
    );

    await expect(googleIdToken()).rejects.toThrow('no play');
  });
});
