import {
  ticketsControllerListV1,
  useTicketsControllerGetByNumberV1,
  type TicketResponseDto,
  type TicketResponseDtoStatus,
  type TicketsControllerListV1SortBy,
} from '@synapsedesk/api-client';
import { relativeTime, STATUS_LABEL } from '@synapsedesk/client-logic';
import {
  keepPreviousData,
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { router } from 'expo-router';
import {
  ArrowRightIcon,
  ArrowUpDownIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  FileTextIcon,
  InboxIcon,
  MessageCircleIcon,
  PlusIcon,
  SearchIcon,
  SearchXIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  View,
} from 'react-native';
import { UnreadCount } from '@/components/ask/ask-view';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Sheet, SheetAction, SheetOption } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { LIST_PAGE } from '@/lib/tickets';
import { SourceLabel, StatusBadge } from './badges';

const SEARCH_DELAY_MS = 300;

/** "#1042" or "1042": a request number to go to, as the web reads it. */
const NUMBER = /^#?(\d{1,9})$/;

/** Each column the list sorts by, as design 02's phone Sort names it. */
export const SORT_LABEL: Record<TicketsControllerListV1SortBy, string> = {
  updatedAt: 'Last updated',
  createdAt: 'Created',
  resolvedAt: 'Resolved',
  priority: 'Priority',
  status: 'Status',
  ticketNumber: 'Ticket number',
};

type Status = NonNullable<TicketResponseDtoStatus>;
type Filters = { searchTerm?: string; status?: Status };

/**
 * An end user's requests, as the web's phone list: every ticket they raised,
 * newest activity first. "New request" asks a question or (with
 * `ticket.create`) opens a ticket. Search narrows it, and a number finds that
 * request; Status filters it and Sort orders it, each in a sheet. Scrolling
 * to the end loads the next page; pulling down starts again from the first.
 */
