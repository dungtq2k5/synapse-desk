import type {
  TicketResponseDtoPriority,
  TicketResponseDtoSource,
  TicketResponseDtoStatus,
} from '@synapsedesk/api-client';
import {
  CodeIcon,
  GlobeIcon,
  MailIcon,
  MessageCircleIcon,
} from 'lucide-react-native';
import { View } from 'react-native';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import {
  PRIORITY_LABEL,
  SOURCE_LABEL,
  STATUS_LABEL,
} from '@synapsedesk/client-logic';
import { cn } from '@/lib/utils';

// Whole class names, so Tailwind sees each one.
const STATUS_CLASS: Record<TicketResponseDtoStatus, [string, string]> = {
  NEW: ['bg-status-ticket-new-bg', 'text-status-ticket-new-fg'],
  OPEN: ['bg-status-ticket-open-bg', 'text-status-ticket-open-fg'],
  PENDING_AGENT: [
    'bg-status-ticket-pending_agent-bg',
    'text-status-ticket-pending_agent-fg',
  ],
  ESCALATED: [
    'bg-status-ticket-escalated-bg',
    'text-status-ticket-escalated-fg',
  ],
  RESOLVED: ['bg-status-ticket-resolved-bg', 'text-status-ticket-resolved-fg'],
  CLOSED: ['bg-status-ticket-closed-bg', 'text-status-ticket-closed-fg'],
};

const PRIORITY_CLASS: Record<TicketResponseDtoPriority, [string, string]> = {
  LOW: ['bg-status-priority-low-bg', 'text-status-priority-low-fg'],
  MEDIUM: ['bg-status-priority-medium-bg', 'text-status-priority-medium-fg'],
  HIGH: ['bg-status-priority-high-bg', 'text-status-priority-high-fg'],
  // The only solid badge.
  URGENT: ['bg-status-priority-urgent-bg', 'text-status-priority-urgent-fg'],
};

/** A status, by its label: never color alone. */
export function StatusBadge({ status }: { status: TicketResponseDtoStatus }) {
  const [bg, fg] = STATUS_CLASS[status];
  return (
    <Badge className={bg} textClassName={fg}>
      <Text>{STATUS_LABEL[status]}</Text>
    </Badge>
  );
}

export function PriorityBadge({
  priority,
}: {
  priority: TicketResponseDtoPriority;
}) {
  const [bg, fg] = PRIORITY_CLASS[priority];
  return (
    <Badge className={bg} textClassName={fg}>
      <Text>{PRIORITY_LABEL[priority]}</Text>
    </Badge>
  );
}

const SOURCE_ICON = {
  WEB: GlobeIcon,
  CHAT: MessageCircleIcon,
  EMAIL: MailIcon,
  API: CodeIcon,
} as const;

/**
 * How a request started: an icon and its name. The app shows a person their
 * own requests, so Web reads "Web form", as the web says it to them.
 */
export function SourceLabel({
  source,
  className,
}: {
  source: TicketResponseDtoSource;
  className?: string;
}) {
  return (
    <View className="flex-row items-center gap-1">
      <Icon
        as={SOURCE_ICON[source]}
        className="size-3.5 text-muted-foreground"
      />
      <Text className={cn('text-sm text-muted-foreground', className)}>
        {source === 'WEB' ? 'Web form' : SOURCE_LABEL[source]}
      </Text>
    </View>
  );
}
