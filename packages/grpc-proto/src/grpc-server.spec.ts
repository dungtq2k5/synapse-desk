import { Transport } from '@nestjs/microservices';
import { ShutdownCoordinator } from '@synapsedesk/nest-common';
import {
  GRPC_CHANNEL_OPTIONS,
  GRPC_LOADER_OPTIONS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
} from './constants';
import { connectGrpcServer } from './grpc-server';

describe('connectGrpcServer', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  const setup = () => {
    process.env.GRPC_HOST = '0.0.0.0';
    process.env.GRPC_PORT = '50099';
    const coordinator = new ShutdownCoordinator(0);
    const close = jest.fn();
    const connectMicroservice = jest.fn(() => ({
      getTransportServer: () => ({ close }),
    }));
    connectGrpcServer(
      { get: () => coordinator, connectMicroservice } as never,
      'synapsedesk.auth',
      ['auth.proto'],
    );
    return { coordinator, close, connectMicroservice };
  };

  it('**serves its own package and the ops ones**, by the options its clients use', () => {
    expect(setup().connectMicroservice).toHaveBeenCalledWith({
      transport: Transport.GRPC,
      options: {
        package: ['synapsedesk.auth', ...OPS_PACKAGE_NAMES],
        protoPath: ['auth.proto', ...OPS_PROTO_PATHS],
        url: '0.0.0.0:50099',
        ...GRPC_CHANNEL_OPTIONS,
        loader: GRPC_LOADER_OPTIONS,
        gracefulShutdown: true,
        gracePeriod: 10_000,
      },
    });
  });

  it('**is closed by the shutdown order**, not before', async () => {
    const { coordinator, close } = setup();
    expect(close).not.toHaveBeenCalled();

    await coordinator.run();

    expect(close).toHaveBeenCalledTimes(1);
  });
});
