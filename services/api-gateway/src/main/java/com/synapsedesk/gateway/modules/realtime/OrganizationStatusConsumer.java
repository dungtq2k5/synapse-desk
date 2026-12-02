package com.synapsedesk.gateway.modules.realtime;

import com.synapsedesk.gateway.common.config.StoreProperties;
import com.synapsedesk.gateway.common.contracts.Subjects;
import com.synapsedesk.gateway.common.lifecycle.OrganizationStatusService;
import com.synapsedesk.gateway.common.nats.NatsEnvelope;
import com.synapsedesk.gateway.common.runtime.RuntimeParticipant;
import io.nats.client.Connection;
import io.nats.client.Message;
import io.nats.client.Nats;
import java.io.IOException;
import java.time.Duration;
import java.util.concurrent.TimeoutException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * `organization.status_changed`, which auth-service publishes after every
 * status or deletion write. Core NATS with no queue group, so every replica
 * hears it: each drops its cached status and closes its own sockets in the
 * organization when the new status refuses reads.
 *
 * <p>The event's status is used as it stands, not re-read: it is what was just
 * written.
 */
@Component
@Order(10)
public class OrganizationStatusConsumer implements RuntimeParticipant {

  private static final Logger LOG = LoggerFactory.getLogger(
    OrganizationStatusConsumer.class
  );

  private final StoreProperties store;
  private final OrganizationStatusService statuses;
  private final RealtimeGateway gateway;
  private final ObjectMapper json;

  private volatile Connection connection;

  public OrganizationStatusConsumer(
    StoreProperties store,
    OrganizationStatusService statuses,
    RealtimeGateway gateway,
    ObjectMapper json
  ) {
    this.store = store;
    this.statuses = statuses;
    this.gateway = gateway;
    this.json = json;
  }

  @Override
  public synchronized void activate() {
    try {
      Connection opened = Nats.connect(store.natsUrl());
      opened
        .createDispatcher(this::onMessage)
        .subscribe(Subjects.ORGANIZATION_STATUS_CHANGED);
      // "Subscribed" before activate() returns: see NotificationEventsConsumer.
      opened.flush(Duration.ofSeconds(5));
      connection = opened;
    } catch (InterruptedException failure) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(
        "Could not start the organization status consumer",
        failure
      );
    } catch (IOException | TimeoutException failure) {
      throw new IllegalStateException(
        "Could not start the organization status consumer",
        failure
      );
    }
  }

  @Override
  public synchronized void deactivate() {
    Connection open = connection;
    connection = null;
    if (open == null) return;

    try {
      open.close();
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
    }
  }

  void onMessage(Message message) {
    JsonNode event = NatsEnvelope.unwrap(json, message.getData());
    String organizationId =
      event == null ? null : NatsEnvelope.organizationIdOf(event);
    if (organizationId == null) {
      LOG.warn("organization.status_changed carried no organization");
      return;
    }

    try {
      statuses.invalidate(organizationId);
      gateway.closeOrganization(
        organizationId,
        new OrganizationStatusService.State(
          NatsEnvelope.stringField(event, "status"),
          event.path("deleted").asBoolean(false)
        )
      );
    } catch (RuntimeException failure) {
      LOG.error(
        "organization.status_changed for {} failed: {}",
        organizationId,
        failure.getMessage()
      );
    }
  }
}
