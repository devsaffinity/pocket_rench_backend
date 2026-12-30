import { Types } from 'mongoose';
import { z } from 'zod';
import { ApiError } from '../../utils/errors';
import { slugify } from '../../utils/validation';
import { CatalogItem, type CatalogType, type ICatalogItem } from '../catalog/catalog.model';
import { clearCatalogCache } from '../catalog/catalog.service';
import { MechanicProfile } from '../mechanics/mechanic.model';
import { Certification } from '../mechanics/verification.model';
import { SupportRequest } from '../requests/request.model';
import { User } from '../users/user.model';
import { createAdminRouter } from './core/admin-router';
import { recordAudit } from './core/audit';
import { filterValue, listQuery, listResponse, pageInMemory, iso } from './core/list';
import { refreshAllListings } from './core/listings';
import { AdminReason } from './core/reasons.model';

/** Admin catalog slug → stored catalog type. `reasons` lives in its own collection. */
const CATALOGS: Record<string, CatalogType | 'reason'> = {
  trades: 'trade',
  specialties: 'specialty',
  'vehicle-makes': 'brand',
  certifications: 'certification',
  skills: 'skill',
  cities: 'city',
  reasons: 'reason',
};

function catalogType(slug: string) {
  const t = CATALOGS[slug];
  if (!t) throw ApiError.notFound('That catalog doesn’t exist.', 'UNKNOWN_CATALOG');
  return t;
}

// ─── Usage counts (how many records point at each item) ───────

async function usageCounts(type: CatalogType): Promise<Map<string, number>> {
  const add = (m: Map<string, number>, rows: { _id: unknown; n: number }[]) => {
    for (const r of rows) if (r._id) m.set(String(r._id), (m.get(String(r._id)) ?? 0) + r.n);
  };
  const counts = new Map<string, number>();
  const group = (field: string) => [{ $group: { _id: `$${field}`, n: { $sum: 1 } } }];
  switch (type) {
    case 'trade':
      add(counts, await MechanicProfile.aggregate(group('trade')));
      break;
    case 'specialty':
      add(counts, await MechanicProfile.aggregate([{ $unwind: '$specialties' }, ...group('specialties')]));
      add(counts, await SupportRequest.aggregate(group('category')));
      break;
    case 'brand':
      add(counts, await MechanicProfile.aggregate([{ $unwind: '$brands' }, ...group('brands.brand')]));
      add(counts, await SupportRequest.aggregate(group('vehicle.make')));
      break;
    case 'certification':
      add(counts, await Certification.aggregate(group('slug')));
      break;
    case 'skill':
      add(counts, await MechanicProfile.aggregate([{ $unwind: '$skills' }, ...group('skills')]));
      break;
    case 'city':
      add(counts, await User.aggregate(group('cityId')));
      add(counts, await MechanicProfile.aggregate(group('cityId')));
      break;
  }
  return counts;
}

function serializeItem(item: ICatalogItem, usage: number, specialtyNames: Map<string, string>) {
  const base = { id: item.type === 'city' ? String(item._id) : item.slug, active: item.isActive, usageCount: usage };
  switch (item.type) {
    case 'city':
      return {
        ...base,
        name: item.name,
        state: item.meta?.state ?? '',
        latitude: item.location?.coordinates[1] ?? 0,
        longitude: item.location?.coordinates[0] ?? 0,
      };
    case 'specialty':
      return { ...base, name: item.name, icon: item.meta?.icon ?? '', order: item.sortOrder };
    case 'brand':
      return { ...base, name: item.name, logoUrl: null, countryFlag: item.meta?.country ?? '', order: item.sortOrder, models: [] };
    case 'certification':
      return {
        ...base,
        name: item.name,
        issuingBody: item.meta?.issuingBody ?? '',
        requiresDocument: item.meta?.requiresDocument ?? true,
        hasExpiry: item.meta?.hasExpiry ?? false,
      };
    case 'skill':
      return {
        ...base,
        name: item.name,
        specialtyId: item.meta?.specialty ?? '',
        specialtyName: specialtyNames.get(item.meta?.specialty ?? '') ?? '',
      };
    default:
      return { ...base, name: item.name };
  }
}

