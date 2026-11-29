import { CircleAlertIcon } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

/**
 * A side-panel section that couldn't load: a destructive alert naming what, and
 * Try again. The AI tab's sections and History use it.
 *
 * @example <Failed title="Couldn’t load the history" onRetry={refetch} />
 */
export function Failed({
  title,
  onRetry,
}: {
  title: string;
  onRetry: () => void;
}) {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon aria-hidden />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-2">
        Something went wrong on our side.
        <Button variant="outline" size="xs" onClick={onRetry}>
          Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}
