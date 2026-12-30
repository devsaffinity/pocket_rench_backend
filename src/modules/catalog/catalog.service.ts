import type { Types } from 'mongoose';
import { ApiError } from '../../utils/errors';
import { CatalogItem, type CatalogType, type ICatalogItem } from './catalog.model';

const TTL_MS = 60_000;
const cache = new Map<CatalogType, { at: number; items: ICatalogItem[] }>();

export async function listCatalog(type: CatalogType): Promise<ICatalogItem[]> {
  const hit = cache.get(type);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.items;
  const items = await CatalogItem.find({ type, isActive: true }).sort({ sortOrder: 1, name: 1 }).lean();
  cache.set(type, { at: Date.now(), items });
  return items;
}

export function clearCatalogCache() {
  cache.clear();
}

export async function catalogNameMap(type: CatalogType): Promise<Map<string, string>> {
  return new Map((await listCatalog(type)).map((i) => [i.slug, i.name]));
}

/** Throws 422 if any slug is not an active catalog item of this type. Returns the slugs de-duplicated. */
export async function assertSlugs(type: CatalogType, slugs: string[], field: string = type): Promise<string[]> {
  const unique = [...new Set(slugs)];
  if (!unique.length) return unique;
  const known = new Set((await listCatalog(type)).map((i) => i.slug));
  const unknown = unique.filter((s) => !known.has(s));
  if (unknown.length) throw ApiError.unprocessable(`Unknown ${field}: ${unknown.join(', ')}`, 'UNKNOWN_CATALOG_ITEM');
  return unique;
}

export async function getCity(id: Types.ObjectId | string | undefined | null): Promise<ICatalogItem | null> {
  if (!id) return null;
  const cities = await listCatalog('city');
  return cities.find((c) => String(c._id) === String(id)) ?? null;
}

export async function requireCity(id: string): Promise<ICatalogItem> {
  const city = await getCity(id);
  if (!city) throw ApiError.unprocessable('Unknown city', 'UNKNOWN_CITY');
  return city;
}

export const cityLabel = (city: ICatalogItem | null) =>
  city ? (city.meta?.state ? `${city.name}, ${city.meta.state}` : city.name) : null;

export function serializeCatalogItem(item: ICatalogItem) {
  return {
    id: String(item._id),
    slug: item.slug,
    name: item.name,
    ...(item.type === 'city'
      ? {
          state: item.meta?.state ?? null,
          label: cityLabel(item),
          lat: item.location?.coordinates[1] ?? null,
          lng: item.location?.coordinates[0] ?? null,
        }
      : {}),
    ...(item.meta?.icon ? { icon: item.meta.icon } : {}),
  };
}
