import { join } from 'node:path';
import { repoFiles } from '@synapsedesk/testing/repo-files';

const REPO_ROOT = join(__dirname, '../../..');

/** What the guards use of Joi, typed here: this package doesn't depend on it. */
type JoiSchema = {
  validate: (value: unknown, options: object) => { error?: Error };
  describe: () => {
    keys: Record<string, { flags?: { presence?: string } }>;
  };
};

/** A service's environment schema, as the service itself builds it. */
export type EnvSchema = {
  /** Every variable's rule, as Joi describes it. */
  rules: ReturnType<JoiSchema['describe']>['keys'];
  /** The variables required whatever the others say (a `.when(…)` isn't counted). */
  required: Set<string>;
  validate: JoiSchema['validate'];
};

/** The Node services that have an environment schema, by name. */
export const ENV_SCHEMA_FILES: ReadonlyMap<string, string> = new Map(
  repoFiles('services/*/src/**/env.validation.ts').map((file) => [
    file.split('/')[1],
    file,
  ]),
);

/**
 * Each Node service's environment schema, by service.
 *
 * Loaded rather than read as text: a schema takes its common variables from
 * nest-common's fragments, so its own file doesn't name them all.
 */
export async function envSchemas(): Promise<Map<string, EnvSchema>> {
  const schemas = new Map<string, EnvSchema>();

  for (const [service, file] of ENV_SCHEMA_FILES) {
    const { envValidationSchema: schema } = (await import(
      join(REPO_ROOT, file)
    )) as { envValidationSchema: JoiSchema };
    const rules = schema.describe().keys;

    schemas.set(service, {
      rules,
      required: new Set(
        Object.keys(rules).filter(
          (key) => rules[key].flags?.presence === 'required',
        ),
      ),
      validate: (value, options) => schema.validate(value, options),
    });
  }

  return schemas;
}
