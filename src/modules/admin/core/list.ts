import { z } from 'zod';
import { escapeRegex } from '../../../utils/validation';

/** Common list query: `?page=1&pageSize=25&sort=createdAt:desc&q=...` plus free-form filters. */
export const listQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
    sort: z.string().max(60).optional(),
    q: z.string().trim().max(200).optional(),
  })
  .catchall(z.union([z.string(), z.array(z.string())]));

export type ListQuery = z.output<typeof listQuery>;

export interface ListMeta {
  page: number;
  pageSize: number;
  total: number;
}

export function listResponse<T, E extends object = object>(
  data: T[],
  total: number,
  q: Pick<ListQuery, 'page' | 'pageSize'>,
  extra?: E,
) {
  return { data, meta: { page: q.page, pageSize: q.pageSize, total } as ListMeta, ...(extra ?? ({} as E)) };
}

/** `field:dir` → Mongo sort, restricted to an allow-list that maps UI keys to DB paths. */
export function mongoSort(
  sort: string | undefined,
  allowed: Record<string, string>,
  fallback: Record<string, 1 | -1> = { createdAt: -1 },
): Record<string, 1 | -1> {
  if (!sort) return fallback;
  const [field, dir] = sort.split(':');
  const path = field ? allowed[field] : undefined;
  if (!path) return fallback;
  return { [path]: dir === 'asc' ? 1 : -1, _id: dir === 'asc' ? 1 : -1 };
}

export const skip = (q: Pick<ListQuery, 'page' | 'pageSize'>) => (q.page - 1) * q.pageSize;

export const searchRegex = (q?: string) => (q ? new RegExp(escapeRegex(q), 'i') : undefined);

/** Reads a filter that may arrive once (`?status=a`) or repeated (`?status=a&status=b`). */
export function filterValues(q: ListQuery, key: string): string[] {
  const v = q[key];
  if (v === undefined || v === '') return [];
  const arr = Array.isArray(v) ? v : String(v).split(',');
  return arr.map((s) => s.trim()).filter(Boolean);
}

export function filterValue(q: ListQuery, key: string): string | undefined {
  return filterValues(q, key)[0];
}

/** Sorts and pages an already-built array (used where rows are computed, not stored). */
export function pageInMemory<T>(
  rows: T[],
  q: { page: number; pageSize: number; sort?: string },
  defaultSort = 'createdAt:desc',
) {
  const [field, dir] = (q.sort || defaultSort).split(':');
  const sign = dir === 'asc' ? 1 : -1;
  if (field) {
    rows.sort((a, b) => {
      const va = (a as Record<string, unknown>)[field];
      const vb = (b as Record<string, unknown>)[field];
      if (va === vb) return 0;
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      return (va < vb ? -1 : 1) * sign;
    });
  }
  const start = (q.page - 1) * q.pageSize;
  return { data: rows.slice(start, start + q.pageSize), total: rows.length };
}

export const iso = (d?: Date | string | null) => (d ? new Date(d).toISOString() : null);

export function dateRange(q: ListQuery, field = 'createdAt') {
  const from = filterValue(q, 'from');
  const to = filterValue(q, 'to');
  if (!from && !to) return {};
  const range: Record<string, Date> = {};
  if (from && !Number.isNaN(Date.parse(from))) range.$gte = new Date(from);
  if (to && !Number.isNaN(Date.parse(to))) {
    const end = new Date(to);
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) end.setUTCHours(23, 59, 59, 999);
    range.$lte = end;
  }
  return Object.keys(range).length ? { [field]: range } : {};
}
