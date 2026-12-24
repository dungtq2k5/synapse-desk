import { getDocumentAsync } from 'expo-document-picker';
import {
  launchCameraAsync,
  launchImageLibraryAsync,
  requestCameraPermissionsAsync,
} from 'expo-image-picker';
import {
  ApiError,
  ticketsControllerConfirmAttachmentUploadV1,
  ticketsControllerPresignOpeningAttachmentV1,
} from '@synapsedesk/api-client';
import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import {
  leaveOpeningSkipped,
  pickFiles,
  photoName,
  pickPhotos,
  presignOpening,
  sendFile,
  takePhoto,
  useAttachments,
  useOpeningSkipped,
  type Picked,
  type Presign,
} from './attachments';

const mockUpload = jest.fn();
jest.mock('expo-file-system', () => ({
  UploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
  File: class {
    uri: string;
    constructor(at: string) {
      this.uri = at;
    }
    get name() {
      return this.uri.split('/').pop();
    }
    type = 'application/octet-stream';
    size = 7;
    upload(...args: unknown[]) {
      return mockUpload(this.uri, ...args);
    }
  },
}));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  ticketsControllerPresignOpeningAttachmentV1: jest.fn(),
  ticketsControllerConfirmAttachmentUploadV1: jest.fn(),
}));
jest.mock('expo-image-picker', () => ({
  launchCameraAsync: jest.fn(),
  launchImageLibraryAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
}));

const SIGNED = {
  uploadUrl: 'https://storage.test/upload?sig=1',
  uploadMethod: 'PUT' as const,
  uploadHeaders: {
    'Content-Type': 'application/pdf',
    'x-goog-content-length-range': '1,2048',
  },
  objectPath: 'tickets/o/receipt.pdf',
  expiresAt: '2026-12-08T10:00:00Z',
};

/** Where the confirm moved a file: out of `pending/`, the path a send binds. */
const CONFIRMED = 'tickets/o/confirmed/receipt.pdf';
const confirm = jest.mocked(ticketsControllerConfirmAttachmentUploadV1);

const pdf = (over: Partial<Picked> = {}): Picked => ({
  uri: 'file:///cache/receipt.pdf',
  name: 'receipt.pdf',
  type: 'application/pdf',
  size: 2048,
  ...over,
});

afterEach(() => jest.useRealTimers());

beforeEach(() => {
  jest.clearAllMocks();
  mockUpload.mockResolvedValue({ status: 200, body: '', headers: {} });
});

describe('sendFile', () => {
  it('sends the raw file with the presign’s method and headers, exactly', async () => {
    const percents: number[] = [];
    mockUpload.mockImplementation((_uri, _url, options) => {
      options.onProgress({ bytesSent: 1024, totalBytes: 2048 });
      return Promise.resolve({ status: 200, body: '', headers: {} });
    });

    await sendFile(SIGNED, 'file:///cache/receipt.pdf', (percent) =>
      percents.push(percent),
    );
    expect(mockUpload).toHaveBeenCalledWith(
      'file:///cache/receipt.pdf',
      SIGNED.uploadUrl,
      expect.objectContaining({
        httpMethod: 'PUT',
        uploadType: 0,
        headers: SIGNED.uploadHeaders,
      }),
    );
    expect(percents).toEqual([50]);
  });

  it('reports no progress while the size is unknown', async () => {
    const percents: number[] = [];
    mockUpload.mockImplementation((_uri, _url, options) => {
      options.onProgress({ bytesSent: 0, totalBytes: 0 });
      return Promise.resolve({ status: 200, body: '', headers: {} });
    });

    await sendFile(SIGNED, 'file:///x', (percent) => percents.push(percent));
    expect(percents).toEqual([]);
  });

  it('fails when storage refuses it', async () => {
    mockUpload.mockResolvedValue({ status: 403, body: '', headers: {} });
    await expect(sendFile(SIGNED, 'file:///x', jest.fn())).rejects.toThrow(
      'Storage answered 403',
    );
  });
});

describe('presignOpening', () => {
  it('asks for an opening’s presign with the file as given, and gives its answer', async () => {
    jest
      .mocked(ticketsControllerPresignOpeningAttachmentV1)
      .mockResolvedValue({ success: true, data: SIGNED } as never);
    const file = {
      fileName: 'receipt.pdf',
      mimeType: 'application/pdf' as const,
      fileSizeBytes: 2048,
    };

    expect(await presignOpening(file)).toEqual(SIGNED);
    expect(ticketsControllerPresignOpeningAttachmentV1).toHaveBeenCalledWith(
      file,
    );
  });
});