export function RequestList() {
  const auth = useAuth();
  const openTicket =
    auth.state.status === 'signed-in' &&
    auth.state.me.permissionCodes.includes('ticket.create');
  const [typed, setTyped] = useState('');
  const [filters, setFilters] = useState<Filters>({});
  const [sortBy, setSortBy] =
    useState<TicketsControllerListV1SortBy>('updatedAt');
  const [wanted, setWanted] = useState(1);
  const [sheet, setSheet] = useState<'new' | 'status' | 'sort' | null>(null);
  const number = NUMBER.exec(typed.trim())?.[1];

  const queryClient = useQueryClient();
  // Under the tickets' own key, so whatever makes a ticket's lists stale reads this one again.
  const listKey = ['/api/v1/tickets', 'pages', { sortBy, ...filters }];
  const list = useInfiniteQuery({
    queryKey: listKey,
    queryFn: async ({ pageParam, signal }) => {
      const answer = await ticketsControllerListV1(
        { ...LIST_PAGE, page: pageParam, sortBy, ...filters },
        { signal },
      );
      if (!answer.data) throw new Error('No requests');
      return answer.data;
    },
    initialPageParam: 1,
    getNextPageParam: (last, _pages, page) =>
      page < last.meta.totalPages ? page + 1 : undefined,
    placeholderData: keepPreviousData,
  });
  const pages = list.data?.pages;
  const loaded = pages?.length ?? 0;
  // A request that moved down between two loads is on both pages; it's shown once.
  const items = pages && [
    ...new Map(
      pages.flatMap((page) => page.items).map((item) => [item.id, item]),
    ).values(),
  ];
  const total = pages?.at(-1)?.meta.totalItems ?? 0;
  const filtered = Object.values(filters).some((value) => value !== undefined);

  const change = (next: Filters) => {
    setFilters(next);
    setWanted(1);
  };

  // A page is asked for here, not as the scroll ends: a reread (a change on the
  // socket) drops a page on its way, and the scroll's end isn't told twice.
  const { fetchNextPage } = list;
  const loadNext =
    loaded > 0 &&
    loaded < wanted &&
    list.hasNextPage &&
    !list.isFetching &&
    !list.isFetchNextPageError;
  useEffect(() => {
    if (loadNext) void fetchNextPage();
  }, [loadNext, fetchNextPage]);

  const refresh = () => {
    setWanted(1);
    queryClient.setQueryData<InfiniteData<unknown, number>>(
      listKey,
      (data) =>
        data && {
          pages: data.pages.slice(0, 1),
          pageParams: data.pageParams.slice(0, 1),
        },
    );
    void list.refetch();
  };

  // The search is sent once typing pauses; a number is found, not searched.
  useEffect(() => {
    const timer = setTimeout(() => {
      const text = typed.trim();
      const searchTerm = NUMBER.test(text) ? undefined : text || undefined;
      if (searchTerm !== filters.searchTerm) change({ ...filters, searchTerm });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed, filters]);

  const go = (choose: () => void) => {
    setSheet(null);
    choose();
  };

  const header = (
    <View className="gap-3 pb-4">
      <View className="flex-row items-center gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text
            role="heading"
            className="text-2xl font-semibold tracking-tight"
          >
            My requests
          </Text>
          <Text
            accessibilityLiveRegion="polite"
            className="text-sm text-muted-foreground"
          >
            {pages &&
              `${total} ${total === 1 ? 'request' : 'requests'}${filtered ? ' match' : ''}`}
          </Text>
        </View>
        <Button testID="new-request" size="sm" onPress={() => setSheet('new')}>
          <Icon as={PlusIcon} className="size-4" />
          <Text>New request</Text>
          <Icon as={ChevronDownIcon} className="size-4" />
        </Button>
      </View>
      <View className="gap-1">
        <View className="justify-center">
          <Input
            testID="search-requests"
            accessibilityLabel="Search requests"
            placeholder="Search requests"
            returnKeyType="search"
            value={typed}
            onChangeText={setTyped}
            className="pl-9"
          />
          <View className="absolute left-3" pointerEvents="none">
            <Icon as={SearchIcon} className="size-4 text-muted-foreground" />
          </View>
        </View>
        {number && <FindByNumber number={Number(number)} />}
      </View>
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          testID="status-filter"
          variant="outline"
          size="sm"
          accessibilityLabel={`Status: ${filters.status ? STATUS_LABEL[filters.status] : 'All'}`}
          onPress={() => setSheet('status')}
        >
          <Text className="text-muted-foreground">Status:</Text>
          <Text>{filters.status ? STATUS_LABEL[filters.status] : 'All'}</Text>
          <Icon
            as={ChevronDownIcon}
            className="size-3.5 text-muted-foreground"
          />
        </Button>
        <Button
          testID="sort"
          variant="outline"
          size="sm"
          accessibilityLabel={`Sort: ${SORT_LABEL[sortBy]}`}
          onPress={() => setSheet('sort')}
        >
          <Icon as={ArrowUpDownIcon} className="size-3.5" />
          <Icon
            as={ChevronDownIcon}
            className="size-3.5 text-muted-foreground"
          />
        </Button>
      </View>
    </View>
  );

  const empty =
    list.isError && !pages ? (
      <Alert variant="destructive" icon={CircleAlertIcon}>
        <AlertTitle>Couldn’t load your requests</AlertTitle>
        <AlertDescription>
          Something went wrong on our side. Try again in a moment.
        </AlertDescription>
        <Button
          variant="outline"
          size="sm"
          className="mt-2 self-start"
          onPress={() => void list.refetch()}
        >
          <Text>Try again</Text>
        </Button>
      </Alert>
    ) : !pages ? (
      <ActivityIndicator accessibilityLabel="Loading requests" />
    ) : filtered ? (
      <Empty
        icon={SearchXIcon}
        title="No requests match"
        description="Try another search, or clear the filters."
        action={
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              setTyped('');
              change({});
            }}
          >
            <Text>Clear filters</Text>
          </Button>
        }
      />
    ) : (
      <Empty
        icon={InboxIcon}
        title="No requests yet"
        description="Ask a question and the answer appears here, with any replies from the support team."
        action={
          <View className="flex-row flex-wrap justify-center gap-2">
            <Button size="sm" onPress={() => router.navigate('/')}>
              <Icon as={MessageCircleIcon} className="size-4" />
              <Text>Ask a question</Text>
            </Button>
            {openTicket && (
              <Button
                variant="outline"
                size="sm"
                onPress={() => router.push('/new-ticket')}
              >
                <Icon as={FileTextIcon} className="size-4" />
                <Text>Open a ticket</Text>
              </Button>
            )}
          </View>
        }
      />
    );

  return (
    <>
      <FlatList
        testID="request-list"
        data={items ?? []}
        keyExtractor={(ticket) => ticket.id}
        renderItem={({ item }) => <RequestCard ticket={item} />}
        ItemSeparatorComponent={() => <View className="h-2" />}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        ListFooterComponent={
          list.isFetchNextPageError && !list.isFetchingNextPage ? (
            <View className="items-center gap-2 py-4">
              <Text
                role="alert"
                accessibilityLiveRegion="polite"
                className="text-center text-sm text-destructive"
              >
                Couldn’t load more requests. Try again in a moment.
              </Text>
              <Button
                variant="outline"
                size="sm"
                onPress={() => void fetchNextPage()}
              >
                <Text>Try again</Text>
              </Button>
            </View>
          ) : list.hasNextPage ? (
            <ActivityIndicator className="py-4" />
          ) : undefined
        }
        contentContainerClassName="px-4 py-6"
        keyboardShouldPersistTaps="handled"
        onEndReached={() => {
          if (!list.isPlaceholderData) setWanted(loaded + 1);
        }}
        refreshControl={
          <RefreshControl
            refreshing={list.isRefetching && !list.isPlaceholderData}
            onRefresh={refresh}
          />
        }
      />
      <Sheet
        title="New request"
        open={sheet === 'new'}
        onClose={() => setSheet(null)}
      >
        <SheetAction
          role="link"
          icon={MessageCircleIcon}
          label="Ask a question"
          onPress={() => go(() => router.navigate('/'))}
        />
        {openTicket && (
          <SheetAction
            role="link"
            icon={FileTextIcon}
            label="Open a ticket"
            onPress={() => go(() => router.push('/new-ticket'))}
          />
        )}
      </Sheet>
      <Sheet
        title="Status"
        open={sheet === 'status'}
        onClose={() => setSheet(null)}
      >
        <SheetOption
          label="All"
          checked={!filters.status}
          onPress={() => go(() => change({ ...filters, status: undefined }))}
        />
        {(Object.keys(STATUS_LABEL) as Status[]).map((status) => (
          <SheetOption
            key={status}
            label={STATUS_LABEL[status]}
            checked={filters.status === status}
            onPress={() => go(() => change({ ...filters, status }))}
          />
        ))}
      </Sheet>
      <Sheet
        title="Sort"
        open={sheet === 'sort'}
        onClose={() => setSheet(null)}
      >
        {(Object.keys(SORT_LABEL) as TicketsControllerListV1SortBy[]).map(
          (column) => (
            <SheetOption
              key={column}
              label={SORT_LABEL[column]}
              checked={sortBy === column}
              onPress={() =>
                go(() => {
                  setSortBy(column);
                  setWanted(1);
                })
              }
            />
          ),
        )}
      </Sheet>
    </>
  );
}

