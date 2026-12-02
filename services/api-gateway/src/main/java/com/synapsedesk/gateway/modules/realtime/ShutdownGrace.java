package com.synapsedesk.gateway.modules.realtime;

import com.synapsedesk.gateway.common.config.ShutdownProperties;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

/**
 * The first shutdown steps, in the order every service states: readiness,
 * the grace, then the listeners.
 *
 * <ol>
 *   <li><b>Readiness</b> is red already: Boot publishes
 *       {@code REFUSING_TRAFFIC} when the context starts closing, before any
 *       lifecycle stops ({@code DrainState}).
 *   <li><b>The grace</b> ({@code SHUTDOWN_GRACE_MS}): everything still
 *       serves while the Service drops this pod's endpoint. No {@code preStop}.
 *   <li><b>Accepting:</b> the socket server closes here, then Spring's
 *       graceful web-server drain ({@code DEFAULT_PHASE - 1024}) stops HTTP
 *       and lets in-flight requests finish.
 * </ol>
 *
 * The rest follows by phase: the NATS consumers ({@link com.synapsedesk.gateway.common.runtime.RuntimeParticipants}),
 * then the Redis connections (phase 0), last.
 */
@Component
public class ShutdownGrace implements SmartLifecycle {

  private static final Logger LOG = LoggerFactory.getLogger(
    ShutdownGrace.class
  );

  /** Stopped before the web server's graceful drain, which is {@code - 1024}. */
  static final int PHASE = SmartLifecycle.DEFAULT_PHASE - 512;

  private final ShutdownProperties shutdown;
  private final RealtimeGateway realtime;
  private volatile boolean running;

  public ShutdownGrace(ShutdownProperties shutdown, RealtimeGateway realtime) {
    this.shutdown = shutdown;
    this.realtime = realtime;
  }

  @Override
  public void start() {
    running = true;
  }

  @Override
  public void stop() {
    running = false;
    long graceMs = shutdown.graceMs();
    if (graceMs > 0) {
      LOG.info("Shutting down: readiness is red; waiting {} ms", graceMs);
      try {
        Thread.sleep(graceMs);
      } catch (InterruptedException interrupted) {
        Thread.currentThread().interrupt();
      }
    }
    // Idempotent: RuntimeParticipants' own stop finds it stopped.
    realtime.deactivate();
  }

  @Override
  public boolean isRunning() {
    return running;
  }

  @Override
  public int getPhase() {
    return PHASE;
  }
}
