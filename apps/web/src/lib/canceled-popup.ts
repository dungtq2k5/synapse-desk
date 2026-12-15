/**
 * Whether a popup error means the person closed it or opened another: a change
 * of mind, not a failure to report.
 *
 * @example canceledPopup({ code: 'auth/popup-closed-by-user' }) // true
 */
export function canceledPopup(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    code === 'auth/popup-closed-by-user' ||
    code === 'auth/cancelled-popup-request'
  );
}
