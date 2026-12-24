import { Logger } from '@nestjs/common';
import { TICKET_PATTERNS } from '@synapsedesk/contracts';
import { EventRelay } from './event-relay';

describe('EventRelay', () => {
  class Consumer extends EventRelay {
    run(emit: () => void): void {
      this.relay(TICKET_PATTERNS.created, emit);
    }
  }
  const countEvent = jest.fn();
  const consumer = new Consumer({ countEvent } as never);

  afterEach(() => jest.clearAllMocks());

  it('**counts an event it relayed**', () => {
    const emit = jest.fn();

    consumer.run(emit);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(countEvent).toHaveBeenCalledWith(TICKET_PATTERNS.created);
  });

  it('**logs a failed emit as the consumer’s, and neither throws nor counts it**', () => {
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    consumer.run(() => {
      throw new Error('no adapter');
    });

    expect(logged).toHaveBeenCalledWith(
      `Failed to relay ${TICKET_PATTERNS.created}: no adapter!`,
    );
    expect(countEvent).not.toHaveBeenCalled();
    logged.mockRestore();
  });
});