/**
 * Under the search box, for "#1042" or "1042": "Go to #1042" with its title,
 * or that there's no such request.
 */
function FindByNumber({ number }: { number: number }) {
  const found = useTicketsControllerGetByNumberV1(number, {
    query: { retry: false, staleTime: 30_000 },
  });
  const ticket = found.data?.data;
  if (ticket) {
    return (
      <Pressable
        testID="go-to-request"
        role="link"
        accessibilityLabel={`Go to #${ticket.ticketNumber}, ${ticket.title}`}
        onPress={() => router.push(`/tickets/${ticket.id}`)}
        className="flex-row items-center gap-2 rounded-md bg-accent px-2 py-2"
      >
        <Icon as={ArrowRightIcon} className="size-4 text-accent-foreground" />
        <Text className="font-medium text-accent-foreground">
          {`Go to #${ticket.ticketNumber}`}
        </Text>
        <Text
          numberOfLines={1}
          className="min-w-0 flex-1 text-muted-foreground"
        >
          {ticket.title}
        </Text>
      </Pressable>
    );
  }
  return (
    <Text
      accessibilityLiveRegion="polite"
      className="px-3 py-2 text-sm text-muted-foreground"
    >
      {found.isError ? `No ticket #${number}` : ''}
    </Text>
  );
}

/**
 * One request: its number, status and unread count, its title, how it started
 * and when it last changed. The whole card opens it.
 */
function RequestCard({ ticket }: { ticket: TicketResponseDto }) {
  const unread = ticket.unreadCount;
  return (
    <Pressable
      role="link"
      testID={`request-${ticket.ticketNumber}`}
      accessibilityLabel={`#${ticket.ticketNumber} ${ticket.title}${
        unread
          ? `, ${unread} unread ${unread === 1 ? 'message' : 'messages'}`
          : ''
      }`}
      onPress={() => router.push(`/tickets/${ticket.id}`)}
      className="gap-2 rounded-lg border border-border p-3 active:bg-accent"
    >
      <View className="flex-row items-center gap-2">
        <Text className="font-mono text-sm text-muted-foreground">
          #{ticket.ticketNumber}
        </Text>
        <StatusBadge status={ticket.status} />
        {unread > 0 && (
          <View className="ml-auto">
            <UnreadCount count={unread} />
          </View>
        )}
      </View>
      <Text className="font-medium">{ticket.title}</Text>
      <View className="flex-row items-center gap-2">
        <SourceLabel source={ticket.source} />
        <Text className="text-sm text-muted-foreground">
          {relativeTime(ticket.updatedAt)}
        </Text>
      </View>
    </Pressable>
  );
}

function Empty({
  icon,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  action: ReactNode;
}) {
  return (
    <View className="items-center gap-2 rounded-lg border border-dashed border-border px-6 py-12">
      <Icon as={icon} className="size-6 text-muted-foreground" />
      <Text className="text-center font-medium">{title}</Text>
      <Text className="text-center text-sm text-muted-foreground">
        {description}
      </Text>
      <View className="pt-2">{action}</View>
    </View>
  );
}
