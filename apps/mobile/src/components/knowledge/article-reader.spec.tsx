import {
  ApiError,
  documentsControllerDownloadV1,
  knowledgeControllerGetArticleV1,
  type KnowledgeArticleDetailResponseDto,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { ArticleReader } from './article-reader';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  documentsControllerDownloadV1: jest.fn(),
  knowledgeControllerGetArticleV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { navigate: jest.fn(), back: jest.fn(), canGoBack: () => true },
}));
jest.mock('@/lib/realtime', () => ({
  useRealtime: () => ({ socket: null, ready: false, lost: false }),
}));

/** The original, as `File.downloadFileAsync` leaves it in the folder. */
const mockSaved = {
  name: 'f81c.pdf',
  extension: '.pdf',
  rename: jest.fn(),
  canPreview: jest.fn(),
  preview: jest.fn(),
};
const mockDownload = jest.fn();
jest.mock('expo-file-system', () => ({
  Paths: { cache: 'cache' },
  Directory: class {
    create() {
      return undefined;
    }
  },
  File: class {
    static downloadFileAsync(...args: unknown[]): unknown {
      return mockDownload(...args);
    }
    exists = false;
    delete() {
      return undefined;
    }
  },
}));

const get = jest.mocked(knowledgeControllerGetArticleV1);
const download = jest.mocked(documentsControllerDownloadV1);

/** Page `page` of 3, its blocks numbered from `first`, the passage at `cited`. */
const page = (
  current: number,
  blocks: { chunkIndex: number; pageNumber: number | null; text: string }[],
  passageIndex: number | null = null,
): { data: KnowledgeArticleDetailResponseDto } => ({
  data: {
    article: {
      id: 'd1',
      title: 'Remote Work Policy.pdf',
      updatedAt: '2026-10-02T09:00:00Z',
      chunkCount: 60,
    },
    blocks: blocks.map(({ text, ...block }) => ({
      ...block,
      contentText: text,
    })),
    meta: {
      currentPage: current,
      totalPages: 3,
      itemsPerPage: 20,
      itemCount: blocks.length,
      totalItems: 60,
    },
    hasUnindexedPages: false,
    passageIndex,
  },
});

const flush = () => act(() => new Promise((done) => setTimeout(done, 0)));

let queryClient: QueryClient;
afterEach(() => queryClient.clear());

async function renderReader(passage?: string) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  await render(
    <QueryClientProvider client={queryClient}>
      <ArticleReader articleId="d1" passage={passage} />
    </QueryClientProvider>,
  );
  await flush();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSaved.name = 'f81c.pdf';
});

