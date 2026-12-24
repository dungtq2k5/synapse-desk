import { RpcException } from '@nestjs/microservices';
import { readErrorDetails, readHttpStatusHint } from '@synapsedesk/core';

/**
 * A refusal as the gateway reads it: the sentence, with the `details` that
 * rode in front of it (null for none).
 *
 * @example expect(await refusalOf(users.deleteUser(…))).toMatchObject({ details: { code: RefusalCode.LAST_ORG_ADMIN } })
 */
export async function refusalOf(promise: Promise<unknown>) {
  const error: unknown = await promise.then(
    () => new Error('it was not refused'),
    (caught: unknown) => caught,
  );
  if (!(error instanceof RpcException)) throw error;

  const { code, message } = error.getError() as {
    code: number;
    message: string;
  };
  return { code, ...readErrorDetails(readHttpStatusHint(message).message) };
}
