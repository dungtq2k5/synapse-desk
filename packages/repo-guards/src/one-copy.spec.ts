import { readRepoFiles } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';

/**
 * Code that lives in one shared helper, and the shape a second copy takes.
 *
 * Each row scans the services', the packages' and the web's source for that shape. It catches
 * a copy written the way the old ones were; the same thing written another way
 * gets through.
 */
describe('code with one home', () => {
  type Rule = {
    use: string;
    shape: RegExp;
    home: string;
    /** Other files that hold the shape: each with why. */
    except?: Readonly<Record<string, string>>;
  };

  const RULES: readonly Rule[] = [
    {
      use: '`mimeEssence` from core',
      shape: /\.split\(';'\)\[0\]/,
      home: 'packages/core/src/utils/mime.ts',
    },
    {
      use: '`grpcDetailsOf` from nest-common: `??` keeps an empty message',
      shape: /\.details \?\?/,
      // A test helper reading a parsed body, not a gRPC error: no source holds
      // the shape.
      home: 'packages/grpc-proto/src/testing/tenant-probe.ts',
    },
    {
      use: '`isProduction` from the gateway’s production.ts',
      shape: /=== 'production'/,
      home: 'services/api-gateway/src/common/config/production.ts',
      except: {
        'services/api-gateway/src/common/filters/ws-exception.filter.ts':
          'built by a decorator, with no ConfigService to read',
      },
    },
    {
      use: '`sealText` and `openText` from auth’s aes-gcm.ts',
      shape: /create(?:C|Dec)ipheriv\(/,
      home: 'services/auth-service/src/common/utils/aes-gcm.ts',
    },
    {
      use: '`toPresignedUpload` from grpc-proto',
      shape: /uploadMethod: uploadMethodOf\(/,
      home: 'packages/grpc-proto/src/mappers/upload-method.ts',
    },
    {
      use: '`toJobHealthRow` from grpc-proto',
      shape: /toProtoTimestamp\(row\.lastStartedAt\)/,
      home: 'packages/grpc-proto/src/mappers/job-health.ts',
    },
    {
      use: '`overLimitText` from contracts',
      shape: /`maxAgentSeats: \$\{/,
      home: 'packages/contracts/src/configs/billing.config.ts',
    },
    {
      use: '`maskEmail` from contracts',
      shape: /\.split\('@'\)[\s\S]{0,200}?\*\*\*/,
      home: 'packages/contracts/src/configs/email.config.ts',
    },
    {
      use: '`assertNotLastOrgAdmin` on auth’s RolesService',
      shape: /This is the last active Org Admin/,
      home: 'services/auth-service/src/modules/roles/roles.service.ts',
    },
    {
      use: '`toIsoDay` from contracts',
      shape: /\.toISOString\(\)\.slice\(0, 10\)/,
      home: 'packages/contracts/src/configs/iso-day.config.ts',
    },
    {
      use: '`connectGrpcServer` from grpc-proto',
      shape: /connectMicroservice[\s\S]{0,80}?transport: Transport\.GRPC/,
      home: 'packages/grpc-proto/src/grpc-server.ts',
    },
  ];

  const sources = readRepoFiles(
    'services/*/src/**',
    'packages/*/src/**',
    'apps/web/src/**',
  ).filter(
    ({ path }) =>
      /\.tsx?$/.test(path) &&
      !/\.spec\.tsx?$/.test(path) &&
      !path.startsWith('apps/web/src/test/') &&
      !path.includes('/generated/'),
  );

  it.each(RULES.map((rule) => [rule.use, rule] as const))(
    '**%s**',
    (_use, { shape, home, except = {} }) => {
      const holders = sources
        .filter(({ text }) => shape.test(stripComments(text)))
        .map(({ path }) => path)
        .sort();

      // The home itself shows the shape still matches what it looks for.
      expect(holders).toEqual([home, ...Object.keys(except)].sort());
    },
  );
});
