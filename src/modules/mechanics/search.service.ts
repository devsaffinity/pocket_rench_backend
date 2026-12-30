import { Schema, Types, model, type PipelineStage } from 'mongoose';
import { mediaUrl } from '../../services/storage';
import { ApiError } from '../../utils/errors';
import { toPage, skipFor } from '../../utils/pagination';
import { escapeRegex } from '../../utils/validation';
import { catalogNameMap, getCity } from '../catalog/catalog.service';
import { getSettings } from '../system/settings.service';
import { User } from '../users/user.model';
import { isServiceKindBookable } from './listing';
import { MechanicProfile, type IMechanicProfile } from './mechanic.model';
import { Offer, offerDiscountCents, offerStatus } from './offer.model';
import { bestOfferFor, isNewCustomer, offerBadge, serializeOffer } from './pricing.service';
import { Service } from './service.model';
import { Certification } from './verification.model';

const METERS_PER_MILE = 1609.344;

export const EXPERIENCE_FILTERS = ['any', '1-5', '5-10', '10+'] as const;
export const SORTS = ['relevant', 'newest', 'nearest'] as const;

export interface SearchFilters {
  q?: string;
  specialties?: string[];
  nearMe?: boolean;
  lat?: number;
  lng?: number;
  radiusMiles?: number;
  experience?: (typeof EXPERIENCE_FILTERS)[number];
  minPriceCents?: number;
  maxPriceCents?: number;
  sort?: (typeof SORTS)[number];
}

async function originFor(filters: SearchFilters, viewerId?: string): Promise<[number, number] | null> {
  if (filters.lat !== undefined && filters.lng !== undefined) return [filters.lng, filters.lat];
  if (!viewerId) return null;
  const viewer = await User.findById(viewerId).select('cityId').lean();
  const city = await getCity(viewer?.cityId);
  return (city?.location?.coordinates as [number, number] | undefined) ?? null;
}

/** "Suggested Mechanics" / Explore with filters. Only verified, active mechanics are ever returned. */
export async function searchMechanics(filters: SearchFilters, page: number, limit: number, viewerId?: string) {
  const match: Record<string, unknown> = { isListed: true };
  if (viewerId) match.userId = { $ne: new Types.ObjectId(viewerId) };
  if (filters.specialties?.length) match.specialties = { $in: filters.specialties };
  if (filters.q?.trim()) match.searchText = { $regex: escapeRegex(filters.q.trim().toLowerCase()) };
  if (filters.experience && filters.experience !== 'any') {
    match.yearsExperience =
      filters.experience === '1-5' ? { $gte: 1, $lte: 5 } : filters.experience === '5-10' ? { $gte: 5, $lte: 10 } : { $gte: 10 };
  }
  if (filters.minPriceCents !== undefined || filters.maxPriceCents !== undefined) {
    match.startingPriceCents = {
      ...(filters.minPriceCents !== undefined ? { $gte: filters.minPriceCents } : {}),
      ...(filters.maxPriceCents !== undefined ? { $lte: filters.maxPriceCents } : {}),
    };
  }

  const sort = filters.sort ?? 'relevant';
  const needsGeo = filters.nearMe || sort === 'nearest';
  const pipeline: PipelineStage[] = [];

  if (needsGeo) {
    const origin = await originFor(filters, viewerId);
    if (!origin)
      throw ApiError.unprocessable('Set your city (or share your location) to search near you', 'LOCATION_REQUIRED');
    pipeline.push({
      $geoNear: {
        near: { type: 'Point', coordinates: origin },
        distanceField: 'distanceMeters',
        spherical: true,
        query: match,
        ...(filters.nearMe
          ? { maxDistance: (filters.radiusMiles ?? (await getSettings()).marketplace.nearMeRadiusMiles) * METERS_PER_MILE }
          : {}),
      },
    });
  } else {
    pipeline.push({ $match: match });
  }

  if (sort === 'newest') pipeline.push({ $sort: { verifiedAt: -1, _id: -1 } });
  else if (sort === 'relevant')
    pipeline.push({ $sort: { featured: -1, 'stats.avgRating': -1, 'stats.requestsHelped': -1, verifiedAt: -1, _id: -1 } });

  pipeline.push({
    $facet: {
      items: [{ $skip: skipFor(page, limit) }, { $limit: limit }],
      total: [{ $count: 'count' }],
    },
  });

  const [result] = await MechanicProfile.aggregate<{
    items: (IMechanicProfile & { distanceMeters?: number })[];
    total: { count: number }[];
  }>(pipeline);
  const items = await serializeCards(result?.items ?? []);
  return toPage(items, result?.total[0]?.count ?? 0, page, limit);
}

