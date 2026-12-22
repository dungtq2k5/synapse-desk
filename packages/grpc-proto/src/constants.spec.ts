import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Transport } from '@nestjs/microservices';
import {
  CREATE_CLAIM_POLL_MS,
  CREATE_CLAIM_STALE_MS,
  CREATE_CLAIM_WAIT_MS,
  QUESTION_RETRY_DELAYS_MS,
} from '@synapsedesk/contracts';
import {
  AUTH_PROTO_PATHS,
  GRPC_CHANNEL_OPTIONS,
  GRPC_DEADLINE_MS,
  GRPC_LOADER_OPTIONS,
  HEALTH_PACKAGE_NAME,
  INGESTION_PROTO_PATHS,
  NOTIFICATION_PROTO_PATHS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
  PROTO_ROOT,
  RAG_PROTO_PATHS,
  SPEECH_PROTO_PATHS,
  STORAGE_PROTO_PATHS,
  TICKET_PROTO_PATHS,
} from './constants';
import { grpcClientOptions } from './grpc-client';

/** Every .proto under the root, relative to it. */
function protoFiles(dir = PROTO_ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? protoFiles(join(dir, entry.name))
      : entry.name.endsWith('.proto')
        ? [relative(PROTO_ROOT, join(dir, entry.name))]
        : [],
  );
}

describe('the proto path lists', () => {
  const lists = [
    AUTH_PROTO_PATHS,
    TICKET_PROTO_PATHS,
    STORAGE_PROTO_PATHS,
    INGESTION_PROTO_PATHS,
    RAG_PROTO_PATHS,
    SPEECH_PROTO_PATHS,
    NOTIFICATION_PROTO_PATHS,
    OPS_PROTO_PATHS,
  ];
  const listed = lists.flat().map((path) => relative(PROTO_ROOT, path));

  it('**name only files that exist**, so a service boots with every one', () => {
    expect(lists.flat().filter((path) => !existsSync(path))).toEqual([]);
  });

  it('**name every .proto that declares a service, exactly once**', () => {
    // A file with only messages (the two `common.proto`s) is imported by the
    // others, never loaded on its own.
    const withService = protoFiles()
      .filter((file) =>
        /^service /m.test(readFileSync(join(PROTO_ROOT, file), 'utf8')),
      )
      .sort();

    expect([...listed].sort()).toEqual(withService);
  });
});

describe('grpcClientOptions', () => {
  it('builds a gRPC client on the shared channel and loader options', () => {
    expect(
      grpcClientOptions('synapsedesk.auth', ['a.proto'], 'auth:50051'),
    ).toEqual({
      transport: Transport.GRPC,
      options: {
        package: 'synapsedesk.auth',
        protoPath: ['a.proto'],
        url: 'auth:50051',
        ...GRPC_CHANNEL_OPTIONS,
        loader: GRPC_LOADER_OPTIONS,
      },
    });
  });
});

describe('the ops package names', () => {
  it('are the packages the health and ops protos declare, in that order', () => {
    const declared = OPS_PROTO_PATHS.map(
      (path) => /^package ([\w.]+);/m.exec(readFileSync(path, 'utf8'))?.[1],
    );

    expect([...OPS_PACKAGE_NAMES]).toEqual(declared);
    expect(HEALTH_PACKAGE_NAME).toBe(declared[0]);
  });
});

describe('a create that waits on its own question', () => {
  it('ends its wait inside the gateway deadline, and calls a claim stale only long after', () => {
    // A wait as long as the deadline would turn "still being sent" into a 504
    // the client can't tell from a lost answer.
    expect(CREATE_CLAIM_WAIT_MS + CREATE_CLAIM_POLL_MS).toBeLessThan(
      GRPC_DEADLINE_MS,
    );
    expect(CREATE_CLAIM_STALE_MS).toBeGreaterThan(10 * GRPC_DEADLINE_MS);
  });

  it('is never taken over by the client retrying its own question', () => {
    // Every try may wait out the whole deadline before the next delay starts.
    // A retry past CREATE_CLAIM_STALE_MS would find the first try's claim
    // stale while that try is still creating, and make a second ticket.
    const tries = QUESTION_RETRY_DELAYS_MS.length + 1;
    const window =
      QUESTION_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) +
      tries * GRPC_DEADLINE_MS;

    expect(window).toBeLessThan(CREATE_CLAIM_STALE_MS / 2);
  });
});
