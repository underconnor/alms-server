import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../errors.js';

// A process-local continuation holds no LMS data, never authorizes a read and
// is intentionally invalid after a restart. No snapshot storage is needed.
export const cursorPattern = /^[1-9]\d{0,6}\.[A-Za-z0-9_-]{43}$/;
export const pageArgs = { limit: z.number().int().min(1).max(200).default(50), cursor: z.string().regex(cursorPattern).optional() };
export const pageExpired = () => new AppError(409, 'MCP_CURSOR_STALE', '목록이 바뀌었습니다. 첫 페이지부터 다시 조회해 주세요.');

export function createPager(key = randomBytes(32)) {
  return function page<T>(items: readonly T[], identity: (item: T) => unknown, scope: readonly unknown[],
    limit: number, cursor: string | undefined, sourceComplete: boolean) {
    const offset = cursor ? Number(cursor.split('.')[0]) : 0;
    let collection: string | undefined;
    const mac = (at: number) => {
      collection ??= createHash('sha256').update(JSON.stringify(items.map(identity))).digest('base64url');
      return createHmac('sha256', key).update(JSON.stringify([1, scope, collection, at])).digest('base64url');
    };
    if (cursor) {
      const tag = cursor.split('.')[1]!;
      if (offset >= items.length || !timingSafeEqual(Buffer.from(tag), Buffer.from(mac(offset)))) throw pageExpired();
    }
    const data = items.slice(offset, offset + limit), next = offset + data.length, hasMore = next < items.length;
    return { data, offset, meta: { limit, returnedCount: data.length, hasMore, truncated: hasMore,
      complete: hasMore ? false : sourceComplete ? true : null,
      ...(hasMore ? { nextCursor: `${next}.${mac(next)}` } : {}) } };
  };
}
