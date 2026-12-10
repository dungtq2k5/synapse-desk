import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Class names joined, with a later Tailwind class winning over an earlier one
 * that sets the same property.
 *
 * @example cn('px-4 text-sm', isLarge && 'text-base') // 'px-4 text-base' when large
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
