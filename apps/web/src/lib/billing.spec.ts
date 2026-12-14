import type { TenantPlanResponseDto } from '@synapsedesk/api-client';
import {
  aiMoney,
  comparison,
  directions,
  fixFor,
  grantLabel,
  grantLines,
  money,
  overLimitSentence,
  planAction,
  priceAt,
  priceText,
  tooSmall,
  type Grants,
} from './billing';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const plan = (
  name: string,
  seats: number,
  over: Partial<TenantPlanResponseDto> = {},
): TenantPlanResponseDto => ({
  id: name.toLowerCase(),
  name,
  maxAgentSeats: seats,
  maxStorageBytes: seats * 2 * GIB,
  monthlyAiTokenBudget: seats * 400_000,
  aiModelTier: seats > 5 ? 'QUALITY' : 'FAST',
  maxDocumentBytes: 25 * MIB,
  maxAttachmentBytes: 5 * MIB,
  maxDocumentUploads: 10_000,
  maxAnalyticsRangeDays: 180,
  prices: [
    {
      stripePriceId: `price_${name}_m`,
      interval: 'month',
      unitAmount: seats * 400,
      currency: 'usd',
    },
    {
      stripePriceId: `price_${name}_y`,
      interval: 'year',
      unitAmount: seats * 4_000,
      currency: 'usd',
    },
  ],
  ...over,
});

const FREE: Grants = {
  name: 'Free',
  maxAgentSeats: 10,
  maxStorageBytes: 5 * GIB,
  monthlyAiTokenBudget: 1_000_000,
  aiModelTier: 'FAST',
};

describe('money', () => {
  it('reads the smallest unit by the currency’s own digits', () => {
    expect(money(9_900, 'usd', 'en-US')).toBe('$99.00');
    expect(money(9_900, 'jpy', 'en-US')).toBe('¥9,900');
    expect(aiMoney(10_000_000, 'en-US')).toBe('$10.00');
  });

  it('says a price with its interval, or nothing without an amount', () => {
    expect(
      priceText(
        { unitAmount: 99_000, currency: 'usd', interval: 'year' },
        'en-US',
      ),
    ).toBe('$990.00 per year');
    expect(
      priceText({ unitAmount: null, currency: null, interval: 'month' }),
    ).toBeNull();
  });
});

describe('grants', () => {
  it('lists seven for a sold plan and four for Free, in the deck’s order', () => {
    expect(grantLines(plan('Pro', 25), 'en-US')).toEqual([
      '25 seats',
      '50 GB of document storage',
      '$10.00 of AI use a month',
      'Quality AI model',
      'Documents up to 25 MB, attachments up to 5 MB',
      '10,000 documents',
      'Analytics ranges up to 180 days',
    ]);
    expect(grantLines(FREE, 'en-US')).toHaveLength(4);
  });

  it('compares each grant with the plan held, and says it in words', () => {
    const pro = plan('Pro', 25);
    const starter = plan('Starter', 5, { maxAnalyticsRangeDays: 30 });
    expect(directions(starter, pro)).toEqual([
      'less',
      'less',
      'less',
      'less',
      'same',
      'same',
      'less',
    ]);
    expect(directions(pro, FREE).slice(0, 4)).toEqual([
      'more',
      'more',
      'more',
      'more',
    ]);
    expect(grantLabel('5 seats', 'less', 'Pro')).toBe(
      '5 seats, fewer than Pro',
    );
    expect(grantLabel('Quality AI model', 'more', 'Free', true)).toBe(
      'Quality AI model, better than Free',
    );
    expect(grantLabel('25 seats', 'same', 'Pro')).toBe(
      '25 seats, the same as Pro',
    );
  });
});

describe('the comparison', () => {
  it('compares only the rows both plans have: Free against Pro is five', () => {
    const rows = comparison(
      { ...FREE, price: 'Free' },
      { ...plan('Pro', 25), price: '$99.00 per month' },
      'en-US',
    );
    expect(
      rows.map((row) => [row.label, row.from, row.to, row.direction]),
    ).toEqual([
      ['Price', 'Free', '$99.00 per month', null],
      ['Seats', '10', '25', 'more'],
      ['Storage', '5 GB', '50 GB', 'more'],
      ['AI use a month', '$1.00', '$10.00', 'more'],
      ['AI model', 'Fast', 'Quality', 'more'],
    ]);
  });

  it('has all eight between sold plans, the same value once', () => {
    const rows = comparison(
      { ...plan('Pro', 25), price: 'a' },
      { ...plan('Big', 200), price: 'b' },
      'en-US',
    );
    expect(rows.map((row) => row.label)).toEqual([
      'Price',
      'Seats',
      'Storage',
      'AI use a month',
      'AI model',
      'Largest document',
      'Documents',
      'Analytics range',
    ]);
    expect(rows[4]).toMatchObject({
      from: 'Quality',
      to: 'Quality',
      direction: 'same',
    });
  });
});

