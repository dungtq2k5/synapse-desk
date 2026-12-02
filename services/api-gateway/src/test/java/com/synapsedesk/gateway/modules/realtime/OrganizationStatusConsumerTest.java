package com.synapsedesk.gateway.modules.realtime;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.synapsedesk.gateway.common.contracts.Subjects;
import com.synapsedesk.gateway.common.lifecycle.OrganizationStatusService;
import io.nats.client.Message;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.ObjectMapper;

class OrganizationStatusConsumerTest {

  private final OrganizationStatusService statuses = mock(
    OrganizationStatusService.class
  );
  private final RealtimeGateway gateway = mock(RealtimeGateway.class);
  private final OrganizationStatusConsumer consumer =
    new OrganizationStatusConsumer(null, statuses, gateway, new ObjectMapper());

  private static Message event(String json) {
    Message message = mock(Message.class);
    when(message.getSubject()).thenReturn(Subjects.ORGANIZATION_STATUS_CHANGED);
    when(message.getData()).thenReturn(json.getBytes(StandardCharsets.UTF_8));
    return message;
  }

  @Test
  void dropsTheCachedStatusThenClosesWithTheEventsOwnStatus() {
    // Nest's envelope, as auth-service publishes it.
    consumer.onMessage(
      event(
        "{\"pattern\":\"organization.status_changed\",\"data\":{\"organizationId\":\"o1\",\"status\":\"FROZEN\",\"deleted\":false,\"occurredAt\":\"2026-12-01T00:00:00.000Z\"}}"
      )
    );

    org.mockito.InOrder order = org.mockito.Mockito.inOrder(statuses, gateway);
    order.verify(statuses).invalidate("o1");
    order
      .verify(gateway)
      .closeOrganization(
        "o1",
        new OrganizationStatusService.State("FROZEN", false)
      );
  }

  @Test
  void anEventWithNoOrganizationOrAFailureNeverKillsTheConsumer() {
    consumer.onMessage(event("{\"data\":{\"status\":\"FROZEN\"}}"));
    verify(statuses, never()).invalidate(any());

    doThrow(new IllegalStateException("redis down"))
      .when(statuses)
      .invalidate("o1");
    consumer.onMessage(
      event(
        "{\"data\":{\"organizationId\":\"o1\",\"status\":\"ACTIVE\",\"deleted\":true}}"
      )
    );
  }
}
