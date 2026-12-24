/**
 * @file **Constraints Node enforces that a regular expression or a sentence describes.**
 *
 * Node validates request fields with `class-validator` decorators. A password's
 * strength, a phone number's shape, an OTP's digits, a date's ISO form and a slug's
 * pattern are enforced by Node and by nothing behind it (auth-service validates no
 * password or phone), so two things must hold for each: the gateway refuses a value
 * that breaks it, and the document says so, as a `pattern`, a `format`, or a fixed
 * sentence where no keyword can.
 *
 * **Found from the SOURCE, not the document.** A scan from the document outward finds
 * only the constraints it already has. The DTO sources are scanned (`validator-scan.ts`,
 * held to a hostile fixture and a floor), and every such decorator becomes:
 *
 * - **a row:** the field set to a value that breaks it must be refused, with 400, naming
 *   the field, before any peer is called. Each row first requires the SAME request with
 *   a VALID value to reach the peer, so a refusal for another reason cannot satisfy it;
 * - **a check that the document publishes it.**
 *
 * The publishing decorators (`StrongPassword`, `PublishedMatches`, `PublishedISO8601`,
 * `PublishedNumberString`, `PublishedEmail`, `PublishedIsoDay`) are read as the validators
 * they apply.
 *
 * **A stated limit.** A row pins the FIELD, not the validator: it requires the refusal to
 * name the field, and each invalid sample is chosen to break only the validator under
 * test, but nothing checks that mechanically, so a sample that broke two at once would
 * still pass. The mechanical fix, asserting the refusal's message mentions the
 * constraint, is not available: that wording is class-validator's, not this
 * repository's, and a row pinned to a library's text breaks on its next release.
 * Careful samples and this note are the trade.
 *
 * **Throttling.** An authenticated caller is throttled per user and the export routes
 * allow 5 a minute, so every row acts as its own fresh subject ({@link freshSubject}).
 * A PUBLIC route is throttled per address, which a row cannot vary: its rows send two
 * requests each and rely on the suite not spending that budget elsewhere.
 */

import { type Gateway, startGateway } from '../utils/gateway';
import { type Peers, startPeers } from '../utils/peers';
import { rowFor } from '../utils/pending';
import {
  bodySender,
  bodyWith,
  freshSubject,
  hasSchema,
  jsonRequests,
  pathsTo,
  schemaProperty,
} from '../utils/request-bodies';
import { readRunState } from '../utils/run-state';
import { scanDtoDirectory } from '../utils/validator-scan';
import { join } from 'node:path';
import { REPO_ROOT } from '../utils/gateway';

/** A value each side of a validator; an array for a field validated `each`. */
type Sample = { valid: string | string[]; invalid: string | string[] };

const ISO_VALID = '2026-01-01T00:00:00.000Z';

/** A value that satisfies the constraint and one that breaks it, by validator. */
const KINDS: Record<
  string,
  { sample: Sample; expressedBy?: string[]; sentence?: string }
> = {
  // Long enough, so only the character classes are broken: a short value would also fail a
  // length check, and a port that kept only that check would still pass.
  IsStrongPassword: {
    sample: { valid: 'Str0ng!Passw0rd', invalid: 'alllowercaseletters' },
    expressedBy: ['pattern'],
  },
  IsPhoneNumber: {
    sample: { valid: '+14155552671', invalid: 'abc' },
    sentence: 'Must be a valid phone number',
  },
  // A code carries a length range too (4 to 10), so the bad value is the right length.
  IsNumberString: {
    sample: { valid: '123456', invalid: 'abcdef' },
    expressedBy: ['pattern'],
  },
  IsFutureDate: {
    sample: {
      valid: '2999-01-01T00:00:00.000Z',
      invalid: '2000-01-01T00:00:00.000Z',
    },
    sentence: 'Must be a date in the future.',
  },
  IsISO8601: {
    sample: { valid: ISO_VALID, invalid: 'not-a-date' },
    expressedBy: ['format', 'pattern'],
  },
  IsDate: {
    sample: { valid: ISO_VALID, invalid: 'not-a-date' },
    expressedBy: ['format'],
  },
  Matches: { sample: { valid: '', invalid: '' }, expressedBy: ['pattern'] },
};

