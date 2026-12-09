/**
 * Byte counts in words, apart from billing so a page that only formats a size
 * doesn't ship billing's money and grants.
 */

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

/** Bytes in gigabytes, one decimal at most: `gb(5 * 1024 ** 3)` is "5 GB". */
export const gb = (bytes: number) => `${Number((bytes / GIB).toFixed(1))} GB`;
/** Bytes in megabytes, one decimal at most: `mb(25 * 1024 ** 2)` is "25 MB". */
export const mb = (bytes: number) => `${Number((bytes / MIB).toFixed(1))} MB`;