describe('the plan button', () => {
  const pro = plan('Pro', 25);
  const held = { stripeSubscriptionId: 'sub', priceId: 'price_Pro_m' };

  it('is Choose on Free, Current plan or Switch on the plan held, Upgrade or Change otherwise', () => {
    expect(
      planAction(
        pro,
        'month',
        { stripeSubscriptionId: null, priceId: null },
        FREE,
      ),
    ).toEqual({ kind: 'choose' });
    expect(planAction(pro, 'month', held, pro)).toEqual({ kind: 'current' });
    expect(planAction(pro, 'year', held, pro)).toEqual({
      kind: 'switch',
      to: 'year',
    });
    expect(planAction(plan('Big', 200), 'month', held, pro)).toEqual({
      kind: 'upgrade',
    });
    expect(planAction(plan('Starter', 5), 'month', held, pro)).toEqual({
      kind: 'change',
    });
  });
});

describe('too small', () => {
  it('names each limit the organization is over, from what the page knows', () => {
    const starter = plan('Starter', 5, { maxDocumentUploads: 1_000 });
    expect(
      tooSmall(starter, { people: 18, storageBytes: 1, documents: 1_240 }),
    ).toEqual([
      { dimension: 'SEATS', inUse: 18, allowed: 5 },
      { dimension: 'DOCUMENTS', inUse: 1_240, allowed: 1_000 },
    ]);
    expect(
      tooSmall(FREE, { people: null, storageBytes: 6 * GIB, documents: 99 }),
    ).toEqual([{ dimension: 'STORAGE', inUse: 6 * GIB, allowed: 5 * GIB }]);
  });

  it('says each in the deck’s words, with the fix on a refusal', () => {
    expect(
      overLimitSentence(
        { dimension: 'SEATS', inUse: 18, allowed: 5 },
        'Starter',
        true,
        'en-US',
      ),
    ).toBe(
      'You have 18 people; Starter allows 5. Remove 13, or choose another plan.',
    );
    expect(
      overLimitSentence(
        { dimension: 'DOCUMENTS', inUse: 1_240, allowed: 1_000 },
        'Starter',
        false,
        'en-US',
      ),
    ).toBe('You have 1,240 documents; Starter allows 1,000.');
    expect(
      overLimitSentence(
        { dimension: 'STORAGE', inUse: 7.5 * GIB, allowed: 5 * GIB },
        'Starter',
        true,
      ),
    ).toBe(
      'You use 7.5 GB of storage; Starter allows 5 GB. Free up 2.5 GB, or choose another plan.',
    );
    expect(fixFor({ dimension: 'SEATS', inUse: 1, allowed: 0 }).href).toBe(
      '/settings/people',
    );
    expect(fixFor({ dimension: 'STORAGE', inUse: 1, allowed: 0 }).label).toBe(
      'Go to Documents',
    );
  });
});

