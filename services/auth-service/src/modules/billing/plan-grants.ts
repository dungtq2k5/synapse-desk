import {
  AI_MODEL_TIERS,
  type AiModelTier,
  asMember,
  PLAN_GRANT_FIELDS,
  type PlanGrantField,
} from '@synapsedesk/contracts';

/** What a plan grants, as the columns of a plan and of an organization hold it. */
export type PlanGrants = {
  maxAgentSeats: number;
  maxStorageBytes: bigint;
  monthlyAiTokenBudget: bigint;
  aiModelTier: AiModelTier;
  maxDocumentBytes: bigint;
  maxAttachmentBytes: bigint;
  maxDocumentUploads: number;
  maxAnalyticsRangeDays: number;
};

/** The Prisma `select` for every column a plan grants. */
export const PLAN_GRANT_SELECT = Object.fromEntries(
  PLAN_GRANT_FIELDS.map((field) => [field, true]),
) as Record<PlanGrantField, true>;

/**
 * A row's grants alone, its tier read as a tier.
 *
 * @throws Error for a tier this build doesn't know.
 */
export function grantsOf(
  row: Omit<PlanGrants, 'aiModelTier'> & { aiModelTier: string },
): PlanGrants {
  const tier = asMember(AI_MODEL_TIERS, row.aiModelTier, 'AI model tier');
  const grants = Object.fromEntries(
    PLAN_GRANT_FIELDS.map((field) => [field, row[field]]),
  ) as PlanGrants;

  return { ...grants, aiModelTier: tier };
}
