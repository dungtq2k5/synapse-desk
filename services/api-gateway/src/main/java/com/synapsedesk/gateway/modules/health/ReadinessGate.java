package com.synapsedesk.gateway.modules.health;

import com.synapsedesk.gateway.modules.health.dto.rest.ReadinessDependenciesResponseDto;

/**
 * One reason this instance may not be ready, and how it appears under
 * `dependencies`.
 *
 * <p>An interface so that readiness stays a LIST of conditions rather than a
 * growing method.
 *
 * <p><b>A peer is never a gate.</b> Every instance sees the same peer down, so
 * gating on one would remove all of them and turn one service's outage into a
 * total one — ADR 0010. Peers are REPORTED and do not decide.
 *
 * <p>{@link #report} takes the GENERATED dependencies object rather than a
 * map, because the field set is part of the published API document: a gate
 * that wanted a new key would have to add it there first.
 */
public interface ReadinessGate {
  /**
   * Checks the condition once, writes its state onto the response's
   * `dependencies`, and answers whether it is satisfied. One call, so a probe
   * asks a dependency once.
   */
  boolean check(ReadinessDependenciesResponseDto dependencies);
}
