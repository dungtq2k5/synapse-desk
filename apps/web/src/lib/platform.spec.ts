import {
  dateRangeText,
  JOB_SEQUENCES,
  RevenueUnavailableReason,
} from '@synapsedesk/contracts';
import {
  aboutOf,
  changedFields,
  changeLines,
  consequence,
  consoleStatus,
  count,
  jobDetails,
  jobsOf,
  jobWords,
  mrrReason,
  organizationAct,
  overLimitLine,
  overLimitWarning,
  parentOf,
  planEditLines,
  platformActionWords,
  reachable,
  reasonOf,
  statusAction,
} from './platform';

jest.mock('@synapsedesk/contracts', () => {
  const actual = jest.requireActual<typeof import('@synapsedesk/contracts')>(
    '@synapsedesk/contracts',
  );
  return { ...actual, dateRangeText: jest.fn(actual.dateRangeText) };
});

const GIB = 1024 ** 3;

describe('statuses', () => {
  it('reads offboarded before the status it was left in', () => {
    expect(consoleStatus('FROZEN', '2026-10-02T00:00:00Z')).toBe('OFFBOARDED');
    expect(consoleStatus('FROZEN', null)).toBe('FROZEN');
    expect(consoleStatus(null, null)).toBe('ACTIVE');
  });

  it('says what each status does, past due with its date', () => {
    expect(consequence('ACTIVE')).toBe('Everything works for its people.');
    expect(consequence('SUSPENDED_PAST_DUE', '2026-10-14T09:00:00Z')).toMatch(
      /Billing still works, so it can pay\. Past due since Oct 14, 2026\.$/,
    );
    expect(consequence('SUSPENDED_PAST_DUE')).toMatch(/so it can pay\.$/);
    expect(consequence('OFFBOARDED')).toMatch(/^Closed: nobody can sign in/);
  });

  it('offers only the statuses the server allows, and names the change', () => {
    expect(reachable('FROZEN')).toEqual(['ACTIVE']);
    expect(reachable('ACTIVE')).toEqual(['SUSPENDED_PAST_DUE', 'FROZEN']);
    expect(reachable('OFFBOARDED')).toEqual([]);
    expect(statusAction('FROZEN' as never)).toBe('Freeze organization');
    expect(statusAction('SUSPENDED_PAST_DUE' as never)).toBe('Mark past due');
    expect(statusAction('ACTIVE' as never)).toBe('Make Active');
    expect(statusAction('PENDING_ONBOARDING' as never)).toBe(
      'Mark as setting up',
    );
  });
});

describe('mrrReason', () => {
  it('maps each server value to the deck’s sentence, never showing the value', () => {
    expect(mrrReason(RevenueUnavailableReason.MIXED_CURRENCIES)).toBe(
      'subscriptions are in more than one currency, so they can’t be added up.',
    );
    expect(mrrReason(RevenueUnavailableReason.NOT_CONFIGURED)).toMatch(
      /^billing isn’t set up/,
    );
    expect(mrrReason(RevenueUnavailableReason.NO_SNAPSHOT)).toMatch(
      /hasn’t been computed yet/,
    );
    expect(mrrReason(RevenueUnavailableReason.SNAPSHOT_UNREADABLE)).toMatch(
      /couldn’t be read/,
    );
    expect(mrrReason(RevenueUnavailableReason.UNSUPPORTED_PRICING)).toMatch(
      /can’t turn into a monthly amount/,
    );
  });
});

