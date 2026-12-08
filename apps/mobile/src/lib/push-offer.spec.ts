import {
  declineOffer,
  offerAfterQuestion,
  offerDue,
  settleOffer,
} from './push-offer';

const { mockFiles } = jest.requireMock<{ mockFiles: Map<string, string> }>(
  'expo-file-system',
);

beforeEach(() => mockFiles.clear());

describe('the notifications offer', () => {
  it('is due once a question is sent, not before', () => {
    expect(offerDue()).toBe(false);
    offerAfterQuestion();
    expect(offerDue()).toBe(true);
  });

  it('comes back after the next question when put off, twice at most', () => {
    offerAfterQuestion();
    declineOffer();
    expect(offerDue()).toBe(false);

    offerAfterQuestion();
    expect(offerDue()).toBe(true);
    declineOffer();

    offerAfterQuestion();
    expect(offerDue()).toBe(false);
  });

  it('never comes back once settled', () => {
    offerAfterQuestion();
    settleOffer();
    offerAfterQuestion();
    expect(offerDue()).toBe(false);
  });
});
