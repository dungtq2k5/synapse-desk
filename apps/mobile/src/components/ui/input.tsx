import { cn } from '@/lib/utils';
import { TextInput } from 'react-native';

type InputProps = React.ComponentProps<typeof TextInput> & {
  /** The field has an error: a destructive border, read as invalid. */
  invalid?: boolean;
};

/**
 * A text field with the web's input look: the input border, the background
 * (tinted in dark), and a destructive border when `invalid`.
 *
 * @example <Input invalid={Boolean(error)} value={email} onChangeText={setEmail} />
 */
function Input({ className, invalid, ...props }: InputProps) {
  return (
    <TextInput
      className={cn(
        'h-11 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 font-sans text-base text-foreground placeholder:text-muted-foreground dark:bg-input/30',
        invalid && 'border-destructive',
        props.editable === false && 'opacity-50',
        className,
      )}
      aria-invalid={invalid || undefined}
      {...props}
    />
  );
}

export { Input };
export type { InputProps };
