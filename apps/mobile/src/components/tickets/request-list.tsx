import {
  useTicketsControllerListV1,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
import { keepPreviousData } from '@tanstack/react-query';
import { router } from 'expo-router';
import {
  CircleAlertIcon,
  InboxIcon,
  MessageCircleIcon,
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
import { Text } from '@/components/ui/text';
import { relativeTime } from '@synapsedesk/client-logic';
import { LIST_PAGE } from '@/lib/tickets';
import { SourceLabel, StatusBadge } from './badges';

const SEARCH_DELAY_MS = 300;

/**
 * An end user's requests: every ticket they raised, however it started,
 * newest activity first, as the web's phone list draws them. Searching
 * narrows it; scrolling to the end loads more; pulling down reads it again.
 */
export function RequestList() {
  const [typed, setTyped] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [limit, setLimit] = useState(LIST_PAGE.limit ?? 20);
  const list = useTicketsControllerListV1(
    { ...LIST_PAGE, limit, searchTerm: searchTerm || undefined },
    { query: { placeholderData: keepPreviousData } },
  );
  const page = list.data?.data;
  const total = page?.meta.totalItems ?? 0;

  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchTerm(typed.trim());
      setLimit(LIST_PAGE.limit ?? 20);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const header = (
    <View className="gap-4 pb-4">
      <View className="gap-1">
        <Text role="heading" className="text-2xl font-semibold tracking-tight">
          My requests
        </Text>
        <Text
          accessibilityLiveRegion="polite"
          className="text-sm text-muted-foreground"
        >
          {page &&
            `${total} ${total === 1 ? 'request' : 'requests'}${searchTerm ? ' match' : ''}`}
        </Text>
      </View>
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
    </View>
  );

  const empty =
    list.isError && !page ? (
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
    ) : !page ? (
      <ActivityIndicator accessibilityLabel="Loading requests" />
    ) : searchTerm ? (
      <Empty
        icon={SearchXIcon}
        title="No requests match"
        description="Try another search, or clear it."
        action={
          <Button variant="outline" size="sm" onPress={() => setTyped('')}>
            <Text>Clear search</Text>
          </Button>
        }
      />
    ) : (
      <Empty
        icon={InboxIcon}
        title="No requests yet"
        description="Ask a question and the answer appears here, with any replies from the support team."
        action={
          <Button size="sm" onPress={() => router.navigate('/')}>
            <Icon as={MessageCircleIcon} className="size-4" />
            <Text>Ask a question</Text>
          </Button>
        }
      />
    );

  return (
    <FlatList
      data={page?.items ?? []}
      keyExtractor={(ticket) => ticket.id}
      renderItem={({ item }) => <RequestCard ticket={item} />}
      ItemSeparatorComponent={() => <View className="h-2" />}
      ListHeaderComponent={header}
      ListEmptyComponent={empty}
      ListFooterComponent={
        page && page.items.length < total ? (
          <ActivityIndicator className="py-4" />
        ) : undefined
      }
      contentContainerClassName="px-4 py-6"
      keyboardShouldPersistTaps="handled"
      // ponytail: each scroll refetches one longer page; page by page (an infinite query) when lists get long.
      onEndReached={() => {
        if (page && page.items.length < total && !list.isFetching) {
          setLimit((current) => current + (LIST_PAGE.limit ?? 20));
        }
      }}
      refreshControl={
        <RefreshControl
          refreshing={list.isRefetching && !list.isPlaceholderData}
          onRefresh={() => void list.refetch()}
        />
      }
    />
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
