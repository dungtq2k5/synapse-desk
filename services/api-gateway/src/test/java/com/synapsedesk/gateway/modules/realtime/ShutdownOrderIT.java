package com.synapsedesk.gateway.modules.realtime;

import static org.assertj.core.api.Assertions.assertThat;

import com.synapsedesk.gateway.GatewayApplication;
import com.synapsedesk.gateway.HttpProbe;
import com.synapsedesk.gateway.common.config.SharedEnvironment;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.server.context.WebServerApplicationContext;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * The gateway's shutdown order, observed from outside through the real
 * {@code close()}: readiness red first, then the grace with both listeners
 * still accepting, then the socket server, then HTTP. The order every service
 * states.
 */
class ShutdownOrderIT {

  private static final long GRACE_MS = 1_500;

  @Test
  void readinessGoesRedThenTheGraceThenTheSocketServerThenHttpCloses()
    throws Exception {
    int socketPort = freePort();
    ConfigurableApplicationContext gateway = boot(socketPort);
    int httpPort = ((WebServerApplicationContext) gateway)
      .getWebServer()
      .getPort();
    assertThat(HttpProbe.get(httpPort, "/health/ready").status()).isEqualTo(
      200
    );
    assertThat(accepts(socketPort)).isTrue();

    long closing = System.currentTimeMillis();
    Thread closer = new Thread(gateway::close, "closer");
    closer.start();

    Map<String, Long> at = new LinkedHashMap<>();
    while (closer.isAlive() || at.size() < 3) {
      long now = System.currentTimeMillis() - closing;
      if (!at.containsKey("readiness") && notReady(httpPort)) {
        at.put("readiness", now);
      }
      if (!at.containsKey("sockets") && !accepts(socketPort)) {
        at.put("sockets", now);
      }
      if (!at.containsKey("http") && !accepts(httpPort)) {
        at.put("http", now);
      }
      if (now > 30_000) break;
      Thread.sleep(20);
    }

    assertThat(at.keySet()).containsExactly("readiness", "sockets", "http");
    assertThat(at.get("readiness")).isLessThan(GRACE_MS);
    assertThat(at.get("sockets")).isGreaterThanOrEqualTo(GRACE_MS);
  }

  private static boolean notReady(int port) {
    try {
      return HttpProbe.get(port, "/health/ready").status() == 503;
    } catch (RuntimeException closed) {
      return false;
    }
  }

  private static boolean accepts(int port) {
    try (Socket socket = new Socket()) {
      socket.connect(new InetSocketAddress("127.0.0.1", port), 200);
      return true;
    } catch (IOException refused) {
      return false;
    }
  }

  private static int freePort() throws IOException {
    try (ServerSocket socket = new ServerSocket(0)) {
      return socket.getLocalPort();
    }
  }

  private static ConfigurableApplicationContext boot(int socketPort) {
    Map<String, Object> properties = new HashMap<>(SharedEnvironment.values());
    properties.put("server.port", "0");
    properties.put("management.server.port", "0");
    properties.put("WS_PORT", String.valueOf(socketPort));
    properties.put("SHUTDOWN_GRACE_MS", String.valueOf(GRACE_MS));

    return new SpringApplicationBuilder(GatewayApplication.class)
      .properties(properties)
      .run();
  }
}
