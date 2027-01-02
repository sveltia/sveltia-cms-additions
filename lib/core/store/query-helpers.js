/**
 * Small helpers the storage modules share to build their queries and read what they return.
 * @import { DeleteResult, Expression, ExpressionBuilder } from 'kysely';
 * @import { InsertResult, UpdateResult } from 'kysely';
 */

/**
 * Read the count a `COUNT(*) AS count` query returned, which some drivers give as a string or a
 * bigint.
 * @param {{ count?: string | number | bigint } | undefined} row Row.
 * @returns {number} Count, `0` without a row.
 */
export const toCount = (row) => Number(row?.count ?? 0);

/**
 * Read a number a query may return as `NULL`, e.g. the `MIN()` of no rows.
 * @param {unknown} value Value.
 * @returns {number | null} Number, or `null`.
 */
export const toNullableNumber = (value) => (value == null ? null : Number(value));

/**
 * Read a grouped `COUNT(*) AS count` query as entries, e.g. to build a `Map` or an object.
 * @template {string} K
 * @param {({ count: string | number | bigint } & Record<K, string>)[]} rows Rows.
 * @param {K} column Column the rows were grouped by.
 * @returns {[string, number][]} Counts by the column’s value.
 */
export const toCountEntries = (rows, column) => rows.map((row) => [row[column], Number(row.count)]);

/**
 * Count the rows an insertion, an update or a deletion changed.
 * @param {InsertResult | UpdateResult | DeleteResult} result Result.
 * @returns {number} Number of rows.
 */
export const changedCount = (result) => {
  if ('numInsertedOrUpdatedRows' in result) {
    return Number(result.numInsertedOrUpdatedRows ?? 0);
  }

  return Number('numUpdatedRows' in result ? result.numUpdatedRows : result.numDeletedRows);
};

/**
 * Check whether an insertion, an update or a deletion changed any row.
 * @param {InsertResult | UpdateResult | DeleteResult} result Result.
 * @returns {boolean} Result.
 */
export const changed = (result) => changedCount(result) > 0;

/**
 * Check whether a query finds any row.
 * @param {{ executeTakeFirst: () => Promise<unknown> }} query Query.
 * @returns {Promise<boolean>} Result.
 */
export const hasRow = async (query) => !!(await query.executeTakeFirst());

/**
 * Set columns of an upsert to the values of the row that couldn’t be inserted (`excluded`).
 * @param {ExpressionBuilder<any, any>} eb Expression builder of the conflict.
 * @param {string[]} columns Column names.
 * @returns {Record<string, Expression<any>>} Values to set, by column.
 */
export const excludedSet = (eb, columns) =>
  Object.fromEntries(columns.map((column) => [column, eb.ref(`excluded.${column}`)]));

/**
 * Most values bound to one statement, below the 100 a Durable Object’s SQLite storage takes, so the
 * statements on longer lists are split into chunks or do without them.
 */
export const MAX_BOUND_VALUES = 90;

/**
 * Split a list into chunks.
 * @template T
 * @param {T[]} items Items.
 * @param {number} size Most items in a chunk.
 * @returns {T[][]} Chunks.
 */
export const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
