/** k6's console: `@types/k6` leaves it to the DOM lib, which k6 isn't. */
declare const console: {
  log: (...data: unknown[]) => void;
  warn: (...data: unknown[]) => void;
};
