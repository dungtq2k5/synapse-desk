import {
  asDocumentFileType,
  isOcrLanguage,
  OCR_LANGUAGES,
  parseOcrLanguages,
} from './document.config';
import {
  AI_GENERATION_PURPOSES,
  AI_GENERATION_STATUSES,
  AiGenerationPurpose,
  AiGenerationStatus,
  isAiGenerationPurpose,
  isAiGenerationStatus,
} from './document.config';

describe('asDocumentFileType', () => {
  it('passes a stored type through and refuses one confirm never writes', () => {
    expect(asDocumentFileType('pdf')).toBe('pdf');
    expect(() => asDocumentFileType('exe')).toThrow("'exe'");
  });
});

describe('The AI ledger enums (unit)', () => {
  it('3. Uses the BARE name as the stored value', () => {
    // `ai_generations.purpose` is a VARCHAR shared with Python. The
    // `AI_GENERATION_PURPOSE_` prefix is protobuf's uniqueness requirement,
    // not domain vocabulary — storing it would leave every row written by one
    // language unmatched by every query written in the other.
    expect(AiGenerationPurpose.CHAT_ANSWER).toBe('CHAT_ANSWER');
    expect(AiGenerationStatus.CANCELLED).toBe('CANCELLED');
  });

  it('4. Carries REVIEW, so the co-pilot cost is not folded into DRAFT', () => {
    // A draft with two review passes is three generations. Folding them under
    // `DRAFT` makes the per-draft cost look like one call, understating the
    // co-pilot by exactly the factor that makes it worth having.
    expect(AiGenerationPurpose.REVIEW).toBe('REVIEW');
  });
});

describe('ledger values sent by another service', () => {
  it('takes a purpose or status this build knows, and refuses any other', () => {
    for (const purpose of AI_GENERATION_PURPOSES) {
      expect(isAiGenerationPurpose(purpose)).toBe(true);
    }
    for (const status of AI_GENERATION_STATUSES) {
      expect(isAiGenerationStatus(status)).toBe(true);
    }
    // The proto's prefixed spelling is not a stored value.
    expect(isAiGenerationPurpose('AI_GENERATION_PURPOSE_CHAT_ANSWER')).toBe(
      false,
    );
    expect(isAiGenerationStatus('success')).toBe(false);
    expect(isAiGenerationPurpose('')).toBe(false);
  });
});

describe('the OCR languages a caller may ask for', () => {
  it('knows every supported code, and refuses a wrong case or an unknown code', () => {
    for (const code of OCR_LANGUAGES) expect(isOcrLanguage(code)).toBe(true);
    for (const code of ['EN', 'Vi', 'eng', 'chi_sim', 'xx', '']) {
      expect(isOcrLanguage(code)).toBe(false);
    }
  });

  it('passes a plain language list through in order, empty included', () => {
    expect(parseOcrLanguages(['vi', 'en'])).toEqual(['vi', 'en']);
    expect(parseOcrLanguages([...OCR_LANGUAGES])).toEqual([...OCR_LANGUAGES]);
    expect(parseOcrLanguages([])).toEqual([]);
  });

  it('refuses anything that is not a plain language list, naming every bad code', () => {
    // The shape ingestion's OCR spec feeds it: a code carrying a shell command
    // must never reach tesseract's `-l`.
    expect(() => parseOcrLanguages(['eng; touch /tmp/pwned'])).toThrow(
      /^Unsupported OCR language\(s\): eng; touch \/tmp\/pwned$/,
    );
    expect(() => parseOcrLanguages(['vi', 'VI', 'en+fr'])).toThrow(
      /^Unsupported OCR language\(s\): VI, en\+fr$/,
    );
    expect(() => parseOcrLanguages(['en', ''])).toThrow(
      /^Unsupported OCR language\(s\): $/,
    );
  });
});
