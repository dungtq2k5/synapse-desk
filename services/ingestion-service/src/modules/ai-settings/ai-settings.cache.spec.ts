import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  assertPricingTableCovers,
  DEFAULT_AI_MODEL_TIER,
  DEFAULT_AI_PROVIDERS,
} from '@synapsedesk/contracts';
import { AiSettingsService } from './ai-settings.service';

jest.mock('@synapsedesk/contracts', () => ({
  ...jest.requireActual<object>('@synapsedesk/contracts'),
  assertPricingTableCovers: jest.fn(),
}));

/** The cache's lifetime, the tier lookup's caller, and the boot check's wiring. */
describe('AiSettingsService: the cache and the boot check', () => {
  const build = () => {
    const getAiModelTier = jest.fn().mockResolvedValue(DEFAULT_AI_MODEL_TIER);
    const service = new AiSettingsService(
      { getAiModelTier } as never,
      new ConfigService({
        AI_EMBEDDING_PROVIDER: DEFAULT_AI_PROVIDERS.embedding,
      }),
    );
    return { service, getAiModelTier };
  };
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('**boot runs the pricing check over every configured model**', () => {
    build().service.onApplicationBootstrap();

    expect(assertPricingTableCovers).toHaveBeenCalledWith(
      expect.arrayContaining([expect.any(String)]),
    );
  });

  it('**asks auth for the tier as a background job in that tenant**', async () => {
    const { service, getAiModelTier } = build();

    await service.settingsFor('org-1');

    expect(getAiModelTier).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', isSystem: true }),
    );
  });

  it('**settings are served for five minutes, and asked for again at five**', async () => {
    jest.useFakeTimers({ now: new Date('2026-03-01T00:00:00Z') });
    const { service, getAiModelTier } = build();

    await service.settingsFor('org-1');
    jest.advanceTimersByTime(5 * 60 * 1000 - 1);
    await service.settingsFor('org-1');
    expect(getAiModelTier).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    await service.settingsFor('org-1');
    expect(getAiModelTier).toHaveBeenCalledTimes(2);
  });

  it('invalidating a cached tenant says so; an uncached one says nothing', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => {});
    const { service } = build();

    service.invalidate('org-1');
    expect(log).not.toHaveBeenCalled();
    await service.settingsFor('org-1');
    service.invalidate('org-1');
    expect(log).toHaveBeenCalledWith('Invalidated AI settings for org org-1');
  });
});
