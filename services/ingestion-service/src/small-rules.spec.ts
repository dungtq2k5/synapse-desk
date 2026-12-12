import { EventEmitter } from 'node:events';
import { AiGenerationPurpose } from '@synapsedesk/contracts';
import { parseArgs, refuseActive } from './ai-reembed.args';
import { ANSWERING_PURPOSES } from './common/configs/ingestion.config';
import { closingSignal } from './modules/ingestion/closing-signal';

describe('ai:reembed’s arguments', () => {
  it('**names a bad provider value and the choices**', () => {
    expect(() => parseArgs(['--model', 'bogus'])).toThrow(
      "--model takes gemini or ollama, not 'bogus'.",
    );
    expect(() => parseArgs(['--drop', 'bogus', '--model', 'gemini'])).toThrow(
      "--drop takes gemini or ollama, not 'bogus'.",
    );
  });

  it('**needs exactly one of --model and --drop**, saying how', () => {
    const usage =
      'Usage: npm run ai:reembed -- --model <gemini|ollama>  (or --drop <gemini|ollama>)';

    expect(() => parseArgs([])).toThrow(usage);
    expect(() => parseArgs(['--model', 'gemini', '--drop', 'ollama'])).toThrow(
      usage,
    );
    expect(parseArgs(['--model', 'gemini', '--services-stopped'])).toEqual({
      model: 'gemini',
      servicesStopped: true,
    });
    expect(parseArgs(['--other', '--drop', 'ollama'])).toEqual({
      drop: 'ollama',
    });
  });

  it('**refuses the active collection while the services run, saying what to do**', () => {
    expect(() => refuseActive('gemini', 'gemini', false)).toThrow(
      'AI_EMBEDDING_PROVIDER is gemini, so --model gemini is the ACTIVE collection. ' +
        'Never run ai:reembed against the active collection while the services run: ' +
        'it can delete points ingestion is writing. Stop rag-service and ingestion-service, ' +
        'check they have exited, then run it again with --services-stopped.',
    );
    expect(() => refuseActive('gemini', 'gemini', true)).not.toThrow();
    expect(() => refuseActive('ollama', 'gemini', false)).not.toThrow();
  });
});

describe('a worker’s closing signal', () => {
  const worker = (closing: boolean) =>
    Object.assign(new EventEmitter(), { closing }) as unknown as Parameters<
      typeof closingSignal
    >[0];

  it('**is not aborted while the worker runs, and aborts when it starts closing**', () => {
    const running = worker(false);
    const { signal } = closingSignal(running);

    expect(signal.aborted).toBe(false);
    (running as unknown as EventEmitter).emit('closing');
    expect(signal.aborted).toBe(true);
  });

  it('**is aborted at once for a worker already closing**', () => {
    expect(closingSignal(worker(true)).signal.aborted).toBe(true);
  });

  it('stops listening once released', () => {
    const running = worker(false);
    const { signal, release } = closingSignal(running);

    release();
    (running as unknown as EventEmitter).emit('closing');

    expect(signal.aborted).toBe(false);
  });
});

it('the purposes an empty retrieval means something for are answers and drafts', () => {
  expect(ANSWERING_PURPOSES).toEqual([
    AiGenerationPurpose.CHAT_ANSWER,
    AiGenerationPurpose.DRAFT,
  ]);
});