async function serializeCards(profiles: (IMechanicProfile & { distanceMeters?: number })[]) {
  if (!profiles.length) return [];
  const specialties = await catalogNameMap('specialty');
  const now = new Date();
  const offers = await Offer.find({
    mechanicId: { $in: profiles.map((p) => p.userId) },
    isActive: true,
    type: { $in: ['percent', 'fixed'] },
    startsAt: { $lte: now },
    $or: [{ endsAt: null }, { endsAt: { $gt: now } }],
  }).lean();
  const offerByMechanic = new Map<string, (typeof offers)[number]>();
  for (const o of offers) {
    if (offerStatus(o, now) !== 'active') continue;
    const key = String(o.mechanicId);
    const current = offerByMechanic.get(key);
    if (!current || offerDiscountCents(o, 10_000) > offerDiscountCents(current, 10_000)) offerByMechanic.set(key, o);
  }

  return profiles.map((p) => {
    const offer = offerByMechanic.get(String(p.userId));
    const primary = p.primarySpecialty ? specialties.get(p.primarySpecialty) : undefined;
    return {
      id: String(p.userId),
      name: p.displayName,
      avatarUrl: mediaUrl(p.avatarKey),
      verified: p.verificationStatus === 'verified',
      headline: primary ? `${primary} Specialist` : null,
      yearsExperience: p.yearsExperience ?? null,
      city: p.cityLabel ?? null,
      tags: p.specialties.slice(0, 2).map((s) => specialties.get(s) ?? s),
      startingPriceCents: p.startingPriceCents ?? null,
      offer: offer ? { id: String(offer._id), title: offer.title, badge: offerBadge(offer) } : null,
      rating: { average: p.stats.avgRating, count: p.stats.ratingCount, helpful: p.stats.helpfulCount },
      requestsHelped: p.stats.requestsHelped,
      distanceMiles: p.distanceMeters !== undefined ? Math.round((p.distanceMeters / METERS_PER_MILE) * 10) / 10 : null,
    };
  });
}

/** Full public profile ("King Tom" screen) with prices this viewer would pay. */
export async function getPublicProfile(mechanicUserId: string, viewerId?: string) {
  const profile = await MechanicProfile.findOne({ userId: mechanicUserId }).lean();
  if (!profile || (!profile.isListed && viewerId !== mechanicUserId)) throw ApiError.notFound('Mechanic not found');

  const [services, certs, settings, specialties, brands, skills, trades] = await Promise.all([
    Service.find({ mechanicId: mechanicUserId, isActive: true, showOnProfile: true }).sort({ sortOrder: 1 }).lean(),
    Certification.find({ mechanicId: mechanicUserId, status: 'verified' }).lean(),
    getSettings(),
    catalogNameMap('specialty'),
    catalogNameMap('brand'),
    catalogNameMap('skill'),
    catalogNameMap('trade'),
  ]);
  const newCustomer = await isNewCustomer(viewerId, mechanicUserId);

  const pricedServices = await Promise.all(
    services.map(async (s) => {
      const best = await bestOfferFor(s, viewerId, { newCustomer });
      return {
        id: String(s._id),
        kind: s.kind,
        name: s.name,
        description: s.description ?? null,
        priceCents: s.priceCents,
        discountedPriceCents: best ? s.priceCents - best.discountCents : null,
        offer: best ? { id: String(best.offer._id), title: best.offer.title, badge: offerBadge(best.offer) } : null,
        replyWithinHours: s.replyWithinHours,
        bookable: isServiceKindBookable(s.kind, settings),
      };
    }),
  );

  const now = new Date();
  const offers = (
    await Offer.find({ mechanicId: mechanicUserId, isActive: true, type: { $in: ['percent', 'fixed'] } }).lean()
  )
    .filter((o) => offerStatus(o, now) === 'active' && (o.audience === 'everyone' || newCustomer))
    .map(serializeOffer);

  const primary = profile.primarySpecialty ? specialties.get(profile.primarySpecialty) : undefined;
  return {
    id: String(profile.userId),
    name: profile.displayName,
    avatarUrl: mediaUrl(profile.avatarKey),
    verified: profile.verificationStatus === 'verified',
    title: profile.trade ? (trades.get(profile.trade) ?? null) : null,
    headline: primary ? `${primary} Specialist` : null,
    workshopName: profile.workshopName ?? null,
    city: profile.cityLabel ?? null,
    yearsExperience: profile.yearsExperience ?? null,
    about: profile.bio ?? null,
    specialties: profile.specialties.map((s) => ({ slug: s, name: specialties.get(s) ?? s })),
    primarySpecialty: profile.primarySpecialty ?? null,
    secondarySpecialty: profile.secondarySpecialty ?? null,
    brands: profile.brands.map((b) => ({
      slug: b.brand,
      name: brands.get(b.brand) ?? b.brand,
      areas: b.areas.map((a) => specialties.get(a) ?? a),
    })),
    skills: profile.skills.map((s) => skills.get(s) ?? s),
    certifications: certs.map((c) => c.name),
    services: pricedServices,
    offers,
    activity: {
      requestsHelped: profile.stats.requestsHelped,
      helpfulRatings: profile.stats.helpfulCount,
      avgRating: profile.stats.avgRating,
      ratingCount: profile.stats.ratingCount,
    },
  };
}

// ─── Saved searches ("electrical issues near me") ──────────────

interface ISavedSearch {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  name: string;
  filters: SearchFilters;
  createdAt: Date;
}
const savedSearchSchema = new Schema<ISavedSearch>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    filters: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true },
);
export const SavedSearch = model<ISavedSearch>('SavedSearch', savedSearchSchema);

const serializeSaved = (s: ISavedSearch) => ({ id: String(s._id), name: s.name, filters: s.filters, createdAt: s.createdAt });

export async function listSavedSearches(userId: string) {
  return (await SavedSearch.find({ userId }).sort({ createdAt: -1 }).lean()).map(serializeSaved);
}

export async function createSavedSearch(userId: string, name: string, filters: SearchFilters) {
  if ((await SavedSearch.countDocuments({ userId })) >= 20)
    throw ApiError.unprocessable('You can save up to 20 searches');
  const saved = await SavedSearch.create({ userId, name, filters });
  return serializeSaved(saved.toObject());
}

export async function deleteSavedSearch(userId: string, id: string) {
  const res = await SavedSearch.deleteOne({ _id: id, userId });
  if (!res.deletedCount) throw ApiError.notFound('Saved search not found');
  return { deleted: true };
}
