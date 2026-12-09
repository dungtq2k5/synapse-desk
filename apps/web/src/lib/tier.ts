/**
 * The AI model tier in words, apart from billing's money and grants so a page
 * that only names a tier doesn't ship them.
 */

import {
  type AiModelTier,
  DEFAULT_AI_MODEL_TIER,
  isAiModelTier,
} from '@synapsedesk/contracts';

/** The AI model tiers in words; each caller adds its own noun. */
export const TIER_WORDS: Record<AiModelTier, string> = {
  FAST: 'Fast',
  QUALITY: 'Quality',
};

/** A stored tier as this build reads it: none, or one it doesn't know, is the default. */
export function tierOf(value: string | null | undefined): AiModelTier {
  return isAiModelTier(value) ? value : DEFAULT_AI_MODEL_TIER;
}

/** A stored tier in words: "Fast" or "Quality". */
export function tierWords(value: string | null | undefined): string {
  return TIER_WORDS[tierOf(value)];
}
