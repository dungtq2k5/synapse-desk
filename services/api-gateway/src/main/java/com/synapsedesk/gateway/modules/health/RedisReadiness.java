package com.synapsedesk.gateway.modules.health;

import com.synapsedesk.gateway.modules.health.dto.rest.ReadinessDependenciesResponseDto;
import com.synapsedesk.gateway.modules.health.dto.rest.ReadinessDependenciesResponseDto.RedisEnum;
import io.lettuce.core.RedisCommandTimeoutException;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

/**
 * Readiness gates on Redis, and reports it under {@code dependencies.redis}.
 *
 * <p><b>Gates</b> because a replica that can't reach Redis can't keep what its
 * routes promise: the rate limits, revoked sessions, the shared tenant status,
 * and every socket connect and room join (netty-socketio publishes each through
 * Redis and throws without it). Taken out of rotation, the replicas that do
 * reach Redis serve instead. Redis is the gateway's own store, not a peer, so
 * ADR 0010 (a peer never gates) doesn't apply. When Redis itself is down every
 * replica goes not-ready, and the outage says so instead of looking healthy.
 *
 * <p>{@code UP} when a ping answers, {@code DOWN} when it fails, {@code
 * UNKNOWN} when it doesn't answer in time; only {@code UP} is ready. The ping
 * runs on the request thread, bounded by the client's command timeout
 * ({@code spring.data.redis.timeout}, 1 s); a
 * disconnected client refuses at once ({@code RedisClientConfig}).
 */
@Component
public class RedisReadiness implements ReadinessGate {

  private final StringRedisTemplate redis;

  public RedisReadiness(StringRedisTemplate redis) {
    this.redis = redis;
  }

  @Override
  public boolean check(ReadinessDependenciesResponseDto dependencies) {
    RedisEnum state = state();
    dependencies.redis(state);

    return state == RedisEnum.UP;
  }

  RedisEnum state() {
    try {
      String pong = redis.execute(connection -> connection.ping(), true);
      return "PONG".equalsIgnoreCase(pong) ? RedisEnum.UP : RedisEnum.DOWN;
    } catch (QueryTimeoutException | RedisCommandTimeoutException slow) {
      return RedisEnum.UNKNOWN;
    } catch (RuntimeException failed) {
      return RedisEnum.DOWN;
    }
  }
}
