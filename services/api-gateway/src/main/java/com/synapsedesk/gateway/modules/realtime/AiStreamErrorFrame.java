package com.synapsedesk.gateway.modules.realtime;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.synapsedesk.gateway.common.error.ErrorEnvelope;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * `ai:stream:error`: the {@link ErrorEnvelope} every refusal carries, plus
 * which stream died, so a client clears that one rather than all of them.
 */
public record AiStreamErrorFrame(
  boolean success,
  int statusCode,
  String path,
  String timestamp,
  String error,
  @JsonInclude(JsonInclude.Include.NON_NULL)
  @Nullable
  Map<String, Object> details,
  AiStreamErrorPayload data
) {
  static AiStreamErrorFrame of(
    ErrorEnvelope envelope,
    AiStreamErrorPayload data
  ) {
    return new AiStreamErrorFrame(
      envelope.success(),
      envelope.statusCode(),
      envelope.path(),
      envelope.timestamp(),
      envelope.error(),
      envelope.details(),
      data
    );
  }
}
