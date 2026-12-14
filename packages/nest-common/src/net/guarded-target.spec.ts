import {
  addressIsDenied,
  buildGuardedLookup,
  DeniedTargetError,
  deniedLiteral,
  privateTargetsAllowed,
} from './guarded-target';

/**
 * The deny decision, address by address — no DNS, no network.
 *
 * The guard's whole reason for exporting `addressIsDenied` is that its
 * property is decidable without depending on what any hostname resolves to on
 * the machine running the suite. This is that decision.
 *
 * **The tables are driven by BYTE-VALUE equivalence classes, not by
 * spellings** — every way of writing the same sixteen bytes must answer the
 * same, because the two producers disagree on notation: `getaddrinfo` prints
 * embedded IPv4 dotted (`::127.0.0.1`) while the WHATWG URL parser prints
 * pure hex (`::7f00:1`). Two loopback spellings slipped a notation-by-
 * notation list; this axis is the one both misses fell on.
 */
describe('webhook target guard', () => {
  it('**refuses every private, loopback and link-local range**', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '127.0.0.1',
      '169.254.169.254', // the cloud metadata endpoint
      '172.16.5.5',
      '192.168.1.1',
      '100.100.0.1', // CGNAT
      'fd00::1', // fc00::/7
      'fe80::1', // link-local
    ]) {
      expect([address, addressIsDenied(address)]).toEqual([address, true]);
    }
  });

  it('**refuses loopback in EVERY spelling the two producers emit**', () => {
    // One address — sixteen bytes ending 0x7f000001 — through every prefix
    // that embeds an IPv4 address, in both the resolver's dotted notation and
    // the URL parser's hex. The class, not the string, is what is denied.
    for (const address of [
      '::ffff:127.0.0.1', // mapped, dotted (resolver)
      '::ffff:7f00:1', // mapped, hex (URL parser)
      '0:0:0:0:0:ffff:7f00:1', // mapped, uncompressed — no producer emits it;
      // the numeric parse refuses it structurally rather than by argument
      '::127.0.0.1', // deprecated "compatible", dotted (resolver)
      '::7f00:1', // compatible, hex — what `new URL('https://[::127.0.0.1]/')`
      // actually produces, the spelling a dotted-only pattern missed
      '64:ff9b::127.0.0.1', // NAT64 well-known prefix, dotted
      '64:ff9b::7f00:1', // NAT64, hex — open under the notation list
    ]) {
      expect([address, addressIsDenied(address)]).toEqual([address, true]);
    }
  });

  it('**refuses the unspecified and loopback v6 addresses with no special case**', () => {
    // `::` and `::1` need no arm of their own: all of `::/96` sits outside
    // `2000::/3`, so the inversion denies the whole deprecated "compatible"
    // block wholesale. `::2` rides along — allowed under the old string list,
    // denied here.
    for (const address of ['::', '::1', '::2']) {
      expect([address, addressIsDenied(address)]).toEqual([address, true]);
    }
  });

  it('**denies IPv6 outside global unicast `2000::/3`** — the inversion', () => {
    // An allow-list over a space with this many notations cannot be defeated
    // by one nobody wrote down; anything not recognisably public is refused.
    for (const address of ['4000::1', 'ff02::1', '100::1']) {
      expect([address, addressIsDenied(address)]).toEqual([address, true]);
    }
  });

  it('**allows public addresses** — the control, per class', () => {
    // Without these, a guard that refused everything would pass every test
    // above and refuse every legitimate receiver in silence. One control per
    // arm: plain v4, plain v6 global unicast, and the embedded-v4 prefixes
    // carrying a PUBLIC address — NAT64 especially, since in a DNS64 pod
    // every v4-only receiver resolves through it.
    for (const address of [
      '1.1.1.1',
      '8.8.8.8',
      '2606:4700::1111',
      '2001:4860:4860::8888',
      '2a00:1450:4001::1',
      '::ffff:8.8.8.8', // mapped-public
      '64:ff9b::8.8.8.8', // NAT64 to a public v4
    ]) {
      expect([address, addressIsDenied(address)]).toEqual([address, false]);
    }
  });

  // Public unicast only: every block in the IANA special-purpose registries,
  // an address inside it and, where the neighbor is public, one just outside.
  it.each([
    ['IETF protocol assignments', '192.0.0.1', '192.0.1.1'],
    ['documentation TEST-NET-1', '192.0.2.10', '192.0.3.1'],
    ['AS112', '192.31.196.1', '192.31.197.1'],
    ['AMT', '192.52.193.1', '192.52.194.1'],
    ['deprecated 6to4 relay', '192.88.99.1', '192.88.100.1'],
    ['AS112 direct delegation', '192.175.48.1', '192.175.49.1'],
    ['benchmarking', '198.19.255.255', '198.20.0.0'],
    ['documentation TEST-NET-2', '198.51.100.7', '198.51.101.1'],
    ['documentation TEST-NET-3', '203.0.113.7', '203.0.114.1'],
    ['multicast', '224.0.0.1', '223.255.255.255'],
    ['reserved', '240.0.0.1', null],
    ['limited broadcast', '255.255.255.255', null],
  ])(
    '**refuses IPv4 %s, and not its public neighbor**',
    (_block, inside, outside) => {
      expect([inside, addressIsDenied(inside)]).toEqual([inside, true]);
      if (outside) {
        expect([outside, addressIsDenied(outside)]).toEqual([outside, false]);
      }
    },
  );

  it.each([
    // Teredo (2001::/32) embeds an IPv4 address: this one is 127.0.0.1's.
    [
      'IETF protocol assignments, Teredo included',
      '2001::ffff:7f00:1',
      '2001:200::1',
    ],
    ['the top of the IETF block', '2001:1ff:ffff::1', '2001:200::1'],
    ['documentation 2001:db8::/32', '2001:db8::1', '2001:db9::1'],
    // 6to4 embeds an IPv4 address: 2002:7f00:1:: is 127.0.0.1's.
    ['6to4', '2002:7f00:1::', '2003::1'],
    ['AS112 direct delegation', '2620:4f:8000::1', '2620:4f:8001::1'],
    ['documentation 3fff::/20', '3fff::1', '3fff:1000::1'],
  ])(
    '**refuses IPv6 %s inside 2000::/3, and not its public neighbor**',
    (_block, inside, outside) => {
      expect([inside, addressIsDenied(inside)]).toEqual([inside, true]);
      expect([outside, addressIsDenied(outside)]).toEqual([outside, false]);
    },
  );

  it('**refuses NAT64 local-use and NAT64 to the metadata endpoint**', () => {
    for (const address of ['64:ff9b:1::808:808', '64:ff9b::a9fe:a9fe']) {
      expect([address, addressIsDenied(address)]).toEqual([address, true]);
    }
  });

  it('refuses a non-address outright — fail-closed, not decoded', () => {
    // `0177.0.0.1` is octal loopback to inet_aton but NOT an IP to `isIP`
    // (which is 0 for it) — it is refused for being unrecognizable, not for
    // being loopback. Where octal spelling actually matters is the URL path,
    // and there `new URL()` canonicalizes it to dotted decimal before any
    // check runs — pinned in `deniedLiteral`'s tests below.
    for (const address of ['not-an-ip', '0177.0.0.1', 'fe80::1%eth0']) {
      expect([address, addressIsDenied(address)]).toEqual([address, true]);
    }
  });

  describe('deniedLiteral — the host that never reaches a resolver', () => {
    it('**judges an IP-literal hostname, brackets stripped**', () => {
      // `new URL(...).hostname` keeps IPv6 brackets — `"[::1]"` — under which
      // `isIP` sees no address at all. The strip is load-bearing: without it
      // the check silently covers IPv4 only.
      expect(deniedLiteral('127.0.0.1')).toBe('127.0.0.1');
      expect(deniedLiteral('169.254.169.254')).toBe('169.254.169.254');
      expect(deniedLiteral('[::1]')).toBe('::1');
      expect(deniedLiteral('[::ffff:7f00:1]')).toBe('::ffff:7f00:1');
      expect(deniedLiteral('[::7f00:1]')).toBe('::7f00:1');
    });

    it('**passes hostnames and public literals through** — the control', () => {
      // A hostname is not this check's business — it reaches the guarded
      // `lookup`, which is the control for everything that resolves.
      expect(deniedLiteral('hooks.example.com')).toBeNull();
      expect(deniedLiteral('localhost')).toBeNull();
      expect(deniedLiteral('8.8.8.8')).toBeNull();
      expect(deniedLiteral('[2606:4700::1111]')).toBeNull();
    });

    it('**the URL parser canonicalizes spelling games before the check**', () => {
      // Octal and single-integer IPv4 forms never reach `deniedLiteral` as
      // written: `new URL()` canonicalizes them first, which is exactly why
      // the check must take the PARSED hostname and never the raw string.
      expect(new URL('https://0177.0.0.1/').hostname).toBe('127.0.0.1');
      expect(new URL('https://2130706433/').hostname).toBe('127.0.0.1');
      expect(new URL('https://[::127.0.0.1]/').hostname).toBe('[::7f00:1]');

      for (const url of [
        'https://0177.0.0.1/',
        'https://2130706433/',
        'https://[::127.0.0.1]/',
      ]) {
        expect([url, deniedLiteral(new URL(url).hostname)]).not.toEqual([
          url,
          null,
        ]);
      }
    });
  });

  it('**the escape hatch needs BOTH halves, and honors development only**', () => {
    // Off by default, and — the load-bearing half — ignored outside
    // development no matter what the variable says, so a copied .env cannot
    // carry it into production.
    expect(privateTargetsAllowed({})).toBe(false);
    expect(privateTargetsAllowed({ flag: 'true' })).toBe(false);
    expect(privateTargetsAllowed({ NODE_ENV: 'development' })).toBe(false);
    expect(
      privateTargetsAllowed({ NODE_ENV: 'production', flag: 'true' }),
    ).toBe(false);
    expect(
      privateTargetsAllowed({ NODE_ENV: 'development', flag: 'true' }),
    ).toBe(true);
  });
});

