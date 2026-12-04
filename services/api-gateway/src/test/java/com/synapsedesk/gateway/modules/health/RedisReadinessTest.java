package com.synapsedesk.gateway.modules.health;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.synapsedesk.gateway.modules.health.dto.rest.ReadinessDependenciesResponseDto;
import com.synapsedesk.gateway.modules.health.dto.rest.ReadinessDependenciesResponseDto.RedisEnum;
import org.junit.jupiter.api.Test;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.RedisCallback;
import org.springframework.data.redis.core.StringRedisTemplate;

/** Readiness gates on Redis (known gap 80): only a PONG is ready. */
class RedisReadinessTest {

  private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
  private final RedisReadiness readiness = new RedisReadiness(redis);

  @SuppressWarnings("unchecked")
  private void pingAnswers(Object answer) {
    var stub = when(redis.execute(any(RedisCallback.class), eq(true)));
    if (answer instanceof RuntimeException failure) stub.thenThrow(failure);
    else stub.thenReturn(answer);
  }

  private RedisEnum checked(boolean expectedReady) {
    ReadinessDependenciesResponseDto dependencies =
      new ReadinessDependenciesResponseDto();
    assertThat(readiness.check(dependencies)).isEqualTo(expectedReady);
    return dependencies.getRedis();
  }

  @Test
  void aPongIsReadyAndUp() {
    pingAnswers("PONG");
    assertThat(checked(true)).isEqualTo(RedisEnum.UP);
  }

  @Test
  void aRefusedPingIsNotReadyAndDown() {
    pingAnswers(new RedisConnectionFailureException("refused"));
    assertThat(checked(false)).isEqualTo(RedisEnum.DOWN);
  }

  @Test
  void aPingThatTimesOutIsNotReadyAndUnknown() {
    pingAnswers(new QueryTimeoutException("hung"));
    assertThat(checked(false)).isEqualTo(RedisEnum.UNKNOWN);
  }
}
