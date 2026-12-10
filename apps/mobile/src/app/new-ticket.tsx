import { SafeAreaView } from 'react-native-safe-area-context';
import { AppHeader } from '@/components/shell/app-header';
import { NewTicketForm } from '@/components/tickets/new-ticket-form';

/** A new ticket, from My requests' New request. */
export default function NewTicketScreen() {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <AppHeader
        trail={{ label: 'My requests', href: '/requests' }}
        page="New ticket"
      />
      <NewTicketForm />
    </SafeAreaView>
  );
}
