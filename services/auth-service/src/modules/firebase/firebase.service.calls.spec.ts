import { status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const verifyIdToken = jest.fn();
const apps: object[] = [];
jest.mock('firebase-admin/app', () => ({
  getApps: () => apps,
  cert: (path: string) => ({ certFrom: path }),
  initializeApp: jest.fn((options: object) => ({ initializedWith: options })),
}));
jest.mock('firebase-admin/auth', () => ({
  getAuth: () => ({ verifyIdToken }),
}));
jest.mock('node:fs', () => ({
  ...jest.requireActual<object>('node:fs'),
  existsSync: (path: string) => !path.endsWith('missing.json'),
}));

import { initializeApp } from 'firebase-admin/app';
import { FirebaseService } from './firebase.service';

describe('FirebaseService', () => {
  const build = (keyPath = 'firebase-key.json') => {
    const service = new FirebaseService(
      new ConfigService({ FIREBASE_SERVICE_ACCOUNT_PATH: keyPath }),
    );
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    service.onModuleInit();
    return service;
  };
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(initializeApp).mockClear();
    verifyIdToken.mockReset();
    apps.length = 0;
  });

  it('**starts the admin app from the service account key, once**', () => {
    build();
    expect(initializeApp).toHaveBeenCalledWith({
      credential: { certFrom: `${process.cwd()}/firebase-key.json` },
    });

    apps.push({ existing: true });
    jest.mocked(initializeApp).mockClear();
    build();
    expect(initializeApp).not.toHaveBeenCalled();
  });

  it('**a missing key fails the boot, saying where to get one**', () => {
    expect(() => build('missing.json')).toThrow(
      `Firebase service account key not found at ${process.cwd()}/missing.json. Download it from Firebase console > Project settings > Service accounts > Generate new key.`,
    );
  });

  it('**reads a Google identity, its address normalized, checking revocation**', async () => {
    verifyIdToken.mockResolvedValue({
      email: ' Ada@Example.COM ',
      email_verified: true,
      name: 'Ada',
      picture: 'https://photo',
    });

    await expect(build().verifyGoogleIdToken('tok')).resolves.toEqual({
      email: 'ada@example.com',
      emailVerified: true,
      fullName: 'Ada',
      avatarUrl: 'https://photo',
    });
    expect(verifyIdToken).toHaveBeenCalledWith('tok', true);
  });

  it('an identity without a verified flag, name or picture reads them as false and absent', async () => {
    verifyIdToken.mockResolvedValue({
      email: 'a@b.com',
      email_verified: 'yes',
      name: 7,
    });

    await expect(build().verifyGoogleIdToken('tok')).resolves.toEqual({
      email: 'a@b.com',
      emailVerified: false,
      fullName: null,
      avatarUrl: null,
    });
  });

  it('**a token that fails verification is UNAUTHENTICATED, warned; one with no address is refused**', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const service = build();
    verifyIdToken.mockRejectedValueOnce(new Error('expired'));

    await expect(service.verifyGoogleIdToken('tok')).rejects.toMatchObject({
      error: {
        code: status.UNAUTHENTICATED,
        message: 'Invalid or expired Google sign-in token',
      },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Rejected Firebase ID token: expired'),
    );

    verifyIdToken.mockResolvedValueOnce({ email_verified: true });
    await expect(service.verifyGoogleIdToken('tok')).rejects.toMatchObject({
      error: {
        code: status.INVALID_ARGUMENT,
        message: 'Google account did not provide an email address',
      },
    });
  });
});
