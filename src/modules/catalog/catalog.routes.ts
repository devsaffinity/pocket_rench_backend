import { z } from 'zod';
import { createRouter } from '../../core/router';
import { CATALOG_TYPES } from './catalog.model';
import { listCatalog, serializeCatalogItem } from './catalog.service';

const r = createRouter('/catalog', 'Catalog');

r.get('/', {
  summary: 'All master data in one call (cities, trades, specialties, brands, certifications, skills)',
  handler: async () => {
    const entries = await Promise.all(
      CATALOG_TYPES.map(async (type) => [type, (await listCatalog(type)).map(serializeCatalogItem)] as const),
    );
    return Object.fromEntries(entries);
  },
});

r.get('/:type', {
  summary: 'Master data of one type',
  params: z.object({ type: z.enum(CATALOG_TYPES) }),
  query: z.object({ q: z.string().optional() }),
  handler: async ({ params, query }) => {
    let items = await listCatalog(params.type);
    if (query.q) {
      const q = query.q.toLowerCase();
      items = items.filter((i) => i.name.toLowerCase().includes(q));
    }
    return items.map(serializeCatalogItem);
  },
});

export default r;
