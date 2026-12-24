import { Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { GENERATION_CALL_DEADLINE_MS } from '../../common/grpc/base-grpc.client';
import { RedisService } from '../../common/redis/redis.service';

/**
 * How long a claim lasts while its answer is written: twice what the gateway
 * waits on one generation, and renewed while a stream goes on. A pod that dies
 * mid-answer silences that message no longer than this.
 */
export const WRITING_SECONDS = (2 * GENERATION_CALL_DEADLINE_MS) / 1000;

/** How long a stored answer still refuses a second: past any Retry. */
export const STORED_SECONDS = 60 * 60;

/**
 * Which messages have had the assistant asked about them, so a reply sent
 * again with its own id gets one answer rather than two.
 *
 * In Redis because the second send may reach another gateway pod, on another
 * socket or over REST.
 */
@Injectable()
export class AnswerClaimsService {
  private readonly logger = new Logger(AnswerClaimsService.name);
  private readonly redis: Redis;

  constructor(redis: RedisService) {
    this.redis = redis.client;
  }

  /**
   * Claims the answer to a message while it is written: {@link WRITING_SECONDS},
   * unless {@link keep} or {@link release} comes first.
   *
   * @returns false when it is already being written or stored. True when Redis
   * can't be reached: a second answer is a smaller fault than none.
   */
  async take(id: string, seconds = WRITING_SECONDS): Promise<boolean> {
    try {
      const taken = await this.redis.set(
        this.key(id),
        '1',
        'EX',
        seconds,
        'NX',
      );
      return taken !== null;
    } catch (error) {
      this.logger.error(
        `Answer claim for message ${id} failed: ${formatErrorMsg(error)}`,
      );
      return true;
    }
  }

  /** Whether an answer is claimed. False when Redis can't be reached, as for {@link take}. */
  async held(id: string): Promise<boolean> {
    try {
      return (await this.redis.exists(this.key(id))) === 1;
    } catch (error) {
      this.logger.error(
        `Reading the answer claim for message ${id} failed: ${formatErrorMsg(error)}`,
      );
      return false;
    }
  }

  /**
   * Gives an answer still being written its {@link WRITING_SECONDS} again. A
   * claim given back stays given back, and a kept one is never cut short.
   */
  async renew(messageId: string): Promise<void> {
    try {
      await this.redis.expire(this.key(messageId), WRITING_SECONDS, 'GT');
    } catch (error) {
      this.logger.error(
        `Renewing the answer claim for message ${messageId} failed: ${formatErrorMsg(error)}`,
      );
    }
  }

  /** The answer is stored, or is ticket-service's to store: no second one. */
  async keep(messageId: string): Promise<void> {
    try {
      await this.redis.set(this.key(messageId), '1', 'EX', STORED_SECONDS);
    } catch (error) {
      this.logger.error(
        `Keeping the answer claim for message ${messageId} failed: ${formatErrorMsg(error)}`,
      );
    }
  }

  /** Gives a claim back: the answer failed or was cut off, so it may be asked again. */
  async release(messageId: string): Promise<void> {
    try {
      await this.redis.del(this.key(messageId));
    } catch (error) {
      this.logger.error(
        `Releasing the answer claim for message ${messageId} failed: ${formatErrorMsg(error)}`,
      );
    }
  }

  private key(messageId: string): string {
    return `answer-claim:${messageId}`;
  }
}