describe('jobs', () => {
  it('names jobs and steps, and reads an unknown one as its code', () => {
    expect(jobWords('analytics-daily')).toBe('Analytics rollup, daily');
    expect(jobWords('ai-generation-rollup')).toBe('AI usage rollup');
    expect(jobWords('pending-sweep')).toBe('Abandoned uploads sweep');
    expect(jobWords('something-new')).toBe('something-new');
  });

  it('lists a silent service’s jobs from the schedule', () => {
    expect(jobsOf('notification-service')).toEqual(['webhook-retention']);
    expect(jobsOf('ticket-service')).toEqual([
      'analytics-daily',
      'ticket-hourly',
      'answer-handover',
    ]);
  });

  it('finds a step’s job, and none for a job named after its only step', () => {
    expect(parentOf('ai-generation-rollup')).toBe('ledger-daily');
    expect(parentOf('pending-sweep')).toBe('ticket-hourly');
    expect(parentOf('billing-snapshot')).toBeNull();
  });

  it('says a run’s counts and a range’s days', () => {
    expect(jobDetails({ tenants: 42, rows: 1268 })).toBe(
      '42 organizations, 1,268 rows',
    );
    expect(
      jobDetails(
        { from: '2026-10-01', to: '2026-10-21', tenants: 1, rows: 1 },
        'Northwind Health',
      ),
    ).toBe(
      'Oct 1\u2009–\u200921, 2026, Northwind Health · 1 organization, 1 row',
    );
    expect(jobDetails(null)).toBe('');
  });

  it('says a range’s days as the server names them, west of UTC too', () => {
    jobDetails({ from: '2026-10-01', to: '2026-10-21' });

    // The days are UTC days, whatever zone the reader's browser is in.
    expect(dateRangeText).toHaveBeenLastCalledWith(
      '2026-10-01',
      '2026-10-21',
      'UTC',
    );
  });

  it('names every tracked job and step in words', () => {
    const names: string[] = Object.entries(JOB_SEQUENCES).flatMap(
      ([job, steps]) => [job, ...steps],
    );

    expect(
      names.filter((name) => !jobWords(name) || jobWords(name) === name),
    ).toEqual([]);
  });
});