describe('the pickers', () => {
  it('picks files of the allowed types, named as the picker names them', async () => {
    jest.mocked(getDocumentAsync).mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/DocumentPicker/1.pdf',
          name: 'receipt.pdf',
          mimeType: 'application/pdf',
          size: 2048,
        },
      ],
    } as never);

    expect(await pickFiles()).toEqual([
      pdf({ uri: 'file:///cache/DocumentPicker/1.pdf' }),
    ]);
    expect(getDocumentAsync).toHaveBeenCalledWith({
      multiple: true,
      type: expect.arrayContaining(['application/pdf', 'image/heic']),
    });
  });

  it('picks no more photos than there is room for, each named by when', async () => {
    jest.useFakeTimers({ now: new Date(2026, 11, 8, 21, 5, 9) });
    jest.mocked(launchImageLibraryAsync).mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/ImagePicker/a.jpg',
          fileName: '21.jpg',
          mimeType: 'image/jpeg',
          fileSize: 3000,
        },
        {
          uri: 'file:///cache/ImagePicker/b.png',
          fileName: '22.png',
          mimeType: 'image/png',
          fileSize: 4000,
        },
      ],
    } as never);

    expect(await pickPhotos(2)).toEqual([
      {
        uri: 'file:///cache/ImagePicker/a.jpg',
        name: 'Photo 2026-12-08 21.05.09.jpg',
        type: 'image/jpeg',
        size: 3000,
      },
      {
        uri: 'file:///cache/ImagePicker/b.png',
        name: 'Photo 2026-12-08 21.05.09 (2).png',
        type: 'image/png',
        size: 4000,
      },
    ]);
    expect(launchImageLibraryAsync).toHaveBeenCalledWith({
      mediaTypes: 'images',
      allowsMultipleSelection: true,
      selectionLimit: 2,
    });
  });

  it('reads the file for what the picker didn’t say', async () => {
    jest.useFakeTimers({ now: new Date(2026, 0, 2, 3, 4, 5) });
    jest.mocked(requestCameraPermissionsAsync).mockResolvedValue({
      granted: true,
    } as never);
    jest.mocked(launchCameraAsync).mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///cache/ImagePicker/photo.jpg' }],
    } as never);

    expect(await takePhoto()).toEqual([
      {
        uri: 'file:///cache/ImagePicker/photo.jpg',
        name: 'Photo 2026-01-02 03.04.05.octet-stream',
        type: 'application/octet-stream',
        size: 7,
      },
    ]);
  });

  it('opens no camera when it isn’t allowed', async () => {
    jest.mocked(requestCameraPermissionsAsync).mockResolvedValue({
      granted: false,
    } as never);
    expect(await takePhoto()).toBe('denied');
    expect(launchCameraAsync).not.toHaveBeenCalled();
  });

  it('gives nothing when the picker is closed', async () => {
    jest
      .mocked(getDocumentAsync)
      .mockResolvedValue({ canceled: true, assets: null } as never);
    expect(await pickFiles()).toEqual([]);
    jest
      .mocked(launchImageLibraryAsync)
      .mockResolvedValue({ canceled: true, assets: null } as never);
    expect(await pickPhotos(5)).toEqual([]);
    jest
      .mocked(requestCameraPermissionsAsync)
      .mockResolvedValue({ granted: true } as never);
    jest
      .mocked(launchCameraAsync)
      .mockResolvedValue({ canceled: true, assets: null } as never);
    expect(await takePhoto()).toEqual([]);
    expect(launchCameraAsync).toHaveBeenCalledWith({ mediaTypes: 'images' });
  });
});

describe('photoName', () => {
  it.each([
    ['image/jpeg', 1, 'Photo 2026-12-08 21.05.09.jpg'],
    ['image/png', 1, 'Photo 2026-12-08 21.05.09.png'],
    ['image/heic', 3, 'Photo 2026-12-08 21.05.09 (3).heic'],
  ])('names a %s, number %s, %s', (type, nth, name) => {
    expect(photoName(new Date(2026, 11, 8, 21, 5, 9), type, nth)).toBe(name);
  });
});