describe('ArticleReader', () => {
  it('opens at the page holding the passage, marks it, and names the pages', async () => {
    get.mockResolvedValue(
      page(
        2,
        [
          { chunkIndex: 20, pageNumber: 3, text: 'Equipment covers a desk.' },
          { chunkIndex: 21, pageNumber: 4, text: 'The allowance resets.' },
          {
            chunkIndex: 22,
            pageNumber: 4,
            text: 'Claims go through Expenses.',
          },
        ],
        1,
      ) as never,
    );
    await renderReader('c21');

    expect(get).toHaveBeenCalledWith(
      'd1',
      { limit: 20, passage: 'c21' },
      expect.anything(),
    );
    expect(screen.getByText('Updated Oct 2, 2026')).toBeOnTheScreen();
    expect(screen.getByText('Page 3')).toBeOnTheScreen();
    // One marker for page 4, though two blocks are on it.
    expect(screen.getAllByText('Page 4')).toHaveLength(1);
    expect(screen.getByLabelText('Cited passage')).toHaveTextContent(
      /The allowance resets\./,
    );
    expect(screen.getByTestId('cited')).toHaveTextContent(/^Cited passage/);
  });

  it('scrolls to the passage and moves the screen reader there once laid out', async () => {
    get.mockResolvedValue(
      page(2, [{ chunkIndex: 20, pageNumber: 3, text: 'Cited.' }], 0) as never,
    );
    const focus = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent');
    await renderReader('c20');

    await fireEvent(screen.getByTestId('cited'), 'layout', {
      nativeEvent: { layout: { y: 300 } },
    });
    expect(focus).not.toHaveBeenCalled();
    await fireEvent(screen.getByTestId('blocks'), 'layout', {
      nativeEvent: { layout: { y: 200 } },
    });
    // Once, though the list is laid out again.
    await fireEvent(screen.getByTestId('blocks'), 'layout', {
      nativeEvent: { layout: { y: 210 } },
    });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith(expect.anything(), 'focus');
  });

  it('loads earlier and later passages, saying how many', async () => {
    get.mockImplementation(
      (_id, params) =>
        Promise.resolve(
          params && 'page' in params && params.page === 1
            ? page(1, [{ chunkIndex: 0, pageNumber: 1, text: 'First.' }])
            : params && 'page' in params && params.page === 3
              ? page(3, [{ chunkIndex: 40, pageNumber: 9, text: 'Last.' }])
              : page(
                  2,
                  [{ chunkIndex: 20, pageNumber: 5, text: 'Middle.' }],
                  0,
                ),
        ) as never,
    );
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await renderReader('c20');

    await fireEvent.press(screen.getByText('Show earlier passages'));
    await flush();
    expect(get).toHaveBeenCalledWith(
      'd1',
      { page: 1, limit: 20 },
      expect.anything(),
    );
    expect(screen.getByText('First.')).toBeOnTheScreen();
    expect(announce).toHaveBeenCalledWith('1 more passages loaded');
    // At the start, the button goes.
    expect(screen.queryByText('Show earlier passages')).toBeNull();

    await fireEvent.press(screen.getByText('Show later passages'));
    await flush();
    expect(screen.getByText('Last.')).toBeOnTheScreen();
    expect(screen.queryByText('Show later passages')).toBeNull();
  });

  it('says when some pages couldn’t be read', async () => {
    const answer = page(1, [{ chunkIndex: 0, pageNumber: 1, text: 'A.' }]);
    answer.data.hasUnindexedPages = true;
    get.mockResolvedValue(answer as never);
    await renderReader();
    expect(screen.getByText('Some pages couldn’t be read')).toBeOnTheScreen();
  });

  it('says an article that’s gone or not the reader’s isn’t available', async () => {
    get.mockRejectedValue(new ApiError(404, null));
    await renderReader();
    expect(screen.getByText('This article isn’t available')).toBeOnTheScreen();
  });

  it('says it couldn’t load, and tries again', async () => {
    get.mockRejectedValueOnce(new Error('offline'));
    get.mockResolvedValue(
      page(1, [{ chunkIndex: 0, pageNumber: 1, text: 'Back.' }]) as never,
    );
    await renderReader();
    expect(screen.getByText('Couldn’t load the article')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Try again'));
    await flush();
    expect(screen.getByText('Back.')).toBeOnTheScreen();
  });

  describe('Download original', () => {
    beforeEach(() => {
      get.mockResolvedValue(
        page(1, [{ chunkIndex: 0, pageNumber: 1, text: 'A.' }]) as never,
      );
      download.mockResolvedValue({
        data: { downloadUrl: 'https://storage.test/d1', expiresAt: '' },
      } as never);
      mockDownload.mockResolvedValue(mockSaved);
    });

    it('saves it under the article’s name and opens it in its app', async () => {
      mockSaved.canPreview.mockResolvedValue(true);
      await renderReader();
      await act(() => fireEvent.press(screen.getByTestId('download-original')));

      expect(download).toHaveBeenCalledWith('d1');
      expect(mockDownload).toHaveBeenCalledWith(
        'https://storage.test/d1',
        expect.anything(),
        { idempotent: true },
      );
      expect(mockSaved.rename).toHaveBeenCalledWith('Remote Work Policy.pdf');
      expect(mockSaved.preview).toHaveBeenCalledWith();
    });

    it('keeps the extension for a title without one', async () => {
      const answer = page(1, [{ chunkIndex: 0, pageNumber: 1, text: 'A.' }]);
      answer.data.article.title = 'Expenses FAQ';
      get.mockResolvedValue(answer as never);
      mockSaved.canPreview.mockResolvedValue(true);
      await renderReader();
      await act(() => fireEvent.press(screen.getByTestId('download-original')));
      expect(mockSaved.rename).toHaveBeenCalledWith('Expenses FAQ.pdf');
    });

    it('offers any app that opens files when none opens its type', async () => {
      mockSaved.canPreview.mockResolvedValue(false);
      await renderReader();
      await act(() => fireEvent.press(screen.getByTestId('download-original')));
      expect(mockSaved.preview).toHaveBeenCalledWith({ mimeType: '*/*' });
    });

    it('says why it didn’t, in one line, and is ready again', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation();
      download.mockRejectedValue(new ApiError(404, null));
      await renderReader();
      await act(() => fireEvent.press(screen.getByTestId('download-original')));

      expect(
        screen.getByText(
          'Couldn’t download the original. Try again in a moment.',
        ),
      ).toHaveProp('role', 'alert');
      expect(screen.getByTestId('download-original')).toBeEnabled();
      expect(warn).toHaveBeenCalled();
    });
  });
});
