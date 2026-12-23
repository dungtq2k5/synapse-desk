import type { Logger } from '@nestjs/common';
import { formatErrorMsg } from '@synapsedesk/nest-common';

/**
 * A page of rows, mapped. A row `map` refuses (it holds a value retired from
 * its enum) is left out and logged as an error naming its id and the value, so
 * one old row never fails the page.
 *
 * @example mapKnownRows(rows, toNotificationResponse, this.logger, 'notification')
 */
export function mapKnownRows<Row extends { id: string }, T>(
  rows: Row[],
  map: (row: Row) => T,
  logger: Logger,
  what: string,
): T[] {
  return rows.flatMap((row) => {
    try {
      return [map(row)];
    } catch (error) {
      logger.error(`Left out ${what} ${row.id}: ${formatErrorMsg(error)}`);
      return [];
    }
  });
}
