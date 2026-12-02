package com.synapsedesk.gateway.modules.realtime;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;

import com.synapsedesk.gateway.common.config.ShutdownProperties;
import org.junit.jupiter.api.Test;
import org.springframework.context.SmartLifecycle;

class ShutdownGraceTest {

  @Test
  void stopsBeforeTheWebServerDrains() {
    // Higher phases stop first: the web server's graceful drain is - 1024.
    assertThat(ShutdownGrace.PHASE).isGreaterThan(
      SmartLifecycle.DEFAULT_PHASE - 1024
    );
  }

  @Test
  void holdsTheGraceThenClosesTheSocketServer() {
    RealtimeGateway realtime = mock(RealtimeGateway.class);
    ShutdownGrace grace = new ShutdownGrace(
      new ShutdownProperties(200L),
      realtime
    );
    grace.start();

    long started = System.nanoTime();
    grace.stop();

    assertThat(
      (System.nanoTime() - started) / 1_000_000
    ).isGreaterThanOrEqualTo(200);
    verify(realtime).deactivate();
    assertThat(grace.isRunning()).isFalse();
  }
}