describe('the platform’s audit words', () => {
  it('words each action, and an unknown one as itself', () => {
    expect(platformActionWords('PLATFORM_JOB_BACKFILLED')).toBe(
      'Recomputed a job’s range',
    );
    expect(platformActionWords('NEW_THING')).toBe('NEW_THING');
    expect(platformActionWords(null)).toBe('—');
  });

  it('says an act on an organization with what changed', () => {
    expect(
      organizationAct('PLATFORM_ORGANIZATION_STATUS_CHANGED', {
        from: 'SUSPENDED_PAST_DUE',
        to: 'ACTIVE',
      }),
    ).toBe('Changed its status: Past due → Active');
    expect(
      organizationAct('PLATFORM_ORGANIZATION_UPDATED', {
        before: { name: 'A', slug: 'a', maxAgentSeats: 25 },
        after: { name: 'A', slug: 'a', maxAgentSeats: 30 },
      }),
    ).toBe('Edited it: seats 25 → 30');
    expect(organizationAct('PLATFORM_ORGANIZATION_UPDATED', {})).toBe(
      'Edited it',
    );
    expect(organizationAct('PLATFORM_ORGANIZATION_CREATED', null)).toBe(
      'Created it',
    );
    expect(organizationAct(undefined, null)).toBe('—');
    expect(changedFields({ before: {}, after: {} })).toBeNull();
  });

  it('says what an edit changed in the limits and the domain, as the plan view words them', () => {
    expect(
      changedFields({
        before: {
          domain: null,
          maxStorageBytes: 50 * 1024 ** 3,
          monthlyAiTokenBudget: 10_000_000,
        },
        after: {
          domain: 'northwind.health',
          maxStorageBytes: 100 * 1024 ** 3,
          monthlyAiTokenBudget: 25_000_000,
        },
      }),
    ).toBe(
      'domain none → northwind.health, storage 50 GB → 100 GB, AI allowance $10.00 → $25.00',
    );
  });

  it('reads a reason only when there is one', () => {
    expect(reasonOf({ reason: 'Paid by wire' })).toBe('Paid by wire');
    expect(reasonOf({ reason: '  ' })).toBeNull();
    expect(reasonOf(null)).toBeNull();
  });

  it('says what each kind of entry is about, and where it opens', () => {
    expect(
      aboutOf({
        action: 'PLATFORM_ORGANIZATION_STATUS_CHANGED',
        resourceType: 'ORGANIZATION',
        resourceId: 'org-1',
        resourceName: 'Lumen Schools',
        metadata: { from: 'ACTIVE', to: 'FROZEN', revokedSessionCount: 31 },
      }),
    ).toEqual({
      name: 'Lumen Schools',
      href: '/platform/organizations/org-1',
      kind: 'Organization',
      details: 'Active → Frozen · 31 sessions signed out',
    });
    expect(
      aboutOf({
        action: 'PLATFORM_ORGANIZATION_CREATED',
        resourceType: 'ORGANIZATION',
        resourceId: 'org-2',
        resourceName: null,
        metadata: { adminEmail: 'dana@cedar.test' },
      }),
    ).toMatchObject({
      name: 'An organization',
      details: 'Org Admin: dana@cedar.test',
    });
    expect(
      aboutOf({
        action: 'PLATFORM_PLAN_APPLIED',
        resourceType: 'SUBSCRIPTION_PLAN',
        resourceId: 'plan-1',
        resourceName: 'Pro',
        metadata: { changedCount: 16 },
      }),
    ).toEqual({
      name: 'Pro',
      href: '/platform/plans/plan-1',
      kind: 'Plan',
      details: '16 organizations changed',
    });
    expect(
      aboutOf({
        action: 'PLATFORM_PLAN_DELETED',
        resourceType: 'SUBSCRIPTION_PLAN',
        resourceId: 'plan-2',
        metadata: { name: 'Legacy' },
      }),
    ).toMatchObject({ name: 'Legacy', href: null, details: null });
    expect(
      aboutOf({
        action: 'PLATFORM_GLOBAL_ROLE_CREATED',
        resourceType: 'ROLE',
        metadata: { name: 'Auditor', permissionCodes: ['a', 'b', 'c'] },
      }),
    ).toEqual({
      name: 'Auditor',
      href: '/platform/roles',
      kind: 'Global role',
      details: '3 permissions',
    });
    expect(
      aboutOf({
        action: 'PLATFORM_JOB_RUN',
        resourceType: 'JOB',
        metadata: { jobName: 'analytics-daily', tenants: 42, rows: 1268 },
      }),
    ).toEqual({
      name: 'Analytics rollup, daily',
      href: '/platform/jobs',
      kind: 'Job',
      details: '42 organizations, 1,268 rows',
    });
    expect(aboutOf({ resourceType: 'JOB', metadata: {} })).toMatchObject({
      name: 'A job',
      details: null,
    });
    expect(aboutOf({ resourceType: null })).toMatchObject({ name: '—' });
  });
});

