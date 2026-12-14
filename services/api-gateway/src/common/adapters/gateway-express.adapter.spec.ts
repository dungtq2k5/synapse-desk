import { ExpressAdapter } from '@nestjs/platform-express';
import { GatewayExpressAdapter } from './gateway-express.adapter';

describe('GatewayExpressAdapter', () => {
  const handler = () => undefined;
  const mounted = (prefix?: string) => {
    const adapter = new GatewayExpressAdapter();
    const nest = jest
      .spyOn(ExpressAdapter.prototype, 'setNotFoundHandler')
      .mockImplementation(() => undefined);
    const use = jest.spyOn(adapter, 'use');
    adapter.setNotFoundHandler(handler, prefix);
    const calls = { nest: nest.mock.calls, use: use.mock.calls };
    nest.mockRestore();
    return calls;
  };

  it('mounts the not-found handler once more at the root behind a prefix', () => {
    expect(mounted('/api')).toEqual({
      nest: [[handler, '/api']],
      use: [[handler]],
    });
  });

  it('leaves it to Nest alone without a prefix', () => {
    expect(mounted()).toEqual({ nest: [[handler, undefined]], use: [] });
  });
});
