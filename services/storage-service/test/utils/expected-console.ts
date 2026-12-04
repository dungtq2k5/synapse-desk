/**
 * @file The one console line storage-service's e2e suites are allowed, and must
 * see: google-auth-library's deprecation warning, printed each time
 * firebase-admin builds the Cloud Storage client. firebase-admin (14.5.1, the
 * latest) passes `credentials` itself; our code passes a `credential` to
 * `initializeApp` and nothing more.
 *
 * **Does its work on import**: listed in `jest.e2e.config.ts`'s
 * `setupFilesAfterEnv`, after `no-console.ts`, and kept out of the `index.ts`
 * barrel, which would install it wherever a helper is imported.
 *
 * - Exactly this text is swallowed. Every other console call still fails its
 *   test (`no-console.ts`).
 * - A file in which the warning never appears fails in its `afterAll`: every
 *   storage e2e file builds the client, so a missing warning means
 *   firebase-admin stopped passing `credentials`, and this allowance should go.
 */

export const EXPECTED_WARNING =
  'The `credentials` option is deprecated. Please use the `auth` object constructor instead. For more details, see https://cloud.google.com/docs/authentication/external/externally-sourced-credentials.';

let seen = false;
const guarded = console.warn;

console.warn = (...args: unknown[]) => {
  if (args.length === 1 && args[0] === EXPECTED_WARNING) {
    seen = true;
    return;
  }
  guarded(...args);
};

afterAll(() => {
  if (!seen) {
    throw new Error(
      'The google-auth-library `credentials` deprecation warning never appeared in this file. ' +
        'firebase-admin may have stopped passing `credentials`: remove the allowance in ' +
        'services/storage-service/test/utils/expected-console.ts.',
    );
  }
});
