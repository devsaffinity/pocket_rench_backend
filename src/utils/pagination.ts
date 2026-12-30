export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export function toPage<T>(items: T[], total: number, page: number, limit: number): Page<T> {
  return { items, page, limit, total, hasMore: page * limit < total };
}

export const skipFor = (page: number, limit: number) => (page - 1) * limit;
