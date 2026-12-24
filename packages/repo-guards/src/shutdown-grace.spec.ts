import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  SHUTDOWN_DEADLINE_MS,
  STOP_GRACE_MS,
} from '@synapsedesk/nest-common';
import { readListed, readRepoFiles } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';
import { CORE_SCHEMA, load, loadAll, mergeTag } from 'js-yaml';

/**
 * A service's shutdown fits in what its platform gives the process to stop:
 * past that it is killed, with nothing logged.
 */
describe('the shutdown deadline and the stop grace', () => {
  /** Every service that shuts down through the coordinator, from its code. */
  const services = [
    ...new Set(
      readRepoFiles('services/')
        .filter(({ text }) =>
          stripComments(text).includes('exitAfterShutdown('),
        )
        .map(({ path }) => path.split('/')[1]),
    ),
  ].sort();

  it('the floor: the six Node services are found', () => {
    expect(services).toHaveLength(6);
  });

  it.each(services)('**%s is given the grace the code counts on**', (name) => {
    const [manifest, compose] = readListed([
      `k8s/services/${name}.yaml`,
      'deploy/demo/compose.yaml',
    ]);
    const deployment = (
      loadAll(manifest.text) as {
        kind: string;
        spec: {
          template: { spec: { terminationGracePeriodSeconds?: number } };
        };
      }[]
    ).find(({ kind }) => kind === 'Deployment')!;
    const { services: composed } = load(compose.text, {
      schema: CORE_SCHEMA.withTags(mergeTag),
    }) as {
      services: Record<string, { stop_grace_period?: string }>;
    };

    expect({
      kubernetes: deployment.spec.template.spec.terminationGracePeriodSeconds,
      compose: composed[name].stop_grace_period,
    }).toEqual({
      kubernetes: STOP_GRACE_MS / 1000,
      compose: `${STOP_GRACE_MS / 1000}s`,
    });
  });

  it('the deadline leaves time to say what was cut, and to do more than wait', () => {
    expect(SHUTDOWN_DEADLINE_MS).toBeLessThan(STOP_GRACE_MS);
    expect(SHUTDOWN_DEADLINE_MS).toBeGreaterThan(2 * DEFAULT_SHUTDOWN_GRACE_MS);
  });
});