describe('buildGuardedLookup — resolve, check every address, pin', () => {
  type Entry = { address: string; family: number };
  const resolving = (answer: Error | Entry[]) =>
    ((
      _host: string,
      _options: unknown,
      callback: (error: Error | null, addresses?: Entry[]) => void,
    ) =>
      answer instanceof Error
        ? callback(answer)
        : callback(null, answer)) as never;
  const lookUp = (
    answer: Error | Entry[],
    options: { allowPrivate?: boolean; all?: boolean } = {},
  ) =>
    new Promise<{ error: Error | null; address: unknown; family?: number }>(
      (done) =>
        buildGuardedLookup({
          allowPrivate: options.allowPrivate ?? false,
          resolve: resolving(answer),
        })(
          'hooks.example.com',
          { all: options.all },
          (error, address, family) => done({ error, address, family }),
        ),
    );
  const PUBLIC = { address: '8.8.8.8', family: 4 };
  const PUBLIC_V6 = { address: '2606:4700::1111', family: 6 };
  const PRIVATE = { address: '10.0.0.5', family: 4 };

  it('**hands back the first checked address** when one is asked for', async () => {
    expect(await lookUp([PUBLIC, PUBLIC_V6])).toEqual({
      error: null,
      address: '8.8.8.8',
      family: 4,
    });
  });

  it('**hands back every checked address** when all are asked for', async () => {
    expect((await lookUp([PUBLIC, PUBLIC_V6], { all: true })).address).toEqual([
      PUBLIC,
      PUBLIC_V6,
    ]);
  });

  it('**one private address among public ones refuses the lot**, naming it', async () => {
    const { error, address } = await lookUp([PUBLIC, PRIVATE, PUBLIC_V6]);

    expect(error).toBeInstanceOf(DeniedTargetError);
    expect(error?.message).toBe(
      'Refusing to connect to hooks.example.com: it resolves to 10.0.0.5, which is not a public address',
    );
    expect(address).toBe('');
  });

  it('an empty answer is ENOTFOUND, naming the host', async () => {
    const { error } = await lookUp([]);

    expect(error?.message).toBe('hooks.example.com resolved to no addresses');
    expect((error as { code?: string }).code).toBe('ENOTFOUND');
  });

  it("passes the resolver's own error through", async () => {
    const failure = Object.assign(new Error('getaddrinfo EAI_AGAIN'), {
      code: 'EAI_AGAIN',
    });

    expect((await lookUp(failure)).error).toBe(failure);
  });

  it('**asks the resolver for every address**, so none goes unchecked', () => {
    const resolve = jest.fn();
    buildGuardedLookup({ allowPrivate: false, resolve: resolve as never })(
      'hooks.example.com',
      {},
      () => undefined,
    );

    expect(resolve).toHaveBeenCalledWith(
      'hooks.example.com',
      { all: true },
      expect.any(Function),
    );
  });

  it('reads a resolver answer that is not a list as no addresses', async () => {
    const { error } = await lookUp(PUBLIC as unknown as Entry[]);

    expect((error as { code?: string }).code).toBe('ENOTFOUND');
  });

  it('hands back the first address when the caller passes no options at all', async () => {
    const answer = await new Promise<unknown>((done) =>
      buildGuardedLookup({ allowPrivate: false, resolve: resolving([PUBLIC]) })(
        'hooks.example.com',
        undefined,
        (_error, address) => done(address),
      ),
    );

    expect(answer).toBe('8.8.8.8');
  });

  it('**lets a private address through only when the hatch is open**', async () => {
    expect(await lookUp([PRIVATE], { allowPrivate: true })).toEqual({
      error: null,
      address: '10.0.0.5',
      family: 4,
    });
  });
});
