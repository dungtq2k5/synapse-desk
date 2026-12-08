import type { NotificationType } from '@synapsedesk/contracts';
import {
  ArrowLeftRightIcon,
  CircleDotIcon,
  CreditCardIcon,
  FlagIcon,
  GaugeIcon,
  MessageSquareIcon,
  ReceiptIcon,
  SparklesIcon,
  UserPlusIcon,
  WebhookIcon,
  type LucideIcon,
} from 'lucide-react';

/** Each notification type's icon, beside the labels `NOTIFICATION_TYPE_DISPLAY` holds. */
export const NOTIFICATION_ICONS: Record<NotificationType, LucideIcon> = {
  'ticket.assigned': UserPlusIcon,
  'ticket.reassigned': ArrowLeftRightIcon,
  'ticket.escalated': FlagIcon,
  'ticket.status_changed': CircleDotIcon,
  'ticket.message_created': MessageSquareIcon,
  'quota.threshold': SparklesIcon,
  'limit.threshold': GaugeIcon,
  'billing.payment_failed': CreditCardIcon,
  'billing.plan_changed': ReceiptIcon,
  'webhook.endpoint_disabled': WebhookIcon,
};
