import { ArgsType, Field, Int } from '@nestjs/graphql';
import { Allow } from 'class-validator';
import { ANALYTICS_TOP_N } from '@synapsedesk/contracts';
import { PublishedIsoDay } from '../../../../common/decorators/published-validators.decorator';

/** The `from`/`to` days every ranged analytics query takes. */
@ArgsType()
export class AnalyticsRangeArgsGqlDto {
  @Field(() => String)
  @PublishedIsoDay()
  readonly from!: string;

  @Field(() => String)
  @PublishedIsoDay()
  readonly to!: string;
}

/**
 * The range plus the list size `analyticsKnowledgeGaps` takes. `limit` is
 * in the same type because `@Args()` validates every argument of the query;
 * `@Allow()` keeps it as it was, held by the service.
 */
@ArgsType()
export class AnalyticsTopNArgsGqlDto extends AnalyticsRangeArgsGqlDto {
  @Field(() => Int, { nullable: true, defaultValue: ANALYTICS_TOP_N.DEFAULT })
  @Allow()
  readonly limit: number = ANALYTICS_TOP_N.DEFAULT;
}
