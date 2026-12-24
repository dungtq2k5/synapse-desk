import { envSchemas } from './env-schemas';

/**
 * A variable two services declare has one rule: a value one service refuses
 * at boot isn't one another starts with. The common variables come from
 * nest-common's fragments (`base-env.config.ts`); a retyped copy may differ
 * from them, and fails here as soon as it does.
 */
describe('the environment rules services share', () => {
  /** Variables whose rule differs on purpose: each with why. */
  const DIFFERS: Readonly<Record<string, string>> = {
    INGESTION_SERVICE_URL: 'ticket-service may run its tests without it',
    RAG_SERVICE_URL: 'ticket and ingestion may run their tests without it',
  };

  it('**a variable has the same rule in every service that declares it**', async () => {
    const holders = new Map<string, Map<string, string[]>>();
    for (const [service, { rules }] of await envSchemas()) {
      for (const [key, rule] of Object.entries(rules)) {
        const spellings = holders.get(key) ?? new Map<string, string[]>();
        const spelling = JSON.stringify(rule);
        spellings.set(spelling, [...(spellings.get(spelling) ?? []), service]);
        holders.set(key, spellings);
      }
    }

    // The floor: the variables every service has are compared at all.
    expect([...(holders.get('NODE_ENV')?.values() ?? [])].flat()).toHaveLength(
      6,
    );
    expect(
      [...holders]
        .filter(([key, spellings]) => spellings.size > 1 && !(key in DIFFERS))
        .map(([key, spellings]) => ({
          key,
          services: [...spellings.values()],
        })),
    ).toEqual([]);
  });

  it('**refuses a Redis database that is negative or not a whole number, in every service**', async () => {
    const declaring = [...(await envSchemas())].filter(
      ([, { rules }]) => 'REDIS_DB' in rules,
    );
    const accepted = declaring.flatMap(([service, { validate }]) =>
      ['-1', '1.5']
        .filter(
          (REDIS_DB) =>
            !validate(
              { REDIS_DB },
              { allowUnknown: true, abortEarly: false },
            ).error?.message.includes('"REDIS_DB"'),
        )
        .map((value) => `${service} accepts REDIS_DB=${value}`),
    );

    expect(declaring.map(([service]) => service)).toEqual([
      'auth-service',
      'ingestion-service',
      'storage-service',
      'ticket-service',
    ]);
    expect(accepted).toEqual([]);
  });
});
