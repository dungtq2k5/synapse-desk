import { AnswerStatus } from '@synapsedesk/contracts';
import type { LiveAnswerState } from './thread';

/** Who is reading a thread: the footers under an AI answer differ for each. */
export type Perspective = 'agent' | 'requester' | 'requester-escalated';

const INTERRUPTED =
  'Connection lost. The answer will show here when it’s ready.';

/**
 * The footer copy under an AI answer, per outcome and perspective.
 *
 * Keyed from two sources on purpose: `DOC_MISSING` and `REFUSED` are
 * `AnswerStatus` values the server stored on the message; `interrupted`, `failed`, `stopped`
 * and `unreached` are `LiveAnswerState`s this tab saw while it streamed. A
 * rename on either side fails the typecheck here.
 */
export const ANSWER_FOOTER: Record<
  | AnswerStatus.DOC_MISSING
  | AnswerStatus.REFUSED
  | Extract<
      LiveAnswerState,
      'interrupted' | 'failed' | 'stopped' | 'unreached'
    >,
  Record<Perspective, string>
> = {
  [AnswerStatus.DOC_MISSING]: {
    requester:
      'Not what you needed? A person from the support team can take over.',
    'requester-escalated':
      'The support team has your question and will reply here.',
    agent: 'No answer in the documents.',
  },
  [AnswerStatus.REFUSED]: {
    requester: 'You can rephrase your message, or ask a person to take over.',
    'requester-escalated':
      'You can rephrase your message. The support team will reply here too.',
    agent: 'Not answered: refused as written.',
  },
  // Nothing to do but wait: the server is still writing it.
  interrupted: {
    requester: INTERRUPTED,
    'requester-escalated': INTERRUPTED,
    agent: INTERRUPTED,
  },
  failed: {
    requester:
      'The answer stopped before it finished. Ask again, or ask a person to take over.',
    'requester-escalated':
      'The answer stopped before it finished. The support team will reply here.',
    agent: 'The answer stopped before it finished.',
  },
  stopped: {
    requester: 'Answer stopped. Ask again, or ask a person to take over.',
    'requester-escalated': 'Answer stopped. The support team will reply here.',
    agent: 'Stopped by the requester.',
  },
  // No answer was ever started (the question's answer was never asked for,
  // or never began): not "stopped", which says one did.
  unreached: {
    requester:
      'The assistant couldn’t be reached for this question. Ask a person to take over.',
    'requester-escalated':
      'The assistant couldn’t be reached. The support team will reply here.',
    agent: 'The assistant couldn’t be reached; no answer was started.',
  },
};
