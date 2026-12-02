package com.synapsedesk.gateway.modules.realtime;

import com.corundumstudio.socketio.SocketIOClient;
import com.synapsedesk.gateway.common.error.ErrorEnvelope;
import com.synapsedesk.gateway.common.error.ErrorMessages;
import com.synapsedesk.gateway.common.error.GrpcStatusMapping;
import com.synapsedesk.gateway.common.error.RefusalException;
import io.grpc.StatusRuntimeException;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.server.ResponseStatusException;

/**
 * The error envelope a socket refusal carries, as an ack, an `exception` frame
 * or `ai:stream:error`: the same {@link ErrorEnvelope} and the same mapping
 * HTTP uses, field for field.
 *
 * <ul>
 *   <li>a {@link SocketRefusal} is a 400 in its own words;
 *   <li>a {@link ResponseStatusException} keeps its status, and a
 *       {@link RefusalException} its details (the lifecycle gate's 403);
 *   <li>a peer's gRPC error gets HTTP's status and client-safe text
 *       ({@link GrpcStatusMapping});
 *   <li>anything else is a 500, `Internal server error!`, logged.
 * </ul>
 */
public final class SocketRefusals {

  private static final Logger LOG = LoggerFactory.getLogger(
    SocketRefusals.class
  );

  private SocketRefusals() {}

  /** The namespace the client connected on: the nearest thing a frame has to a path. */
  public static String pathOf(SocketIOClient client) {
    return client.getNamespace() == null
      ? "/"
      : client.getNamespace().getName();
  }

  public static ErrorEnvelope of(RuntimeException failure, String path) {
    if (failure instanceof SocketRefusal refusal) {
      return ErrorEnvelope.of(
        400,
        path,
        ErrorMessages.format(refusal.getMessage())
      );
    }
    if (failure instanceof ResponseStatusException refused) {
      Map<String, Object> details =
        refused instanceof RefusalException withDetails
          ? withDetails.details()
          : null;
      return ErrorEnvelope.of(
        refused.getStatusCode().value(),
        path,
        ErrorMessages.format(String.valueOf(refused.getReason())),
        details
      );
    }
    if (failure instanceof StatusRuntimeException grpc) {
      GrpcStatusMapping.ClientSafe safe = GrpcStatusMapping.resolve(
        grpc.getStatus().getCode(),
        grpc.getStatus().getDescription()
      );
      return ErrorEnvelope.of(
        safe.status().value(),
        path,
        safe.message(),
        safe.details()
      );
    }
    LOG.error("Unexpected failure on a socket path", failure);
    return ErrorEnvelope.of(
      500,
      path,
      ErrorMessages.format("Internal server error")
    );
  }
}
