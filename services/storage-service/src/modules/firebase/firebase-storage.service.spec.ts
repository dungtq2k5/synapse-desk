import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { FirebaseStorageService } from './firebase-storage.service';

const service = (env: Record<string, string | undefined>) =>
  new FirebaseStorageService({
    get: (key: string) => env[key],
    getOrThrow: (key: string) => {
      const value = env[key];
      if (value === undefined) throw new Error(`missing ${key}`);
      return value;
    },
  } as unknown as ConfigService);

describe('FirebaseStorageService', () => {
  it('names the emulator origin from its host, or none', () => {
    expect(
      service({
        FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
      }).emulatorOrigin(),
    ).toBe('http://127.0.0.1:9199');
    expect(service({}).emulatorOrigin()).toBeNull();
  });

  it('**refuses to start without its service account file**, naming the path', () => {
    const missing = join(tmpdir(), 'no-such-dir', 'key.json');

    expect(() =>
      service({
        FIREBASE_STORAGE_SERVICE_ACCOUNT_PATH: missing,
        FIREBASE_STORAGE_BUCKET: 'bucket',
      }).onModuleInit(),
    ).toThrow(
      `Firebase Storage service account not found at '${missing}'. Set FIREBASE_STORAGE_SERVICE_ACCOUNT_PATH.`,
    );
  });

  it('**is not configured before it starts, nor once its key file is gone**, which readiness reports', () => {
    expect(service({}).isConfigured()).toBe(false);

    // Started against a key file, then the file removed: the readiness probe
    // must turn red rather than keep answering from the bucket handle.
    const dir = mkdtempSync(join(tmpdir(), 'storage-key-'));
    const keyPath = join(dir, 'key.json');
    writeFileSync(keyPath, '{}');
    const started = service({
      FIREBASE_STORAGE_SERVICE_ACCOUNT_PATH: keyPath,
      FIREBASE_STORAGE_BUCKET: 'bucket',
    });
    Object.assign(started, { bucketHandle: {}, keyPath });
    expect(started.isConfigured()).toBe(true);

    rmSync(dir, { recursive: true });
    expect(started.isConfigured()).toBe(false);
  });
});
