import { sendFile } from './upload';
import { signedUploadHeaders } from '@synapsedesk/testing/upload';

describe('sendFile', () => {
  const opened: [string, string][] = [];
  const headers: [string, string][] = [];
  const realXhr = globalThis.XMLHttpRequest;

  beforeEach(() => {
    opened.length = 0;
    headers.length = 0;
    globalThis.XMLHttpRequest = class {
      status = 200;
      upload = {};
      onload: (() => void) | null = null;
      open(method: string, url: string) {
        opened.push([method, url]);
      }
      setRequestHeader(name: string, value: string) {
        headers.push([name, value]);
      }
      send() {
        this.onload?.();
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
});
