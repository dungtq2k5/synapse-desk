import { readStored, writeStored } from './stored';

/**
 * The card that offers notifications before Android's own prompt. It's due
 * after a question is sent, until the person answers it: "Turn on
 * notifications" settles it, and "Not now" puts it off until the next
 * question, twice at most (Android itself asks at most twice).
 */
type Offer = { due: boolean; declined: number; settled: boolean };

const NAME = 'push-offer';
const MAX_DECLINED = 2;

function read(): Offer {
  const value = readStored(NAME);
  if (value === null) return { due: false, declined: 0, settled: false };
  return JSON.parse(value) as Offer;
}

function write(offer: Offer): void {
  writeStored(NAME, JSON.stringify(offer));
}

/** Whether the card shows now. */
export function offerDue(): boolean {
  return read().due;
}

/** A question was sent: the card is due, unless it's settled or declined twice. */
export function offerAfterQuestion(): void {
  const offer = read();
  if (offer.settled || offer.declined >= MAX_DECLINED) return;
  write({ ...offer, due: true });
}

/** "Not now": gone until the next question. */
export function declineOffer(): void {
  const offer = read();
  write({ ...offer, due: false, declined: offer.declined + 1 });
}

/** "Turn on notifications": Android's prompt takes it from here, for good. */
export function settleOffer(): void {
  write({ ...read(), due: false, settled: true });
}
