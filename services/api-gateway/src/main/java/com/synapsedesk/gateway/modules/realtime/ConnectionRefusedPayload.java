package com.synapsedesk.gateway.modules.realtime;

import com.fasterxml.jackson.annotation.JsonInclude;
import org.jspecify.annotations.Nullable;

/**
 * `connection:refused`'s data: why, as a code the client branches on, and for
 * `ORGANIZATION_UNAVAILABLE` the workspace's status (absent when it was
 * closed, or for any other code).
 */
public record ConnectionRefusedPayload(
  String code,
  @JsonInclude(JsonInclude.Include.NON_NULL) @Nullable String organizationStatus
) {}
