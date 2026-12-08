import { File, Paths } from 'expo-file-system';

/**
 * A small value kept on the phone, as one file in the app's documents
 * folder. Read synchronously, so a value that decides the first frame (the
 * theme) is known before it draws.
 *
 * @example readStored('theme') // 'dark', or null when never saved
 */
export function readStored(name: string): string | null {
  const file = new File(Paths.document, name);
  return file.exists ? file.textSync() : null;
}

/**
 * Keeps `value` under `name`, replacing what was there.
 *
 * @throws Error from the file system when the write fails.
 * @example writeStored('theme', 'dark');
 */
export function writeStored(name: string, value: string): void {
  const file = new File(Paths.document, name);
  if (!file.exists) file.create();
  file.writeSync(value);
}
