import { sendFile } from './upload';
import { signedUploadHeaders } from '@synapsedesk/testing/upload';

describe('sendFile', () => {
  const opened: [string, string][] = [];
  const headers: [string, string][] = [];
  const realXhr = globalThis.XMLHttpRequest;
  let answer: { status: number; fails: boolean; progress: unknown[] };

  beforeEach(() => {
    answer = { status: 200, fails: false, progress: [] };
    opened.length = 0;
    headers.length = 0;
    globalThis.XMLHttpRequest = class {
      status = answer.status;
      upload: { onprogress?: (event: unknown) => void } = {};
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      open(method: string, url: string) {
        opened.push([method, url]);
      }
      setRequestHeader(name: string, value: string) {
        headers.push([name, value]);
      }
      send() {
        for (const event of answer.progress) this.upload.onprogress?.(event);
        if (answer.fails) this.onerror?.();
        else this.onload?.();
      }
    } as unknown as typeof XMLHttpRequest;
  });

  afterEach(() => {
    globalThis.XMLHttpRequest = realXhr;
  });

  it('sends with the presign’s method, to its URL, with its headers and no others', async () => {
    await sendFile(
      {
        uploadUrl: 'https://storage.test/put',
        uploadMethod: 'PUT',
        uploadHeaders: signedUploadHeaders('image/png', 3),
      },
      new File(['png'], 'a.png', { type: 'image/png' }),
      () => undefined,
    );

    expect(opened).toEqual([['PUT', 'https://storage.test/put']]);
    expect(headers).toEqual(
      Object.entries(signedUploadHeaders('image/png', 3)),
    );
  });

  const send = (onProgress: (percent: number) => void = () => undefined) =>
    sendFile(
      {
        uploadUrl: 'https://storage.test/put',
        uploadMethod: 'PUT',
        uploadHeaders: {},
      },
      new File(['png'], 'a.png'),
      onProgress,
    );

  it('is done below 300, and refuses from 300 with the status', async () => {
    answer.status = 299;
    await expect(send()).resolves.toBeUndefined();
    answer.status = 300;
    await expect(send()).rejects.toThrow('Storage answered 300');
  });

  it('refuses when the request fails', async () => {
    answer.fails = true;
    await expect(send()).rejects.toThrow('The upload failed');
  });

  it('reports progress in whole percent, only when the size is known', async () => {
    answer.progress = [
      { lengthComputable: true, loaded: 1, total: 3 },
      { lengthComputable: false, loaded: 2, total: 0 },
      { lengthComputable: true, loaded: 3, total: 3 },
    ];
    const seen: number[] = [];
    await send((percent) => seen.push(percent));
    expect(seen).toEqual([33, 100]);
  });
});
