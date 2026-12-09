/** Who is reading a thread: the footers under an AI answer differ for each. */
export type Perspective = 'agent' | 'requester' | 'requester-escalated';

/** The footer copy under an AI answer, per outcome and perspective. */
export const ANSWER_FOOTER: Record<
  'DOC_MISSING' | 'REFUSED' | 'failed' | 'stopped',
  Record<Perspective, string>
> = {
  DOC_MISSING: {
    requester:
      'Not what you needed? A person from the support team can take over.',
    'requester-escalated':
      'The support team has your question and will reply here.',
    agent: 'No answer in the documents.',
  },
  REFUSED: {
    requester: 'You can rephrase your message, or ask a person to take over.',
    'requester-escalated':
      'You can rephrase your message. The support team will reply here too.',
    agent: 'Not answered: refused as written.',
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
};