describe('applying a plan', () => {
  it('says each change in units, the deferred allowance from its next cycle', () => {
    expect(
      changeLines(
        {
          maxAgentSeats: '20 -> 25',
          maxStorageBytes: `${40 * GIB} -> ${50 * GIB}`,
          monthlyAiTokenBudget: '12000000 -> 10000000',
          maxAnalyticsRangeDays: '90 -> 180',
          maxDocumentUploads: '8000 -> 10000',
          aiModelTier: 'FAST -> QUALITY',
          somethingNew: '1 -> 2',
        },
        true,
      ),
    ).toEqual([
      'Seats 20 → 25',
      'Storage 40 GB → 50 GB',
      'AI allowance $12.00 → $10.00 a month, from its next cycle',
      'Analytics ranges 90 → 180 days',
      'Documents 8,000 → 10,000',
      'AI model Fast → Quality',
      'somethingNew 1 → 2',
    ]);
    expect(changeLines({ monthlyAiTokenBudget: '1 -> 2' }, false)).toEqual([
      'AI allowance $0.00 → $0.00 a month',
    ]);
  });

  it('says each limit a subscriber would break', () => {
    expect(overLimitLine({ dimension: 'SEATS', inUse: 31, allowed: 25 })).toBe(
      'Seats: 31 in use, the plan grants 25',
    );
    expect(
      overLimitLine({
        dimension: 'STORAGE',
        inUse: 60 * GIB,
        allowed: 50 * GIB,
      }),
    ).toBe('Storage: 60 GB used, the plan grants 50 GB');
    expect(
      overLimitLine({ dimension: 'DOCUMENTS', inUse: 10412, allowed: 10000 }),
    ).toBe('Documents: 10,412 held, the plan grants 10,000');
  });

  it('names each organization over a limit and the limit it breaks', () => {
    expect(
      overLimitWarning(
        [
          {
            name: 'Lumen Schools',
            items: [{ dimension: 'SEATS', inUse: 31, allowed: 25 }],
          },
          {
            name: 'Gale Insurance',
            items: [{ dimension: 'DOCUMENTS', inUse: 2, allowed: 1 }],
          },
        ],
        'Pro',
      ),
    ).toEqual({
      title: '2 organizations will be over a limit after this',
      description:
        'Lumen Schools (seats) and Gale Insurance (documents) use more than Pro grants. Applying still changes them: that’s your call to make here.',
    });
    expect(
      overLimitWarning(
        [
          {
            name: 'Acme',
            items: [{ dimension: 'STORAGE', inUse: 2, allowed: 1 }],
          },
        ],
        'Pro',
      ).description,
    ).toBe(
      'Acme (storage) uses more than Pro grants. Applying still changes it: that’s your call to make here.',
    );
  });

  it('counts with the noun’s plural', () => {
    expect(count(1, 'session')).toBe('1 session');
    expect(count(1200, 'row')).toBe('1,200 rows');
    expect(count(1, 'person', 'people')).toBe('1 person');
    expect(count(48, 'person', 'people')).toBe('48 people');
  });
});

describe('assigning and releasing a plan', () => {
  it('words the two actions in the trail and on the organization’s page', () => {
    expect(platformActionWords('PLATFORM_PLAN_ASSIGNED')).toBe(
      'Assigned a plan',
    );
    expect(platformActionWords('PLATFORM_PLAN_RELEASED')).toBe(
      'Released to self-service',
    );
    expect(
      organizationAct('PLATFORM_PLAN_ASSIGNED', {
        planName: 'Quarry agreement',
      }),
    ).toBe('Assigned it Quarry agreement');
    expect(organizationAct('PLATFORM_PLAN_RELEASED', {})).toBe(
      'Released it to self-service',
    );
    expect(
      aboutOf({
        action: 'PLATFORM_PLAN_ASSIGNED',
        resourceType: 'ORGANIZATION',
        resourceId: 'org-1',
        resourceName: 'Quarry Labs',
        metadata: { planName: 'Quarry agreement' },
      }).details,
    ).toBe('Plan: Quarry agreement');
  });

  it('says when an edit pinned or unpinned the limits', () => {
    expect(
      changedFields({
        before: { entitlementsPinned: false },
        after: { entitlementsPinned: true },
      }),
    ).toBe('limits pinned');
    expect(
      changedFields({
        before: { maxAgentSeats: 25, entitlementsPinned: true },
        after: { maxAgentSeats: 30, entitlementsPinned: false },
      }),
    ).toBe('seats 25 → 30, limits unpinned');
  });
});

describe('a plan edit’s audit lines', () => {
  it('reads each change in the form’s words, prices last', () => {
    expect(
      planEditLines({
        changes: [
          { field: 'maxAgentSeats', from: 20, to: 25 },
          {
            field: 'maxStorageBytes',
            from: 40 * 1024 ** 3,
            to: 50 * 1024 ** 3,
          },
          { field: 'monthlyAiTokenBudget', from: 8_000_000, to: 10_000_000 },
          { field: 'aiModelTier', from: 'FAST', to: 'QUALITY' },
          {
            field: 'prices',
            added: [{ stripePriceId: 'price_new', interval: 'year' }],
            removed: [{ stripePriceId: 'price_old', interval: 'month' }],
          },
        ],
      }),
    ).toEqual([
      'Seats 20 → 25',
      'Document storage 40 GB → 50 GB',
      'AI allowance $8.00 → $10.00',
      'AI model Fast → Quality',
      'Prices: added price_new (yearly); removed price_old',
    ]);
  });

  it('an entry written before changes were kept has no lines', () => {
    expect(planEditLines({ name: 'Pro', subscriberCount: 3 })).toEqual([]);
  });
});