/** `@Matches` carries a different pattern on each field, so its samples are per field. */
const MATCHES: Record<string, Sample> = {
  slug: { valid: 'acme-co', invalid: 'Bad Slug!' },
  domain: { valid: 'acme.com', invalid: 'not a domain!' },
  stripePriceId: { valid: 'price_123', invalid: 'bad id!' },
  stripeProductId: { valid: 'prod_123', invalid: 'bad id!' },
  // A list of ids, each matched: the invalid list holds one bad id.
  removePrices: { valid: ['price_123'], invalid: ['bad id!'] },
  dob: { valid: '1990-03-14', invalid: '1990-03-14T00:00:00Z' },
  // The day ranges: a timestamp is the value the day pattern refuses.
  from: { valid: '2026-01-01', invalid: '2026-01-01T00:00:00Z' },
  to: { valid: '2026-01-31', invalid: '2026-01-31T00:00:00Z' },
};

/** The publishing decorators, read as the validators they apply. */
const ALIASES: Record<string, string> = {
  StrongPassword: 'IsStrongPassword',
  PublishedMatches: 'Matches',
  PublishedISO8601: 'IsISO8601',
  PublishedNumberString: 'IsNumberString',
  PublishedEmail: 'IsEmail',
  PublishedIsoDay: 'Matches',
};
const kindOf = (decorator: string) => ALIASES[decorator] ?? decorator;

type Unpublished = { schema: string; property: string; kind: string };

type Found = Unpublished & {
  role: 'body' | 'response' | 'other';
  published: boolean;
};

const requests = jsonRequests();

/** Whether the published schema carries the rule: its keyword, or its sentence. */
function isPublished(schema: string, property: string, kind: string): boolean {
  const published = schemaProperty(schema, property);
  if (!published) return false;
  const { expressedBy = [], sentence } = KINDS[kind];
  const { description } = published as { description?: string };

  return (
    // An array's rule is its items' (`removePrices`, each id matched).
    expressedBy.some(
      (keyword) =>
        keyword in published ||
        keyword in ((published as { items?: object }).items ?? {}),
    ) ||
    (sentence !== undefined && (description ?? '').includes(sentence))
  );
}
const reachedFromARequest = (schema: string) =>
  requests.some((request) => pathsTo(request.schema, schema).length > 0);

/**
 * Every property carrying one of these validators, whether the published schema says
 * so, and what its class is: a request BODY (reachable from a request), a RESPONSE (a
 * schema no request reaches, whose validators nothing runs), or OTHER (no component
 * schema at all: a query-string DTO or the inbound-mail DTO, whose fields these rows do
 * not send).
 */
const found: Found[] = scanDtoDirectory(
  join(REPO_ROOT, 'services/api-gateway/src/modules'),
).flatMap((dto) =>
  dto.properties.flatMap((property) =>
    property.decorators
      .map(kindOf)
      .filter((kind) => kind in KINDS)
      .map((kind) => ({
        schema: dto.name,
        property: property.name,
        kind,
        published: isPublished(dto.name, property.name, kind),
        role: reachedFromARequest(dto.name)
          ? 'body'
          : hasSchema(dto.name)
            ? 'response'
            : 'other',
      })),
  ),
);
/** The constrained request-body fields: each gets a row, and must be published. */
const unpublished = found.filter((item) => item.role === 'body');

/**
 * Unpublished validators on fields these rows CANNOT send, named so they are not
 * mistaken for covered: query-string DTOs (`from`/`to` ranges) and the inbound-mail
 * DTO. They are part of the same gap and need rows of their own.
 */
const NOT_A_BODY = found
  .filter((item) => item.role === 'other')
  .map((item) => `${item.schema}.${item.property} (${item.kind})`);

const sampleFor = (item: Unpublished): Sample | undefined =>
  item.kind === 'Matches' ? MATCHES[item.property] : KINDS[item.kind].sample;

/**
 * A value that satisfies EVERY validator on the field, not only the one a row breaks:
 * `lockedUntil` is an ISO date AND in the future, so a past date is refused for the
 * second reason and would make the first row prove nothing. The most restrictive
 * validator wins.
 */
const MOST_RESTRICTIVE = [
  'IsFutureDate',
  'IsStrongPassword',
  'IsPhoneNumber',
  'IsNumberString',
  'Matches',
  'IsISO8601',
  'IsDate',
];
const validFor = (item: Unpublished): string | string[] => {
  const kinds = unpublished
    .filter((u) => u.schema === item.schema && u.property === item.property)
    .map((u) => u.kind);
  const strongest =
    MOST_RESTRICTIVE.find((kind) => kinds.includes(kind)) ?? item.kind;

  return sampleFor({ ...item, kind: strongest })!.valid;
};

