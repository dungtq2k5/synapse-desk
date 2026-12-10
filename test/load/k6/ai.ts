/**
 * The AI scenario, opt-in (`npm run test:load:ai`) and small: on Ollama only,
 * never Gemini.
 *
 * - **Ask:** one agent asks `POST /knowledge/ask` again and again, 7 s apart.
 * - **Chat:** one requester's socket sends `message:send` with `invokeAi`, as
 *   the web does, and times the first `ai:stream:chunk` and `ai:stream:done`.
 *
 * Both reach one Ollama with `OLLAMA_NUM_PARALLEL=1` and
 * `OLLAMA_MAX_LOADED_MODELS=2`, while an answer needs three models (the
 * decision model, the embedding model, the generation model): what it
 * measures is Ollama's queue and its model swaps, not a model.
 *
 * The questions quote the tenant's own document text (lorem ipsum), so
 * retrieval finds something and the model writes an answer.
 */

import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
import { setTimeout } from 'k6/timers';
import { SUMMARY, openLive } from './lib/flows.ts';
import {
  type Accounts,
  type Slot,
  any,
  buildSlots,
  call,
  dataOf,
  fresh,
  mySlot,
} from './lib/session.ts';

const accounts = JSON.parse(open(__ENV.ACCOUNTS)) as Accounts;
const DURATION_S = 300;
const PHRASES = accounts.tenants[0].phrases;

const askStatus = new Counter('ask_status');
const chatFirstChunk = new Trend('chat_first_chunk', true);
const chatDone = new Trend('chat_done', true);
const chatOutcome = new Counter('chat_outcome');

export const options = {
  scenarios: {
    ai: {
      executor: 'per-vu-iterations',
      vus: 2,
      iterations: 1,
      maxDuration: `${DURATION_S + 120}s`,
    },
  },
  setupTimeout: '2m',
  ...SUMMARY,
};

export function setup(): Slot[] {
  if (PHRASES.length === 0)
    throw new Error('the first tenant has no document text to ask about');
  return buildSlots(accounts, { agent: 1, requester: 1, live: 0 });
}

const question = (): string =>
  `What does the document say about "${any(PHRASES)}"?`;

/** A version-4 UUID, k6 having none of its own. */
function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export default async function (slots: Slot[]): Promise<void> {
  const endAt = exec.scenario.startTime + DURATION_S * 1000;
  const slot = mySlot(slots);
  if (slot.role === 'agent') {
    while (Date.now() < endAt) {
      const res = call(
        slot.agent,
        'POST',
        '/knowledge/ask',
        'POST /knowledge/ask',
        'ask',
        {
          message: question(),
        },
      );
      // `answer`, not `status`: k6 keeps `status` for the HTTP status.
      askStatus.add(1, {
        answer:
          dataOf<{ status?: string }>(res)?.status ?? `http ${res.status}`,
      });
      // Ask allows 10 a minute per user (`knowledgeAsk`): one every 7 s stays under.
      sleep(7);
    }
  } else if (slot.role === 'requester') {
    await chatLoop(slot, endAt);
  }
}

/** One turn at a time: send, wait for the stream's end, pause 5 s, again. */
function chatLoop(
  slot: Extract<Slot, { role: 'requester' }>,
  endAt: number,
): Promise<void> {
  return new Promise((resolve) => {
    let sentAt = 0;
    let firstAt = 0;
    let send = (): void => undefined;
    const live = openLive(
      fresh(slot.requester),
      slot.ticketIds[0],
      new Map(),
      (ready) => {
        send = () => {
          if (Date.now() >= endAt) return ready.socket.close();
          sentAt = Date.now();
          firstAt = 0;
          ready.emit('message:send', {
            ticketId: slot.ticketIds[0],
            content: question(),
            clientMessageId: uuid(),
            isInternalNote: false,
            invokeAi: true,
          });
        };
        send();
      },
      // The stream's events: the first chunk, then its end.
      (name) => {
        if (name === 'ai:stream:chunk' && firstAt === 0) {
          firstAt = Date.now();
          chatFirstChunk.add(firstAt - sentAt);
        } else if (name === 'ai:stream:done' || name === 'ai:stream:error') {
          chatDone.add(Date.now() - sentAt);
          chatOutcome.add(1, { outcome: name.slice('ai:stream:'.length) });
          check(name, { 'chat: stream done': (n) => n === 'ai:stream:done' });
          setTimeout(() => send(), 5_000);
        }
      },
    );
    live.socket.onclose = () => resolve();
  });
}