type Action = Parameters<typeof aboutOf>[0]['action'];

describe('the platform’s audit words, at their edges', () => {
  it('says a status change only with both ends known', () => {
    const act = 'PLATFORM_ORGANIZATION_STATUS_CHANGED';
    expect(organizationAct(act, { from: 'ACTIVE' })).toBe('Changed its status');
    expect(organizationAct(act, { to: 'FROZEN' })).toBe('Changed its status');
    expect(organizationAct(act, { from: 'NOPE', to: 'FROZEN' })).toBe(
      'Changed its status',
    );
    expect(organizationAct(act, null)).toBe('Changed its status');
  });

  it('names the assigned plan only on an assignment that carries it', () => {
    expect(
      organizationAct('PLATFORM_PLAN_ASSIGNED', { planName: 'Enterprise' }),
    ).toBe('Assigned it Enterprise');
    expect(organizationAct('PLATFORM_PLAN_ASSIGNED', { planName: 7 })).toBe(
      'Assigned it',
    );
    expect(organizationAct('PLATFORM_PLAN_ASSIGNED', null)).toBe('Assigned it');
    expect(
      organizationAct('PLATFORM_PLAN_RELEASED', { planName: 'Enterprise' }),
    ).toBe('Released it to self-service');
  });

  it('lists an edit’s name and address, a cleared value as none, and only fields the edit carries', () => {
    expect(
      changedFields({
        before: { name: 'Cedar', slug: 'cedar', domain: 'cedar.test' },
        after: { name: 'Cedar Clinic', slug: 'cedar-clinic', domain: null },
      }),
    ).toBe(
      'name Cedar → Cedar Clinic, address cedar → cedar-clinic, domain cedar.test → none',
    );
    expect(
      changedFields({
        before: { maxAgentSeats: 25 },
        after: { name: 'Cedar' },
      }),
    ).toBe('name none → Cedar');
    expect(changedFields(null)).toBeNull();
  });

  it('says the limits were pinned or unpinned only when that changed', () => {
    expect(
      changedFields({
        before: { entitlementsPinned: true },
        after: { entitlementsPinned: false },
      }),
    ).toBe('limits unpinned');
    expect(
      changedFields({
        before: { entitlementsPinned: true },
        after: { entitlementsPinned: true },
      }),
    ).toBeNull();
    expect(changedFields({ before: {}, after: { maxAgentSeats: 3 } })).toBe(
      'seats none → 3',
    );
  });

  it('says a job’s range only with both of its days', () => {
    expect(jobDetails({ from: '2026-10-01' })).toBe('');
    expect(jobDetails({ to: '2026-10-02' })).toBe('');
  });

  it('says an organization entry’s details by action, and nothing it can’t say', () => {
    const organization = (action: Action, metadata: Record<string, unknown>) =>
      aboutOf({
        action,
        resourceType: 'ORGANIZATION',
        resourceId: 'org-1',
        resourceName: 'Lumen',
        metadata,
      }).details;

    expect(
      organization('PLATFORM_ORGANIZATION_CREATED', { revokedSessionCount: 2 }),
    ).toBe('2 sessions signed out');
    expect(
      organization('PLATFORM_ORGANIZATION_OFFBOARDED', {
        adminEmail: 'dana@cedar.test',
      }),
    ).toBeNull();
    expect(
      organization('PLATFORM_ORGANIZATION_STATUS_CHANGED', {
        from: 'ACTIVE',
        to: 'FROZEN',
      }),
    ).toBe('Active → Frozen');
    expect(
      organization('PLATFORM_ORGANIZATION_UPDATED', {
        before: { maxAgentSeats: 25 },
        after: { maxAgentSeats: 30 },
        revokedSessionCount: 1,
      }),
    ).toBe('seats 25 → 30');
    expect(
      organization('PLATFORM_PLAN_ASSIGNED', { planName: 'Enterprise' }),
    ).toBe('Plan: Enterprise');
    expect(
      organization('PLATFORM_PLAN_RELEASED', { planName: 'Enterprise' }),
    ).toBe('Plan: Enterprise');
    expect(organization('PLATFORM_PLAN_RELEASED', {})).toBeNull();
    expect(
      organization('PLATFORM_ORGANIZATION_RESTORED', {
        planName: 'Enterprise',
      }),
    ).toBeNull();
  });

  it('says how many organizations an apply changed only on an apply', () => {
    const plan = (action: Action, metadata: Record<string, unknown>) =>
      aboutOf({
        action,
        resourceType: 'SUBSCRIPTION_PLAN',
        resourceId: 'plan-1',
        metadata,
      }).details;

    expect(plan('PLATFORM_PLAN_APPLIED', {})).toBeNull();
    expect(plan('PLATFORM_PLAN_UPDATED', { changedCount: 3 })).toBeNull();
  });
});

