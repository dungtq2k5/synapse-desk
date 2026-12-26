import { ConfigService } from '@nestjs/config';
import { Transport } from '@nestjs/microservices';
import { ShutdownCoordinator } from '../shutdown/shutdown.coordinator';
import { connectNatsServer } from './nats-server';

describe('connectNatsServer', () => {
  const setup = (queue?: string) => {
    const coordinator = new ShutdownCoordinator(0);
    const close = jest.fn();
    const connectMicroservice = jest.fn(() => ({
      getTransportServer: () => ({ close }),
    }));
    connectNatsServer(
      {
        get: (token: unknown) =>
          token === ConfigService
            ? new ConfigService({ NATS_URL: 'nats://broker:4222' })
            : coordinator,
        connectMicroservice,
      } as never,
      queue,
    );
    return { coordinator, close, connectMicroservice };
  };

  it('**replicas share the subject through the queue group**, and running handlers finish', () => {
    expect(setup('workers').connectMicroservice).toHaveBeenCalledWith({
      transport: Transport.NATS,
      options: expect.objectContaining({
        servers: ['nats://broker:4222'],
        queue: 'workers',
        gracefulShutdown: true,
      }) as object,
    });
  });

  it('without one, no group is named: every replica handles every message', () => {
    const [[server]] = setup().connectMicroservice.mock.calls as unknown as [
      [{ options: object }],
    ];

    expect(server.options).not.toHaveProperty('queue');
  });

  it('**is closed by the shutdown order**, not before', async () => {
    const { coordinator, close } = setup();
    expect(close).not.toHaveBeenCalled();

    await coordinator.run();

    expect(close).toHaveBeenCalledTimes(1);
  });
});