type Row = {
  request: ReturnType<typeof jsonRequests>[number];
  path: (string | number)[];
  item: Unpublished;
};

const rows: Row[] = unpublished.flatMap((item) =>
  requests.flatMap((request) =>
    pathsTo(request.schema, item.schema).map((path) => ({
      request,
      path,
      item,
    })),
  ),
);

const keyOf = (row: Row) =>
  `${row.request.method} ${row.request.path} ${row.item.property} ${row.item.kind}`;

describe('the scan itself', () => {
  it('finds at least the 22 fields measured when this was written, across at least 5 kinds', () => {
    // A result of 19 is a finding about the scan, not a tidier number.
    const fields = new Set(unpublished.map((u) => `${u.schema}.${u.property}`));
    const kinds = new Set(unpublished.map((u) => u.kind));

    expect(fields.size).toBeGreaterThanOrEqual(22);
    expect(kinds.size).toBeGreaterThanOrEqual(5);
  });

  it('names the unpublished validators on fields these rows cannot send, so they are not mistaken for covered', () => {
    // Query-string and inbound-mail DTOs. Each is a real instance of the same gap.
    expect(NOT_A_BODY.length).toBeGreaterThan(0);
    expect(NOT_A_BODY.sort()).toEqual([
      'AnalyticsRangeQueryDto.from (Matches)',
      'AnalyticsRangeQueryDto.to (Matches)',
      'FinanceEventsQueryDto.from (Matches)',
      'FinanceEventsQueryDto.to (Matches)',
      'InboundEmailDto.messageId (Matches)',
      'InboundEmailDto.receivedAt (IsISO8601)',
    ]);
  });

  it('**finds every constrained body field published**: a `pattern`, a `format`, or its sentence', () => {
    expect(
      unpublished
        .filter((u) => !u.published)
        .map((u) => `${u.schema}.${u.property} (${u.kind})`),
    ).toEqual([]);
  });

  it('has a sample for every unpublished field, so none is silently uncovered', () => {
    expect(
      unpublished
        .filter((u) => !sampleFor(u))
        .map((u) => `${u.schema}.${u.property} (${u.kind})`),
    ).toEqual([]);
  });

  it('reaches every unpublished field from a route the rows can send', () => {
    const reached = new Set(
      rows.map((r) => `${r.item.schema}.${r.item.property}`),
    );

    expect(
      unpublished
        .filter((u) => !reached.has(`${u.schema}.${u.property}`))
        .map((u) => `${u.schema}.${u.property}`),
    ).toEqual([]);
  });
});

describe('a constraint the document does not publish', () => {
  let gateway: Gateway;
  let peers: Peers;

  beforeAll(async () => {
    const { redisUrl, natsUrl } = readRunState();
    peers = await startPeers();
    gateway = await startGateway({
      ...peers.env,
      REDIS_URL: redisUrl,
      NATS_URL: natsUrl,
    });
  }, 90_000);

  afterAll(async () => {
    await gateway.stop();
    await peers.stop();
  });

  const send = bodySender(
    () => gateway,
    () => peers,
  );

  // One row per field and route, each with a LITERAL title, so a failure names both.
  for (const row of rows) {
    rowFor('Ops')(
      `**\`${row.request.method} ${row.request.path}\` refuses a \`${row.item.property}\` that breaks \`@${row.item.kind}\`, before any peer is called**`,
      async () => {
        const sample = sampleFor(row.item)!;
        const { body, target } = bodyWith(row.request.schema, row.path);
        const subject = freshSubject();

        target[row.item.property] = validFor(row.item);
        const accepted = await send(row.request, body, subject);
        if (accepted.asked.length === 0) {
          throw new Error(
            `${keyOf(row)}: the VALID value was itself refused (${accepted.status} ${JSON.stringify(accepted.body)}), so the row would prove nothing`,
          );
        }

        target[row.item.property] = sample.invalid;
        const refused = await send(row.request, body, subject);

        expect(refused.status).toBe(400);
        // Which refusal: this field's. The field is promised; the sentence is not.
        expect(refused.body).toMatchObject({
          details: { fields: [[...row.path, row.item.property].join('.')] },
        });
        expect(refused.asked).toEqual([]);
      },
    );
  }
});
