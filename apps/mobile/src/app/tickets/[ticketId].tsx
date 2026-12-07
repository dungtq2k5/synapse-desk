import { useLocalSearchParams } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { TicketView } from '@/components/ticket/ticket-view';

/** One request's thread, live. */
export default function TicketScreen() {
  const { ticketId } = useLocalSearchParams<{ ticketId: string }>();
  return (
    <SafeAreaView className="flex-1 bg-background">
      <TicketView ticketId={ticketId} />
    </SafeAreaView>
  );
}