describe('billing words, at their edges', () => {
  const FULL: Grants = {
    ...FREE,
    maxDocumentBytes: 25 * MIB,
    maxAttachmentBytes: 5 * MIB,
    maxDocumentUploads: 1_000,
    maxAnalyticsRangeDays: 90,
  };

  it('says a price per year or per month, and nothing without an amount and a currency', () => {
    const price = { unitAmount: 9_900, currency: 'usd', interval: 'year' };
    expect(priceText(price, 'en-US')).toBe('$99.00 per year');
    expect(priceText({ ...price, interval: 'month' }, 'en-US')).toBe(
      '$99.00 per month',
    );
    expect(priceText({ ...price, unitAmount: null }, 'en-US')).toBeNull();
    expect(priceText({ ...price, currency: '' }, 'en-US')).toBeNull();
  });

  it('lists the document limits only when the plan states all four', () => {
    expect(grantLines(FULL, 'en-US')).toHaveLength(7);
    for (const missing of [
      'maxDocumentBytes',
      'maxAttachmentBytes',
      'maxDocumentUploads',
      'maxAnalyticsRangeDays',
    ] as const) {
      expect(grantLines({ ...FULL, [missing]: undefined }, 'en-US')).toEqual(
        grantLines(FREE, 'en-US'),
      );
    }
  });

  it('compares each grant both ways, equal as the same, and one side unstated as the same', () => {
    const bigger: Grants = {
      ...FULL,
      maxAgentSeats: 20,
      maxDocumentUploads: 500,
    };
    expect(directions(bigger, FULL)).toEqual([
      'more',
      'same',
      'same',
      'same',
      'same',
      'less',
      'same',
    ]);
    expect(directions(FULL, FREE)).toEqual([
      'same',
      'same',
      'same',
      'same',
      'same',
      'same',
      'same',
    ]);
    expect(directions(FREE, FULL)).toHaveLength(4);
  });

  it('words a model better or simpler, any other grant more or fewer', () => {
    expect(grantLabel('Quality AI model', 'more', 'Pro', true)).toBe(
      'Quality AI model, better than Pro',
    );
    expect(grantLabel('Fast AI model', 'less', 'Pro', true)).toBe(
      'Fast AI model, simpler than Pro',
    );
    expect(grantLabel('20 seats', 'less', 'Pro')).toBe(
      '20 seats, fewer than Pro',
    );
  });

  it('compares a confirmation’s rows each way, documents and ranges in their units', () => {
    const rows = comparison(
      { ...FULL, price: '$0.00' },
      {
        ...FULL,
        price: '$99.00 per month',
        maxAgentSeats: 5,
        maxDocumentUploads: 2_500,
        maxAnalyticsRangeDays: 90,
      },
      'en-US',
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { label: 'Seats', from: '10', to: '5', direction: 'less' },
        {
          label: 'Documents',
          from: '1,000',
          to: '2,500',
          direction: 'more',
        },
        {
          label: 'Analytics range',
          from: '90 days',
          to: '90 days',
          direction: 'same',
        },
      ]),
    );
    expect(
      comparison(
        { ...FREE, price: '$0.00' },
        { ...FULL, price: '$1.00' },
        'en-US',
      ).map((row) => row.label),
    ).toEqual(['Price', 'Seats', 'Storage', 'AI use a month', 'AI model']);
  });

  it('offers Current only at the interval held, and Switch at the other', () => {
    const pro = plan('Pro', 25);
    const subscription = {
      stripeSubscriptionId: 'sub_1',
      priceId: 'price_Pro_y',
    };
    expect(planAction(pro, 'year', subscription, pro)).toEqual({
      kind: 'current',
    });
    expect(planAction(pro, 'month', subscription, pro)).toEqual({
      kind: 'switch',
      to: 'month',
    });
  });

  it('orders plans by seats, then by storage when the seats are equal', () => {
    const subscription = {
      stripeSubscriptionId: 'sub_1',
      priceId: 'price_other',
    };
    const current = plan('Held', 25);
    expect(
      planAction(plan('More', 26), 'month', subscription, current).kind,
    ).toBe('upgrade');
    expect(
      planAction(plan('Fewer', 24), 'month', subscription, current).kind,
    ).toBe('change');
    expect(
      planAction(
        plan('Roomier', 25, { maxStorageBytes: 60 * GIB }),
        'month',
        subscription,
        current,
      ).kind,
    ).toBe('upgrade');
    expect(
      planAction(
        plan('Tighter', 25, { maxStorageBytes: 40 * GIB }),
        'month',
        subscription,
        current,
      ).kind,
    ).toBe('change');
  });

  it('calls a plan too small only past a limit, never at it, and never on what it can’t see', () => {
    const at = { people: 10, storageBytes: 5 * GIB, documents: 1_000 };
    expect(tooSmall(FULL, at)).toEqual([]);
    expect(
      tooSmall(FULL, {
        people: 11,
        storageBytes: 5 * GIB + 1,
        documents: 1_001,
      }).map((item) => item.dimension),
    ).toEqual(['SEATS', 'STORAGE', 'DOCUMENTS']);
    expect(
      tooSmall(FREE, { people: null, storageBytes: null, documents: 5 }),
    ).toEqual([]);
    expect(
      tooSmall(FULL, { people: null, storageBytes: null, documents: null }),
    ).toEqual([]);
  });

  it('finds a plan’s price at an interval, and none it doesn’t sell', () => {
    const pro = plan('Pro', 25);
    expect(priceAt(pro, 'year')?.stripePriceId).toBe('price_Pro_y');
    expect(priceAt(pro, 'month')?.stripePriceId).toBe('price_Pro_m');
    expect(priceAt({ ...pro, prices: [] }, 'month')).toBeUndefined();
  });

  it('says each over-limit without the fix unless asked, and where each is fixed', () => {
    expect(
      overLimitSentence(
        { dimension: 'SEATS', inUse: 18, allowed: 5 },
        'Starter',
        false,
        'en-US',
      ),
    ).toBe('You have 18 people; Starter allows 5.');
    expect(
      overLimitSentence(
        { dimension: 'DOCUMENTS', inUse: 1_200, allowed: 1_000 },
        'Starter',
        true,
        'en-US',
      ),
    ).toBe(
      'You have 1,200 documents; Starter allows 1,000. Delete 200, or choose another plan.',
    );
    expect(
      overLimitSentence(
        { dimension: 'STORAGE', inUse: 6 * GIB, allowed: 5 * GIB },
        'Starter',
        true,
      ),
    ).toBe(
      'You use 6 GB of storage; Starter allows 5 GB. Free up 1 GB, or choose another plan.',
    );
    expect(fixFor({ dimension: 'SEATS', inUse: 2, allowed: 1 })).toEqual({
      label: 'Go to People',
      href: '/settings/people',
    });
    expect(fixFor({ dimension: 'STORAGE', inUse: 2, allowed: 1 })).toEqual({
      label: 'Go to Documents',
      href: '/knowledge/documents',
    });
  });
});