describe('a plan edit’s audit lines, field by field', () => {
  it('reads each field in the form’s words', () => {
    expect(
      planEditLines({
        changes: [
          { field: 'name', from: 'Pro', to: 'Pro plus' },
          { field: 'stripeProductId', from: null, to: 'prod_1' },
          { field: 'stripeProductId', from: 'prod_1', to: '' },
          {
            field: 'maxDocumentBytes',
            from: 25 * 1024 ** 2,
            to: 50 * 1024 ** 2,
          },
          {
            field: 'maxAttachmentBytes',
            from: 10 * 1024 ** 2,
            to: 20 * 1024 ** 2,
          },
          { field: 'maxDocumentUploads', from: 1000, to: 2500 },
          { field: 'maxAnalyticsRangeDays', from: 90, to: 365 },
          { field: 'isActive', from: true, to: false },
          { field: 'name', from: 7, to: 'Pro' },
        ],
      }),
    ).toEqual([
      'Name Pro → Pro plus',
      'Stripe product none → prod_1',
      'Stripe product prod_1 → none',
      'Largest document 25 MB → 50 MB',
      'Largest attachment 10 MB → 20 MB',
      'Documents 1,000 → 2,500',
      'Analytics ranges up to 90 days → 365 days',
      'Offered yes → no',
      'Name  → Pro',
    ]);
  });

  it('says prices added and removed, each only when there are some', () => {
    const prices = (added: unknown, removed: unknown) =>
      planEditLines({ changes: [{ field: 'prices', added, removed }] });

    expect(
      prices(
        [
          { stripePriceId: 'price_y', interval: 'year' },
          { stripePriceId: 'price_m', interval: 'month' },
        ],
        [],
      ),
    ).toEqual(['Prices: added price_y (yearly), price_m (monthly)']);
    expect(prices([], [{ stripePriceId: 'price_old' }])).toEqual([
      'Prices: removed price_old',
    ]);
    expect(prices([], [])).toEqual([]);
    expect(prices(undefined, undefined)).toEqual([]);
  });

  it('skips a field it has no words for, and has no lines without changes', () => {
    expect(
      planEditLines({ changes: [{ field: 'somethingNew', from: 1, to: 2 }] }),
    ).toEqual([]);
    expect(planEditLines(null)).toEqual([]);
    expect(planEditLines({ changes: 'not a list' })).toEqual([]);
  });
});

describe('what a status does', () => {
  it('says what setting up and frozen mean for its people', () => {
    expect(consequence('PENDING_ONBOARDING')).toBe(
      'Everything works; its admin is finishing setup. It isn’t billed yet.',
    );
    expect(consequence('FROZEN')).toBe(
      'Its people are signed out and can’t sign in. Nothing works until it’s made Active again.',
    );
  });
});
