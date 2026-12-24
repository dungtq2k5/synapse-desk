import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * A gRPC call's metadata is built by `packRequestContext`, never by hand.
 *
 * A bare `new Metadata()` in a service sends a call with no organization, no
 * user and no request id, and the service answering it can't tell.
 */
describe('gRPC metadata is built in one place', () => {
  const BARE = /\bnew (?:\w+\.)?Metadata\(/;
  const HOME = 'packages/grpc-proto/src/metadata.ts';

  it('**no source file builds its own, and the one that does is found**', () => {
    const files = repoFiles('services/**/*.ts', 'packages/**/*.ts').filter(
      (file) =>
        file.includes('/src/') &&
        !file.includes('/generated/') &&
        !file.includes('/testing/') &&
        !file.endsWith('.spec.ts'),
    );

    expect(
      readListed(files)
        .filter(({ text }) => BARE.test(text))
        .map(({ path }) => path),
    ).toEqual([HOME]);
  });
});
