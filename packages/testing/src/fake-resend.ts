/**
 * @file Resend, for tests: a server a service sends mail to instead of the
 * real API.
 *
 * A service reaches it through `RESEND_BASE_URL`, which the stock Resend SDK
 * reads in its constructor, so nothing in a service knows it is talking to a
 * fake. Every send is recorded.
 *
 * **A route it doesn't serve answers `501` and is recorded**, not a status a
 * service would act on: a new call to Resend shows up as a refused request
 * naming itself, not as mail that silently vanished. An error body carries its
 * own `statusCode`, because the SDK takes a JSON error body as the error and
 * never reads the HTTP status.
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

/** A key that looks like Resend's and can't authenticate anywhere. */
export const FAKE_RESEND_API_KEY = 're_fake_resend_for_the_stack';

/** One mail sent, as the service asked Resend to send it. */
export type SentMail = {
  to: string[];
  from: string;
  subject: string;
  /** The `Idempotency-Key` header, which the services set per send. */
  idempotencyKey?: string;
};

/** What the fake has seen: the mail sent, and the calls it doesn't serve. */
export type FakeResendRecord = { sent: SentMail[]; refused: string[] };

/** A running fake: where it listens, what it saw, and how to stop it. */
export type FakeResend = {
  url: string;
  record: FakeResendRecord;
  close: () => Promise<void>;
};

const readJson = (req: IncomingMessage): Promise<unknown> =>
  new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (text += chunk));
    req.on('end', () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    req.on('error', reject);
  });

const answer = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const asList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter(
    (item): item is string => typeof item === 'string',
  );

/**
 * Starts a fake Resend on `port` (0 for any free one), serving `POST /emails`,
 * `POST /emails/batch` and `GET /__sent` (the record, for a row in another
 * process).
 *
 * @example const resend = await startFakeResend(); process.env.RESEND_BASE_URL = resend.url;
 */
export async function startFakeResend(port = 0): Promise<FakeResend> {
  const record: FakeResendRecord = { sent: [], refused: [] };

  const recordSend = (body: unknown, idempotencyKey?: string): string => {
    const mail = (body ?? {}) as {
      to?: unknown;
      from?: unknown;
      subject?: unknown;
    };
    record.sent.push({
      to: asList(mail.to),
      from: typeof mail.from === 'string' ? mail.from : '',
      subject: typeof mail.subject === 'string' ? mail.subject : '',
      idempotencyKey,
    });
    return `fake_email_${record.sent.length}`;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '').split('?')[0];
    const key = req.headers['idempotency-key'];
    const idempotencyKey = typeof key === 'string' ? key : undefined;

    if (req.method === 'GET' && path === '/__sent') {
      return answer(res, 200, record);
    }
    if (req.method === 'POST' && path === '/emails') {
      return answer(res, 200, {
        id: recordSend(await readJson(req), idempotencyKey),
      });
    }
    if (req.method === 'POST' && path === '/emails/batch') {
      const mails = await readJson(req);
      const ids = (Array.isArray(mails) ? mails : []).map((mail) => ({
        id: recordSend(mail, idempotencyKey),
      }));
      return answer(res, 200, { data: ids });
    }

    record.refused.push(`${req.method} ${path}`);
    return answer(res, 501, {
      statusCode: 501,
      name: 'not_implemented',
      message: `The fake Resend doesn't serve ${req.method} ${path}.`,
    });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() =>
      answer(res, 400, {
        statusCode: 400,
        name: 'validation_error',
        message: 'Unreadable body.',
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => resolve());
  });
  // It serves the services under test, and never by itself keeps this
  // process alive: a run that stops early still exits.
  server.unref();

  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    record,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