async function findItem(type: CatalogType, id: string) {
  const filter = type === 'city' ? (Types.ObjectId.isValid(id) ? { _id: id } : { slug: id }) : { slug: id };
  const item = await CatalogItem.findOne({ type, ...filter });
  if (!item) throw ApiError.notFound('Item not found.', 'ITEM_NOT_FOUND');
  return item;
}

async function specialtyNameMap() {
  const rows = await CatalogItem.find({ type: 'specialty' }, { slug: 1, name: 1 }).lean();
  return new Map(rows.map((r) => [r.slug, r.name]));
}

const itemBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  active: z.boolean().optional(),
  // cities
  state: z.string().trim().max(40).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  // specialties / makes
  icon: z.string().trim().max(60).optional(),
  order: z.number().int().min(0).max(10_000).optional(),
  countryFlag: z.string().trim().max(10).optional(),
  // certifications
  issuingBody: z.string().trim().max(120).optional(),
  requiresDocument: z.boolean().optional(),
  hasExpiry: z.boolean().optional(),
  // skills
  specialtyId: z.string().trim().max(80).optional(),
  // reasons
  category: z.string().trim().max(60).optional(),
  description: z.string().trim().max(300).optional(),
});
type ItemBody = z.output<typeof itemBody>;

function applyBody(item: ICatalogItem & { set?: unknown }, body: ItemBody) {
  if (body.name !== undefined) item.name = body.name;
  if (body.active !== undefined) item.isActive = body.active;
  if (body.order !== undefined) item.sortOrder = body.order;
  const meta = { ...(item.meta ?? {}) };
  if (body.state !== undefined) meta.state = body.state;
  if (body.icon !== undefined) meta.icon = body.icon;
  if (body.countryFlag !== undefined) meta.country = body.countryFlag;
  if (body.issuingBody !== undefined) meta.issuingBody = body.issuingBody;
  if (body.requiresDocument !== undefined) meta.requiresDocument = body.requiresDocument;
  if (body.hasExpiry !== undefined) meta.hasExpiry = body.hasExpiry;
  if (body.specialtyId !== undefined) meta.specialty = body.specialtyId;
  item.meta = meta;
  if (item.type === 'city' && body.latitude !== undefined && body.longitude !== undefined)
    item.location = { type: 'Point', coordinates: [body.longitude, body.latitude] };
}

const r = createAdminRouter('/master-data');

// Write-in certifications (typed by mechanics, not in the catalog yet).
r.get('/certifications/write-ins', {
  permission: ['master_data.view', 'master_data.certifications'],
  handler: async () => {
    const rows = await Certification.aggregate<{
      _id: string;
      occurrences: number;
      first: { mechanicId: Types.ObjectId; submittedAt: Date; _id: Types.ObjectId };
    }>([
      { $match: { $or: [{ slug: null }, { slug: { $exists: false } }] } },
      { $sort: { submittedAt: 1 } },
      { $group: { _id: { $toLower: '$name' }, name: { $first: '$name' }, occurrences: { $sum: 1 }, first: { $first: '$$ROOT' } } },
      { $sort: { occurrences: -1 } },
      { $limit: 200 },
    ]);
    const users = new Map(
      (await User.find({ _id: { $in: rows.map((x) => x.first.mechanicId) } }, { fullName: 1 }).lean()).map((u) => [String(u._id), u.fullName]),
    );
    return rows.map((x) => ({
      id: String(x.first._id),
      typedName: (x as unknown as { name: string }).name,
      issuingBodyHint: '',
      submittedByMechanicId: String(x.first.mechanicId),
      submittedByMechanicName: users.get(String(x.first.mechanicId)) ?? 'Mechanic',
      occurrencesCount: x.occurrences,
      submittedAt: iso(x.first.submittedAt)!,
    }));
  },
});