describe('useAttachments', () => {
  const presign = jest.fn<ReturnType<Presign>, Parameters<Presign>>();
  const flush = () => act(() => new Promise((done) => setTimeout(done, 0)));

  const announced = () =>
    jest
      .mocked(AccessibilityInfo.announceForAccessibility)
      .mock.calls.map(([text]) => text);

  beforeEach(() => {
    presign.mockResolvedValue(SIGNED);
    // A failed row can leave queued answers behind; they'd reach the next row.
    confirm.mockReset();
    confirm.mockResolvedValue({
      success: true,
      data: { objectPath: CONFIRMED },
    } as never);
    jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
  });

  it('presigns, uploads, confirms and holds the confirmed path ready to bind, under its stored name', async () => {
    const long = `${'a'.repeat(300)}.pdf`;
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf({ name: long })]));
    await flush();

    const stored = `${'a'.repeat(251)}.pdf`;
    expect(presign).toHaveBeenCalledWith({
      fileName: stored,
      mimeType: 'application/pdf',
      fileSizeBytes: 2048,
    });
    expect(confirm).toHaveBeenCalledWith({ objectPath: SIGNED.objectPath });
    expect(result.current.items[0]).toMatchObject({ state: 'done' });
    expect(result.current.ready).toEqual([
      { objectPath: CONFIRMED, fileName: stored },
    ]);
  });

  it('refuses a file too large or of another type before any upload, and gives it no place', async () => {
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() =>
      result.current.add([
        pdf({ size: 10 * 1024 * 1024 + 1 }),
        pdf({ name: 'tool.exe', type: 'application/x-msdownload' }),
      ]),
    );
    expect(result.current.items.map((item) => item.state)).toEqual([
      'too-large',
      'unsupported',
    ]);
    expect(presign).not.toHaveBeenCalled();
    expect(result.current.room).toBe(5);
  });

  it('takes five files at most', async () => {
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() =>
      result.current.add(
        Array.from({ length: 7 }, (_, n) => pdf({ name: `${n}.pdf` })),
      ),
    );
    await flush();
    expect(result.current.items).toHaveLength(5);
    expect(result.current.full).toBe(true);
  });

  it('shows a failed upload, and retries it', async () => {
    mockUpload.mockRejectedValueOnce(new Error('offline'));
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf()]));
    await flush();
    expect(result.current.items[0].state).toBe('failed');
    expect(result.current.ready).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Uploading receipt.pdf failed',
      new Error('offline'),
    );

    await act(() => result.current.retry(result.current.items[0].key));
    await flush();
    expect(result.current.items[0].state).toBe('done');
  });

  it('says a file attached, and says how many when one pick adds several', async () => {
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf()]));
    await flush();
    expect(announced()).toEqual(['receipt.pdf attached']);

    await act(() =>
      result.current.add([pdf({ name: 'a.pdf' }), pdf({ name: 'b.pdf' })]),
    );
    await flush();
    expect(announced()).toEqual([
      'receipt.pdf attached',
      '2 files added',
      'a.pdf attached',
      'b.pdf attached',
    ]);
  });

  it('says a file failed, its neighbors unharmed', async () => {
    mockUpload.mockRejectedValueOnce(new Error('offline'));
    jest.spyOn(console, 'warn').mockImplementation();
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() =>
      result.current.add([pdf({ name: 'a.pdf' }), pdf({ name: 'b.pdf' })]),
    );
    await flush();
    expect(
      result.current.items.map(({ name, state }) => [name, state]),
    ).toEqual([
      ['a.pdf', 'failed'],
      ['b.pdf', 'done'],
    ]);
    expect(announced()).toContain('a.pdf failed');
    expect(result.current.ready).toEqual([
      { objectPath: CONFIRMED, fileName: 'b.pdf' },
    ]);
  });

  it('fails a file with no upload URL, binding nothing', async () => {
    presign.mockResolvedValue(null);
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf()]));
    await flush();
    expect(result.current.items[0].state).toBe('failed');
    expect(warn).toHaveBeenCalledWith(
      'Uploading receipt.pdf failed',
      new Error('No upload URL'),
    );
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('fails a file whose confirm fails, at once, and confirms it again on Retry', async () => {
    confirm.mockRejectedValueOnce(new TypeError('Network request failed'));
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf()]));
    await flush();
    expect(result.current.items[0].state).toBe('failed');
    expect(result.current.ready).toEqual([]);
    expect(announced()).toEqual(['receipt.pdf failed']);
    expect(warn).toHaveBeenCalledWith(
      'Uploading receipt.pdf failed',
      new TypeError('Network request failed'),
    );

    await act(() => result.current.retry(result.current.items[0].key));
    await flush();
    expect(mockUpload).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(result.current.ready).toEqual([
      { objectPath: CONFIRMED, fileName: 'receipt.pdf' },
    ]);
  });

  it('keeps the reason storage refused a file for, says it with the name, and clears it on Retry', async () => {
    confirm.mockRejectedValueOnce(
      new ApiError(400, {
        success: false,
        statusCode: 400,
        error: 'File content does not match its declared type!',
      }),
    );
    jest.spyOn(console, 'warn').mockImplementation();
    let finish!: (answer: unknown) => void;
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf()]));
    await flush();
    expect(result.current.items[0]).toMatchObject({
      state: 'failed',
      reason: 'File content does not match its declared type!',
    });
    expect(announced()).toEqual([
      'receipt.pdf: File content does not match its declared type!',
    ]);

    confirm.mockImplementationOnce(
      () => new Promise((done) => (finish = done)) as never,
    );
    await act(() => result.current.retry(result.current.items[0].key));
    expect(result.current.items[0].state).toBe('uploading');
    expect(result.current.items[0].reason).toBeUndefined();
    finish({ data: { objectPath: CONFIRMED } });
    await flush();
    expect(result.current.items[0].state).toBe('done');
  });

  it('gives no reason for a failure retrying may fix, saying only that it failed', async () => {
    confirm.mockRejectedValueOnce(
      new ApiError(503, {
        success: false,
        statusCode: 503,
        error: 'Storage is unavailable!',
      }),
    );
    jest.spyOn(console, 'warn').mockImplementation();
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf()]));
    await flush();
    expect(result.current.items[0].state).toBe('failed');
    expect(result.current.items[0].reason).toBeUndefined();
    expect(announced()).toEqual(['receipt.pdf failed']);
  });

  it('binds no file the confirm answered nothing for', async () => {
    confirm.mockResolvedValueOnce({ success: true } as never);
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() => result.current.add([pdf()]));
    await flush();
    expect(result.current.items[0].state).toBe('failed');
    expect(result.current.ready).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'Uploading receipt.pdf failed',
      new Error('Not confirmed'),
    );
  });

  it('is uploading while any file is, with its progress, and starts a retry from nothing', async () => {
    let finish!: (answer: unknown) => void;
    mockUpload.mockImplementationOnce((_uri, _url, options) => {
      options.onProgress({ bytesSent: 1, totalBytes: 2 });
      return new Promise((done) => (finish = done));
    });
    const { result } = await renderHook(() => useAttachments(presign));

    await act(() =>
      result.current.add([pdf({ name: 'a.pdf' }), pdf({ name: 'b.pdf' })]),
    );
    await flush();
    expect(result.current.items.map(({ state }) => state)).toEqual([
      'uploading',
      'done',
    ]);
    expect(result.current.items[0].percent).toBe(50);
    expect(result.current.uploading).toBe(true);
    expect(result.current.full).toBe(false);

    jest.spyOn(console, 'warn').mockImplementation();
    await act(() => finish({ status: 500, body: '', headers: {} }));
    await flush();
    expect(result.current.items[0].state).toBe('failed');
    expect(result.current.uploading).toBe(false);

    mockUpload.mockImplementationOnce(() => new Promise(() => {}));
    await act(() => result.current.retry(result.current.items[0].key));
    await flush();
    expect(result.current.items[0]).toMatchObject({
      state: 'uploading',
      percent: 0,
    });
  });

  it('retries nothing for a key it doesn’t hold', async () => {
    const { result } = await renderHook(() => useAttachments(presign));
    await act(() => result.current.add([pdf()]));
    await flush();
    presign.mockClear();

    await act(() => result.current.retry('file-99'));
    await flush();
    expect(presign).not.toHaveBeenCalled();
  });

  it('removes a file and clears them all', async () => {
    const { result } = await renderHook(() => useAttachments(presign));
    await act(() => result.current.add([pdf(), pdf({ name: 'b.pdf' })]));
    await flush();

    await act(() => result.current.remove(result.current.items[0].key));
    expect(result.current.items.map((item) => item.name)).toEqual(['b.pdf']);
    await act(() => result.current.clear());
    expect(result.current.items).toEqual([]);
  });
});

describe('the opening’s skipped files', () => {
  it('reaches the ticket the create opened, and no other', async () => {
    leaveOpeningSkipped('t1', ['invoice.heic']);
    expect(
      (await renderHook(() => useOpeningSkipped('t1'))).result.current,
    ).toEqual(['invoice.heic']);
    expect(
      (await renderHook(() => useOpeningSkipped('t2'))).result.current,
    ).toEqual([]);
  });
});
