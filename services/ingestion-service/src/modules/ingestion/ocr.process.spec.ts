import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { OCR_DPI, OCR_STAGE_TIMEOUT_MS } from '@synapsedesk/contracts';

/** A child process whose outcome each test scripts. */
type Script = {
  stdout?: string;
  stderr?: string;
  code?: number;
  error?: Error;
  hang?: boolean;
};
const scripts: Script[] = [];
const spawned: {
  binary: string;
  args: string[];
  input?: Buffer;
  killed?: string;
}[] = [];
let probes: Record<string, boolean> = {};

jest.mock('node:child_process', () => ({
  execFile: (
    binary: string,
    _args: string[],
    _options: object,
    callback: (error: Error | null) => void,
  ) => callback(probes[binary] ? null : new Error('missing')),
  spawn: (binary: string, args: string[]) => {
    const script = scripts.shift() ?? {};
    const record: (typeof spawned)[number] = { binary, args };
    spawned.push(record);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), {
        end: (input: Buffer) => {
          record.input = input;
          if (script.hang) return;
          setImmediate(() => {
            if (script.error) return child.emit('error', script.error);
            if (script.stdout)
              child.stdout.emit('data', Buffer.from(script.stdout));
            if (script.stderr)
              child.stderr.emit('data', Buffer.from(script.stderr));
            child.emit('close', script.code ?? 0);
          });
        },
      }),
      kill: (signal: string) => {
        record.killed = signal;
      },
    });
    return child;
  },
}));

import { OcrService, OcrTimeout } from './ocr.service';

describe('OcrService', () => {
  beforeEach(() => {
    scripts.length = 0;
    spawned.length = 0;
    probes = { pdftoppm: true, tesseract: true };
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  const pdf = Buffer.from('%PDF');

  it('**renders the page at the OCR resolution, then reads it in the languages asked for**', async () => {
    scripts.push({ stdout: 'PNG' }, { stdout: '  Recognized text \n' });

    await expect(
      new OcrService().recognizePage(pdf, 3, ['en', 'fr']),
    ).resolves.toEqual({
      ok: true,
      text: 'Recognized text',
    });
    expect(spawned).toEqual([
      {
        binary: 'pdftoppm',
        args: ['-f', '3', '-l', '3', '-r', String(OCR_DPI), '-png', '-'],
        input: pdf,
      },
      {
        binary: 'tesseract',
        args: ['stdin', 'stdout', '-l', 'eng+fra'],
        input: Buffer.from('PNG'),
      },
    ]);
  });

  it('no languages read in the default one', () => {
    expect(new OcrService().languageArgument([])).toBe('eng');
    expect(new OcrService().languageArgument(['es'])).toBe('spa');
  });

  it('**a page with no text is no_text**', async () => {
    scripts.push({ stdout: 'PNG' }, { stdout: '  \n ' });

    await expect(new OcrService().recognizePage(pdf, 1, [])).resolves.toEqual({
      ok: false,
      reason: 'no_text',
    });
  });

  it('**a stage that exits non-zero, or fails to start, is engine_error**, warned', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    scripts.push({ code: 1, stderr: 'bad pdf' });
    await expect(new OcrService().recognizePage(pdf, 2, [])).resolves.toEqual({
      ok: false,
      reason: 'engine_error',
    });

    scripts.push({ stdout: 'PNG' }, { error: new Error('ENOENT') });
    await expect(new OcrService().recognizePage(pdf, 2, [])).resolves.toEqual({
      ok: false,
      reason: 'engine_error',
    });
    expect(warn).toHaveBeenCalledWith('OCR failed on page 2: engine_error');
  });

  it('**a stage that runs past its time is killed, and the page is a timeout**', async () => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const service = new OcrService();
    await service.checkAvailability();
    scripts.push({ hang: true });

    const result = service.recognizePage(pdf, 4, []);
    await jest.advanceTimersByTimeAsync(OCR_STAGE_TIMEOUT_MS);

    await expect(result).resolves.toEqual({ ok: false, reason: 'timeout' });
    expect(spawned[0].killed).toBe('SIGKILL');
    expect(new OcrTimeout('pdftoppm').message).toBe(
      `pdftoppm exceeded ${OCR_STAGE_TIMEOUT_MS}ms`,
    );
  });

  it('**without either binary, every page is binary_missing, said once at the probe**', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    probes = { pdftoppm: true, tesseract: false };
    const service = new OcrService();

    await expect(service.recognizePage(pdf, 1, [])).resolves.toEqual({
      ok: false,
      reason: 'binary_missing',
    });
    await expect(service.recognizePage(pdf, 2, [])).resolves.toEqual({
      ok: false,
      reason: 'binary_missing',
    });
    expect(spawned).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'OCR is UNAVAILABLE — pdftoppm: ok, tesseract: missing.',
      ),
    );
  });

  it('**the probe runs once**, and with both binaries says nothing', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const service = new OcrService();

    await expect(service.checkAvailability()).resolves.toBe(true);
    probes = {};
    await expect(service.checkAvailability()).resolves.toBe(true);
    expect(warn).not.toHaveBeenCalled();

    probes = { tesseract: true };
    await expect(new OcrService().checkAvailability()).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('pdftoppm: missing, tesseract: ok'),
    );
  });

  it('a probe that throws at boot is warned, not fatal', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const service = new OcrService();
    jest
      .spyOn(service, 'checkAvailability')
      .mockRejectedValue(new Error('boom'));

    service.onModuleInit();
    await new Promise(setImmediate);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('OCR availability probe failed: boom'),
    );
  });
});