async function writeInGroup(writeInId: string) {
  const sample = await Certification.findById(writeInId).lean();
  if (!sample || sample.slug) throw ApiError.notFound('Write-in not found.', 'WRITE_IN_NOT_FOUND');
  const rx = new RegExp(`^${sample.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  return { sample, filter: { name: rx, $or: [{ slug: null }, { slug: { $exists: false } }] } };
}

r.post('/certifications/write-ins/:writeInId/promote', {
  permission: ['master_data.edit', 'master_data.certifications'],
  params: z.object({ writeInId: z.string() }),
  body: z.object({
    name: z.string().trim().min(2).max(80),
    issuingBody: z.string().trim().max(120).default(''),
    requiresDocument: z.boolean().default(true),
    hasExpiry: z.boolean().default(false),
  }),
  handler: async ({ req, params, body }) => {
    const { filter } = await writeInGroup(params.writeInId);
    const slug = slugify(body.name);
    if (await CatalogItem.exists({ type: 'certification', slug }))
      throw ApiError.conflict('A certification with this name already exists. Merge into it instead.', 'DUPLICATE');
    await CatalogItem.create({
      type: 'certification',
      name: body.name,
      slug,
      meta: { issuingBody: body.issuingBody, requiresDocument: body.requiresDocument, hasExpiry: body.hasExpiry },
    });
    const res = await Certification.updateMany(filter, { slug, name: body.name });
    clearCatalogCache();
    await recordAudit(req, {
      action: 'catalog.write_in_promoted',
      targetType: 'catalog',
      targetId: `certifications:${slug}`,
      targetLabel: body.name,
      after: { ...body, linkedCertifications: res.modifiedCount },
    });
    return { ok: true, linked: res.modifiedCount };
  },
});

r.post('/certifications/write-ins/:writeInId/merge', {
  permission: ['master_data.edit', 'master_data.certifications'],
  params: z.object({ writeInId: z.string() }),
  body: z.object({ targetCertificationId: z.string().min(1) }),
  handler: async ({ req, params, body }) => {
    const { sample, filter } = await writeInGroup(params.writeInId);
    const target = await findItem('certification', body.targetCertificationId);
    const res = await Certification.updateMany(filter, { slug: target.slug, name: target.name });
    await recordAudit(req, {
      action: 'catalog.write_in_merged',
      targetType: 'catalog',
      targetId: `certifications:${target.slug}`,
      targetLabel: target.name,
      before: { typedName: sample.name },
      after: { mergedInto: target.name, linkedCertifications: res.modifiedCount },
    });
    return { ok: true, linked: res.modifiedCount };
  },
});

r.get('/:catalog', {
  permission: ['master_data.view', 'users.view', 'mechanics.view'],
  params: z.object({ catalog: z.string() }),
  query: listQuery,
  handler: async ({ params, query }) => {
    const type = catalogType(params.catalog);
    const active = filterValue(query, 'active');
    const q = query.q?.toLowerCase();
    if (type === 'reason') {
      const category = filterValue(query, 'category');
      const rows = await AdminReason.find({
        ...(category ? { category } : {}),
        ...(active ? { active: active === 'true' } : {}),
      })
        .sort({ category: 1, sortOrder: 1 })
        .lean();
      const items = rows
        .filter((x) => !q || x.label.toLowerCase().includes(q) || x.description.toLowerCase().includes(q))
        .map((x) => ({ id: x._id, category: x.category, label: x.label, description: x.description, active: x.active, usageCount: 0 }));
      const page = pageInMemory(items, query, 'label:asc');
      return listResponse(page.data, page.total, query);
    }
    const [rows, usage, specialties] = await Promise.all([
      CatalogItem.find({ type, ...(active ? { isActive: active === 'true' } : {}) }).sort({ sortOrder: 1, name: 1 }).lean(),
      usageCounts(type),
      specialtyNameMap(),
    ]);
    const items = rows
      .filter((x) => !q || x.name.toLowerCase().includes(q) || x.slug.includes(q) || (x.meta?.state ?? '').toLowerCase().includes(q))
      .map((x) => serializeItem(x, usage.get(type === 'city' ? String(x._id) : x.slug) ?? 0, specialties));
    const page = pageInMemory(items as Record<string, unknown>[], { ...query, pageSize: Math.max(query.pageSize, 100) }, query.sort || 'name:asc');
    return listResponse(page.data, page.total, { page: query.page, pageSize: Math.max(query.pageSize, 100) });
  },
});

r.post('/:catalog', {
  permission: ['master_data.edit', 'master_data.certifications'],
  params: z.object({ catalog: z.string() }),
  body: itemBody,
  status: 201,
  handler: async ({ req, params, body }) => {
    const type = catalogType(params.catalog);
    if (type !== 'certification' && !req.admin!.permissions.includes('master_data.edit'))
      throw ApiError.forbidden('You can only edit certifications.');
    if (type === 'reason') {
      if (!body.label || !body.category) throw ApiError.badRequest('Enter a label and category.', 'VALIDATION_ERROR');
      const id = `rsn_${new Types.ObjectId().toHexString().slice(-8)}`;
      const doc = await AdminReason.create({ _id: id, category: body.category, label: body.label, description: body.description ?? '', active: body.active ?? true, sortOrder: 999 });
      await recordAudit(req, { action: 'catalog.created', targetType: 'catalog', targetId: `reasons:${id}`, targetLabel: doc.label, after: { ...body } });
      return { id, category: doc.category, label: doc.label, description: doc.description, active: doc.active, usageCount: 0 };
    }
    if (!body.name) throw ApiError.badRequest('Enter a name.', 'VALIDATION_ERROR');
    if (type === 'city' && (body.latitude === undefined || body.longitude === undefined || !body.state))
      throw ApiError.badRequest('Cities need a state, latitude and longitude.', 'VALIDATION_ERROR');
    const slug = slugify(type === 'city' ? `${body.name}-${body.state}` : body.name);
    if (await CatalogItem.exists({ type, slug })) throw ApiError.conflict('An item with this name already exists.', 'DUPLICATE');
    const item = new CatalogItem({ type, slug, name: body.name, sortOrder: body.order ?? 999 });
    applyBody(item, body);
    await item.save();
    clearCatalogCache();
    await recordAudit(req, {
      action: 'catalog.created',
      targetType: 'catalog',
      targetId: `${params.catalog}:${slug}`,
      targetLabel: item.name,
      after: { ...body },
    });
    return serializeItem(item.toObject(), 0, await specialtyNameMap());
  },
});

r.post('/:catalog/reorder', {
  permission: 'master_data.edit',
  params: z.object({ catalog: z.string() }),
  body: z.object({ orderedIds: z.array(z.string()).min(1).max(1000) }),
  handler: async ({ req, params, body }) => {
    const type = catalogType(params.catalog);
    if (type !== 'specialty' && type !== 'brand') throw ApiError.badRequest('This catalog has no manual order.', 'NOT_ORDERABLE');
    await CatalogItem.bulkWrite(
      body.orderedIds.map((slug, i) => ({ updateOne: { filter: { type, slug }, update: { sortOrder: i } } })),
    );
    clearCatalogCache();
    await recordAudit(req, { action: 'catalog.reordered', targetType: 'catalog', targetId: params.catalog, targetLabel: params.catalog });
    return { ok: true };
  },
});

r.patch('/:catalog/:id', {
  permission: ['master_data.edit', 'master_data.certifications'],
  params: z.object({ catalog: z.string(), id: z.string() }),
  body: itemBody,
  handler: async ({ req, params, body }) => {
    const type = catalogType(params.catalog);
    if (type !== 'certification' && !req.admin!.permissions.includes('master_data.edit'))
      throw ApiError.forbidden('You can only edit certifications.');
    if (type === 'reason') {
      const doc = await AdminReason.findById(params.id);
      if (!doc) throw ApiError.notFound('Item not found.', 'ITEM_NOT_FOUND');
      const before = doc.toObject();
      if (body.label !== undefined) doc.label = body.label;
      if (body.description !== undefined) doc.description = body.description;
      if (body.category !== undefined) doc.category = body.category;
      if (body.active !== undefined) doc.active = body.active;
      await doc.save();
      await recordAudit(req, { action: 'catalog.updated', targetType: 'catalog', targetId: `reasons:${doc._id}`, targetLabel: doc.label, before: before as never, after: doc.toObject() as never });
      return { id: doc._id, category: doc.category, label: doc.label, description: doc.description, active: doc.active, usageCount: 0 };
    }
    const item = await findItem(type, params.id);
    const before = item.toObject();
    applyBody(item, body);
    await item.save();
    clearCatalogCache();
    // A city's coordinates feed every mechanic's search location.
    if (type === 'city') await refreshAllListings();
    await recordAudit(req, {
      action: body.active === undefined ? 'catalog.updated' : body.active ? 'catalog.activated' : 'catalog.deactivated',
      targetType: 'catalog',
      targetId: `${params.catalog}:${params.id}`,
      targetLabel: item.name,
      before: { name: before.name, active: before.isActive, meta: before.meta },
      after: { name: item.name, active: item.isActive, meta: item.meta },
    });
    const usage = await usageCounts(type);
    return serializeItem(item.toObject(), usage.get(type === 'city' ? String(item._id) : item.slug) ?? 0, await specialtyNameMap());
  },
});

r.delete('/:catalog/:id', {
  permission: 'master_data.edit',
  params: z.object({ catalog: z.string(), id: z.string() }),
  handler: async ({ req, params }) => {
    const type = catalogType(params.catalog);
    if (type === 'reason') {
      const doc = await AdminReason.findByIdAndDelete(params.id);
      if (!doc) throw ApiError.notFound('Item not found.', 'ITEM_NOT_FOUND');
      await recordAudit(req, { action: 'catalog.deleted', targetType: 'catalog', targetId: `reasons:${params.id}`, targetLabel: doc.label });
      return { ok: true };
    }
    const item = await findItem(type, params.id);
    const usage = (await usageCounts(type)).get(type === 'city' ? String(item._id) : item.slug) ?? 0;
    if (usage > 0)
      throw ApiError.badRequest(`This item is used ${usage} time(s). Switch it off or merge it instead.`, 'ITEM_IN_USE');
    await item.deleteOne();
    clearCatalogCache();
    await recordAudit(req, { action: 'catalog.deleted', targetType: 'catalog', targetId: `${params.catalog}:${params.id}`, targetLabel: item.name });
    return { ok: true };
  },
});

/** Moves every reference from a duplicate item to the target, then deletes the duplicate. */
r.post('/:catalog/:id/merge', {
  permission: 'master_data.edit',
  params: z.object({ catalog: z.string(), id: z.string() }),
  body: z.object({ targetId: z.string().min(1) }),
  handler: async ({ req, params, body }) => {
    const type = catalogType(params.catalog);
    if (type === 'reason' || type === 'city') throw ApiError.badRequest('This catalog can’t be merged.', 'NOT_MERGEABLE');
    if (params.id === body.targetId) throw ApiError.badRequest('Choose a different item to merge into.', 'SAME_ITEM');
    const source = await findItem(type, params.id);
    const target = await findItem(type, body.targetId);
    const from = source.slug;
    const to = target.slug;
    switch (type) {
      case 'trade':
        await MechanicProfile.updateMany({ trade: from }, { trade: to });
        break;
      case 'specialty':
        await MechanicProfile.updateMany({ specialties: from }, [
          { $set: { specialties: { $setUnion: [{ $setDifference: ['$specialties', [from]] }, [to]] } } },
        ]);
        await MechanicProfile.updateMany({ primarySpecialty: from }, { primarySpecialty: to });
        await MechanicProfile.updateMany({ secondarySpecialty: from }, { secondarySpecialty: to });
        await SupportRequest.updateMany({ category: from }, { category: to });
        await CatalogItem.updateMany({ type: 'skill', 'meta.specialty': from }, { 'meta.specialty': to });
        break;
      case 'brand':
        await MechanicProfile.updateMany({ 'brands.brand': from }, { $set: { 'brands.$[b].brand': to } }, { arrayFilters: [{ 'b.brand': from }] });
        await SupportRequest.updateMany({ 'vehicle.make': from }, { 'vehicle.make': to });
        break;
      case 'certification':
        await Certification.updateMany({ slug: from }, { slug: to, name: target.name });
        break;
      case 'skill':
        await MechanicProfile.updateMany({ skills: from }, [
          { $set: { skills: { $setUnion: [{ $setDifference: ['$skills', [from]] }, [to]] } } },
        ]);
        break;
    }
    await source.deleteOne();
    clearCatalogCache();
    await refreshAllListings();
    await recordAudit(req, {
      action: 'catalog.merged',
      targetType: 'catalog',
      targetId: `${params.catalog}:${to}`,
      targetLabel: target.name,
      before: { source: source.name },
      after: { mergedInto: target.name },
    });
    return { ok: true };
  },
});

export default r;
