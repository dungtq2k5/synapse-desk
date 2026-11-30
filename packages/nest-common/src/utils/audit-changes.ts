/**
 * A field name that holds a secret: never recorded by value. Anchored at the
 * end, so `inboundToken` and `refreshTokenHash` match and `monthlyAiTokenBudget`
 * doesn't.
 */
const SECRET = /(hash|secret|token)$|password/i;

/** What `auditChanges` returns: the audit row's metadata for an update. */
export type AuditChanges = {
  /** Each recorded field's value before the update. */
  before: Record<string, unknown>;
  /** Each recorded field's value after the update. */
  after: Record<string, unknown>;
  /** Personal fields that changed, by name only. */
  personalFields?: string[];
  /** Fields that changed whose name marks a secret, by name only. */
  redacted?: string[];
};

/**
 * An update's audit metadata, derived from the update's own `data`: every
 * field it wrote whose value changed, with the row's value before and after.
 * A field added to the update later is recorded without a list to keep.
 *
 * - **Personal fields** (`personal`, e.g. `dob`, `gender`) are named in
 *   `personalFields`, never valued.
 * - **A field whose name marks a secret** (ending in `Hash`, `Secret` or
 *   `Token`, or holding `password`) is named in `redacted`, never valued.
 * - **A bigint becomes a number** (every one recorded here is a byte or token
 *   count, far inside `Number.MAX_SAFE_INTEGER`), and a `Date` its ISO
 *   string. The publisher serializes the command with `JSON.stringify`, which
 *   throws on a bigint after the update has committed.
 *
 * @example
 * auditChanges({ maxDocumentBytesOverride: 5242880n }, existing, updated)
 * // { before: { maxDocumentBytesOverride: null },
 * //   after: { maxDocumentBytesOverride: 5242880 } }
 */
export function auditChanges(
  data: object,
  before: object,
  after: object,
  { personal = [] }: { personal?: readonly string[] } = {},
): AuditChanges {
  const was = before as Record<string, unknown>;
  const now = after as Record<string, unknown>;
  const changes: AuditChanges = { before: {}, after: {} };

  for (const [field, written] of Object.entries(data)) {
    if (written === undefined) continue;
    const from = recordable(was[field]);
    const to = recordable(now[field]);
    if (JSON.stringify(from) === JSON.stringify(to)) continue;

    if (personal.includes(field)) {
      (changes.personalFields ??= []).push(field);
    } else if (SECRET.test(field)) {
      (changes.redacted ??= []).push(field);
    } else {
      changes.before[field] = from;
      changes.after[field] = to;
    }
  }

  return changes;
}

/** A value as the audit row can hold it: JSON-safe. */
function recordable(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(recordable);
  return value ?? null;
}
