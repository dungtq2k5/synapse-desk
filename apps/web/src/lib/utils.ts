import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** Class names joined, later Tailwind utilities winning over earlier ones. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/**
 * Whether a string is one of a record's keys: a select's value read back as
 * the option it names, with no cast.
 */
export function isKeyOf<K extends string>(
  record: Readonly<Partial<Record<K, unknown>>>,
  key: string,
): key is K {
  return Object.hasOwn(record, key);
}
