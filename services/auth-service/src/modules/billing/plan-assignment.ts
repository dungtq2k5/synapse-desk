import {
  AI_MODEL_TIERS,
  asMember,
  FREE_PLAN_SEED,
} from '@synapsedesk/contracts';

/**
 * A negotiated plan the platform assigns: one with no Stripe product, and not
 * Free. An organization on one is "assigned": its grants are that plan's row,
 * checkout and plan changes refuse it, and only the platform releases it.
 *
 * Free is told apart by name, the identity the seeder keys it on.
 *
 * @example isAssignedPlan({ name: 'Quarry agreement', stripeProductId: null }) // true
 */
export function isAssignedPlan(
  plan: { name: string; stripeProductId: string | null } | null | undefined,
): boolean {
  return (
    !!plan && plan.stripeProductId === null && plan.name !== FREE_PLAN_SEED.name
  );
}

/**
 * The plan's name as a tenant reads it on Billing and Usage. A label only:
 * nothing decides on it.
 *
 * A plan is real when Stripe bills it or the platform assigned it; any other
 * organization is on Free, whatever row it still points at.
 *
 * @example planLabel({ stripeSubscriptionId: null, aiModelTier: 'FAST', plan: { name: 'Quarry agreement', stripeProductId: null } }) // 'Quarry agreement'
 */
export function planLabel(organization: {
  aiModelTier: string;
  stripeSubscriptionId: string | null;
  plan?: { name: string; stripeProductId: string | null } | null;
}): string {
  const { plan, stripeSubscriptionId, aiModelTier } = organization;
  if (!stripeSubscriptionId && !isAssignedPlan(plan))
    return FREE_PLAN_SEED.name;

  return plan?.name ?? asMember(AI_MODEL_TIERS, aiModelTier, 'AI model tier');
}
