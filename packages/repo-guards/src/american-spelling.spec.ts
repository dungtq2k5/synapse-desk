import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * American spelling, everywhere the repository is written: code, identifiers,
 * comments, prose strings, test names, scripts and docs.
 *
 * **Unanchored and case-insensitive**, so an identifier counts:
 * `PermissionCatalogue`, `recognisePage` and `TwoFactorEnrolmentGuard` are
 * each one finding. A word boundary would miss all three.
 *
 * Kept as written, by exact token: the ARIA attribute (`aria-labelledby`,
 * `labelledBy`), the stored and wire enum member `CANCELLED` (any all-caps
 * token holding it, gRPC's status name included), and third-party names
 * (Google sign-in's `isCancelledResponse` and its `'cancelled'` value,
 * Firebase's `auth/cancelled-popup-request`, Python's `CancelledError`, Web
 * Audio's `createAnalyser`, and GitHub Actions' `cancelled()` in a workflow).
 */
describe('American spelling', () => {
  /** A British form; each matches inside a longer identifier too. */
  const FORMS: readonly RegExp[] = [
    /(?:organ|real|recogn|normal|initial|serial|priorit|authori|custom|final|minim|maxim|summar|optim|synchron|util|sanit|apolog|character|categor|critic|memor|visual|standard|capital|local|central|material|special|stabil|symbol|token|penal|random|personal|rational|neutral|general|legitim|scrutin|theor|harmon|mobil|digit|modern|monet|polar|parametr|vector|quant|familiar|equal|civil|commercial|regular|formal|styl|item|virtual|linear|canonical|raster)is(?:ations?|able|ers?|ing|ed|es|e)(?-i:(?![a-z]))/i,
    /analys(?:ers?|ing|ed|e)(?-i:(?![a-z]))/i,
    /(?:cancel|label|model|signal|travel|level|total|fuel|channel|tunnel|dial)l(?:able|ers?|ing|ed)(?-i:(?![a-z]))/i,
    /(?:behavi|col|hon|fav|neighb|lab|flav|hum|rum|endeav)our/i,
    /catalogu(?:ing|es|ed|e)(?-i:(?![a-z]))/i,
    /(?:(?-i:(?<![a-z]))|(?-i:(?=[A-Z])))centr(?:ing|es|ed|e)(?-i:(?![a-z]))/i,
    /(?:(?-i:(?<![a-z]))|(?-i:(?=[A-Z])))theatres?(?-i:(?![a-z]))/i,
    /(?:defen|offen|preten)ce(?-i:(?![a-z]))/i,
    /(?:(?-i:(?<![a-z]))|(?-i:(?=[A-Z])))licences?(?-i:(?![a-z]))/i,
    /judgements?/i,
    /acknowledgements?/i,
    /artefacts?/i,
    /enrol(?:ments?|s)?(?-i:(?![a-z]))/i,
    /fulfil(?:ments?|s)?(?-i:(?![a-z]))/i,
    /(?:(?-i:(?<![a-z]))|(?-i:(?=[A-Z])))(?:grey(?:s|ed|ing)?|ageing|whilst|amongst|programmes?)(?-i:(?![a-z]))/i,
  ];

  /** Tokens kept as written: see the file's docblock. */
  const ALLOWED = new Set([
    'aria-labelledby',
    'labelledBy',
    'isCancelledResponse',
    'cancelled-popup-request',
    'CancelledError',
    'createAnalyser',
  ]);

  /** Third-party values, allowed by token in the one file that names them. */
  const ALLOWED_IN: Readonly<Record<string, ReadonlySet<string>>> = {
    'apps/mobile/src/lib/google-sign-in.ts': new Set(['cancelled']),
    'apps/mobile/src/lib/google-sign-in.spec.ts': new Set(['cancelled']),
  };

  /** Not ours to spell: archived records, test corpora, generated and binary files. */
  const SKIPPED =
    /^docs\/archive\/|^services\/rag-service\/eval\/|^scripts\/seed-demo\/fixtures\/|\/generated\/|\/migrations\/|package-lock\.json$|\.lock$|\.(png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|zip|docx|xlsx|pem|key|crt|heic|heif|svg|jar|gz|mp4|mov)$/;

  /** GitHub Actions' own status function, `cancelled()`, in a workflow. */
  const ACTIONS_STATUS_CALL = (path: string, text: string, at: number) =>
    path.startsWith('.github/workflows/') && text.startsWith('cancelled(', at);

  const findings = (path: string, text: string): string[] =>
    [...text.matchAll(/[A-Za-z0-9_-]+/g)].flatMap((match) => {
      const [token] = match;
      if (ALLOWED.has(token) || ALLOWED_IN[path]?.has(token)) return [];
      if (ACTIONS_STATUS_CALL(path, text, match.index)) return [];
      if (token === token.toUpperCase() && token.includes('CANCELL')) return [];
      // An all-caps token is read in lowercase, so its boundaries work:
      // `ENROLLMENT` is the American form, not `ENROL` + `LMENT`.
      const word = token === token.toUpperCase() ? token.toLowerCase() : token;
      return FORMS.some((form) => form.test(word)) ? [`${path}: ${token}`] : [];
    });

  const corpus = () =>
    repoFiles().filter(
      (path) =>
        !SKIPPED.test(path) && !path.endsWith('american-spelling.spec.ts'),
    );

  it('**1. no tracked file spells a word the British way**', () => {
    const found = readListed(corpus()).flatMap(({ path, text }) =>
      findings(path, text),
    );

    expect(found).toEqual([]);
  });

  it('**2. …and the scan sees each kind of form, and spares the allowed tokens**', () => {
    const sample = [
      'const PermissionCatalogue = recognisePage(TwoFactorEnrolmentGuard);',
      '// behaviour, cancelled, labelled, centre, defence, judgement',
      '<div aria-labelledby="x" labelledBy="y">',
      'IngestionJobStatus.CANCELLED; INGESTION_JOB_STATUS_CANCELLED; cancellation; ENROLLMENT; ENROLMENT',
    ].join('\n');

    expect(
      findings('sample.ts', sample).map((line) => line.split(': ')[1]),
    ).toEqual([
      'PermissionCatalogue',
      'recognisePage',
      'TwoFactorEnrolmentGuard',
      'behaviour',
      'cancelled',
      'labelled',
      'centre',
      'defence',
      'judgement',
      'ENROLMENT',
    ]);
  });

  it('**3. the scan reaches the whole repository**', () => {
    // An empty listing would pass row 1 over nothing.
    const files = corpus();

    expect(files.length).toBeGreaterThan(1500);
    expect(files.some((path) => path.endsWith('.md'))).toBe(true);
  });

  it("**4. a workflow may call GitHub Actions' `cancelled()`; prose there may not say it**", () => {
    const workflow = 'if: ${{ !cancelled() }}\n# a cancelled run';

    expect(findings('.github/workflows/ci.yml', workflow)).toEqual([
      '.github/workflows/ci.yml: cancelled',
    ]);
    expect(findings('scripts/run.mjs', 'if (cancelled()) {}')).toEqual([
      'scripts/run.mjs: cancelled',
    ]);
  });
});
