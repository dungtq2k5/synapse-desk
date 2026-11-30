import { Logger, type INestApplication } from '@nestjs/common';
import {
  REALTIME_NOT_ATTACHED,
  assertRealtimeAttached,
} from './realtime-attached';

describe('assertRealtimeAttached', () => {
  const app = (server: unknown) =>
    ({ get: () => ({ server }) }) as unknown as INestApplication;

  it('passes when the gateway has its server', () => {
    expect(() => assertRealtimeAttached(app({}))).not.toThrow();
  });

  it('**refuses, by name and with an error line, when the gateway has no server**', () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    let thrown: unknown;
    try {
      assertRealtimeAttached(app(undefined));
    } catch (caught) {
      thrown = caught;
    }
    const lines = error.mock.calls.map(([message]) => String(message));
    error.mockRestore();

    expect((thrown as Error).message).toBe(REALTIME_NOT_ATTACHED);
    expect(lines).toEqual([REALTIME_NOT_ATTACHED]);
  });
});
