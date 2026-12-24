import { RefusalCode } from '@synapsedesk/contracts';
import { readRepoFiles } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';

/**
 * Every {@link RefusalCode} is sent by a service and has a contract row, and
 * no code is sent as a bare string: a client that switches on a code nobody
 * sends, or misses one nobody listed, shows the wrong words.
 *
 * It reads the names in the source, so it can't tell that a code is sent for
 * the right refusal: the service's own suite does.
 */
describe('the refusal codes', () => {
  const services = readRepoFiles('services/*/src/**')
    .filter(
      ({ path }) =>
        path.endsWith('.ts') &&
        !path.endsWith('.spec.ts') &&
        !path.includes('/generated/'),
    )
    .map(({ path, text }) => ({ path, code: stripComments(text) }));

  const named = (code: string): string[] =>
    [...code.matchAll(/\bRefusalCode\.(\w+)/g)].map(([, name]) => name);

  it('**every code is sent by a service**', () => {
    const sent = new Set(services.flatMap(({ code }) => named(code)));

    expect([...sent].sort()).toEqual(Object.keys(RefusalCode).sort());
  });

  it('**every code has a contract row**', () => {
    const [{ text }] = readRepoFiles(
      'test/gateway-contract/specs/refusal-codes.contract-spec.ts',
    );

    expect([...new Set(named(stripComments(text)))].sort()).toEqual(
      Object.keys(RefusalCode).sort(),
    );
  });

  it('**no code is sent as a bare string**', () => {
    const BARE =
      /with(?:Details|ErrorDetails|RefusalCode)\([^;]*?\bcode: ['"`]/;

    expect(BARE.test("withErrorDetails(text, { code: 'SLUG_TAKEN' });")).toBe(
      true,
    );
    expect(
      services.filter(({ code }) => BARE.test(code)).map(({ path }) => path),
    ).toEqual([]);
  });
});
