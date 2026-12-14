/** Types for `nats-target.cjs`; the behavior and its reasons are documented there. */
export declare function resolveBroker(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  ports: { dev: number; test: number },
): string;

export declare function brokerPorts(
  env: Record<string, string | undefined>,
  files: readonly string[],
): { dev: number; test: number };
