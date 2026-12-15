/**
 * @jest-environment ./jest/node-environment.cjs
 */
import {
  firebaseOrigins,
  firebaseWebConfig,
  storageOrigin,
} from './firebase-config';

describe('firebase config', () => {
  const env = {
    FIREBASE_API_KEY: 'key',
    FIREBASE_AUTH_DOMAIN: 'acme.firebaseapp.com',
    FIREBASE_PROJECT_ID: 'acme',
  };

  it('is the three values, and the emulator when one is named', () => {
    expect(firebaseWebConfig(env)).toEqual({
      apiKey: 'key',
      authDomain: 'acme.firebaseapp.com',
      projectId: 'acme',
      emulatorUrl: null,
    });
    expect(
      firebaseWebConfig({
        ...env,
        FIREBASE_AUTH_EMULATOR_URL: 'http://localhost:9099',
      })?.emulatorUrl,
    ).toBe('http://localhost:9099');
  });

  it('is none without any one of the three', () => {
    for (const name of Object.keys(env)) {
      expect(firebaseWebConfig({ ...env, [name]: '' })).toBeNull();
    }
  });

  it('lets the page reach Google’s sign-in, or only the emulator', () => {
    const config = firebaseWebConfig(env);
    expect(firebaseOrigins(config)).toEqual({
      connect: [
        'https://identitytoolkit.googleapis.com',
        'https://securetoken.googleapis.com',
      ],
      frame: ['https://acme.firebaseapp.com'],
    });
    expect(
      firebaseOrigins(
        firebaseWebConfig({
          ...env,
          FIREBASE_AUTH_EMULATOR_URL: 'http://localhost:9099/x',
        }),
      ),
    ).toEqual({
      connect: ['http://localhost:9099'],
      frame: ['http://localhost:9099'],
    });
    expect(firebaseOrigins(null)).toEqual({ connect: [], frame: [] });
  });

  it('reads files from Google’s storage, or the storage emulator', () => {
    expect(storageOrigin({})).toBe('https://storage.googleapis.com');
    expect(
      storageOrigin({
        FIREBASE_STORAGE_EMULATOR_URL: 'http://localhost:9199/v0',
      }),
    ).toBe('http://localhost:9199');
  });
});
