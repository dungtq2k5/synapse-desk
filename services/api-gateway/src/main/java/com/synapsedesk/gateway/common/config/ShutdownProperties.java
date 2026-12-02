package com.synapsedesk.gateway.common.config;

import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.validation.annotation.Validated;

/**
 * @param graceMs how long readiness is red before the servers close at
 *     shutdown ({@code SHUTDOWN_GRACE_MS}), so the Service drops this pod's
 *     endpoint before its listeners stop accepting
 */
@Validated
@ConfigurationProperties(prefix = "shutdown")
public record ShutdownProperties(@NotNull @Min(0) Long graceMs) {}
