import { Types } from 'mongoose';
import { ApiError } from '../../utils/errors';
import { Booking, PAID_BOOKING_STATUSES } from '../bookings/booking.model';
import { getSettings } from '../system/settings.service';
import { isServiceKindBookable, refreshMechanicListing } from './listing';
import { Offer, offerDiscountCents, offerStatus, type IOffer, type OfferType } from './offer.model';
import { DEFAULT_SERVICES, Service, type IService, type ServiceKind } from './service.model';

// ─── Services (Pricing Tiers) ──────────────────────────────────

export async function serializeService(s: IService) {
  const settings = await getSettings();
  return {
    id: String(s._id),
    kind: s.kind,
    name: s.name,
    description: s.description ?? null,
    priceCents: s.priceCents,
    replyWithinHours: s.replyWithinHours,
    isActive: s.isActive,
    showOnProfile: s.showOnProfile,
    /** false for video/on-site until those features launch */
    bookable: isServiceKindBookable(s.kind, settings),
  };
}

export async function listMyServices(mechanicId: string) {
  const services = await Service.find({ mechanicId }).sort({ sortOrder: 1, createdAt: 1 }).lean();
  return Promise.all(services.map(serializeService));
}

export async function createService(
  mechanicId: string,
  input: {
    kind: ServiceKind;
    name?: string;
    description?: string;
    priceCents: number;
    replyWithinHours?: number;
    showOnProfile?: boolean;
  },
) {
  if (input.kind !== 'custom' && (await Service.exists({ mechanicId, kind: input.kind })))
    throw ApiError.conflict('You already have this service, edit it instead', 'SERVICE_EXISTS');
  const def = input.kind === 'custom' ? null : DEFAULT_SERVICES[input.kind];
  const name = input.name ?? def?.name;
  if (!name) throw ApiError.unprocessable('Service name is required');
  const count = await Service.countDocuments({ mechanicId });
  if (count >= 20) throw ApiError.unprocessable('You can have at most 20 services');
  const service = await Service.create({
    mechanicId,
    kind: input.kind,
    name,
    description: input.description ?? def?.description,
    priceCents: input.priceCents,
    replyWithinHours: input.replyWithinHours ?? def?.replyWithinHours ?? 48,
    showOnProfile: input.showOnProfile ?? true,
    sortOrder: count,
  });
  await refreshMechanicListing(mechanicId);
  return serializeService(service.toObject());
}

export async function updateService(
  mechanicId: string,
  serviceId: string,
  input: Partial<{
    name: string;
    description: string;
    priceCents: number;
    replyWithinHours: number;
    isActive: boolean;
    showOnProfile: boolean;
  }>,
) {
  const service = await Service.findOneAndUpdate({ _id: serviceId, mechanicId }, input, { returnDocument: 'after' }).lean();
  if (!service) throw ApiError.notFound('Service not found');
  await refreshMechanicListing(mechanicId);
  return serializeService(service);
}

export async function deleteService(mechanicId: string, serviceId: string) {
  const service = await Service.findOne({ _id: serviceId, mechanicId });
  if (!service) throw ApiError.notFound('Service not found');
  if (service.kind !== 'custom')
    throw ApiError.conflict('Built-in tiers cannot be deleted. Switch them off instead.', 'SERVICE_BUILT_IN');
  const open = await Booking.exists({ serviceId, status: { $in: ['pending_payment', 'awaiting_mechanic', 'active'] } });
  if (open) throw ApiError.conflict('This service has open bookings. Switch it off instead.', 'SERVICE_IN_USE');
  await service.deleteOne();
  await Offer.updateMany({ mechanicId }, { $pull: { serviceIds: service._id } });
  await refreshMechanicListing(mechanicId);
  return { deleted: true };
}

// ─── Offers ────────────────────────────────────────────────────

export function serializeOffer(o: IOffer) {
  return {
    id: String(o._id),
    type: o.type,
    title: o.title,
    percentOff: o.percentOff ?? null,
    amountOffCents: o.amountOffCents ?? null,
    bundle: o.bundle?.quantity ? o.bundle : null,
    serviceIds: o.serviceIds.map(String),
    audience: o.audience,
    usageLimit: o.usageLimit ?? null,
    usedCount: o.usedCount,
    startsAt: o.startsAt,
    endsAt: o.endsAt ?? null,
    status: offerStatus(o),
    badge: offerBadge(o),
  };
}

export const offerBadge = (o: IOffer) =>
  o.type === 'percent'
    ? `${o.percentOff}% off`
    : o.type === 'fixed'
      ? `$${((o.amountOffCents ?? 0) / 100).toFixed(0)} off`
      : 'Bundle';

export async function listMyOffers(mechanicId: string) {
  const offers = await Offer.find({ mechanicId }).sort({ createdAt: -1 }).lean();
  return offers.map(serializeOffer);
}

interface OfferInput {
  type: OfferType;
  title: string;
  percentOff?: number;
  amountOffCents?: number;
  serviceIds: string[];
  audience: 'new_customers' | 'everyone';
  usageLimit?: number | null;
  startsAt?: string;
  endsAt?: string | null;
}

async function validateOffer(mechanicId: string, input: Partial<OfferInput>) {
  if (input.type === 'bundle' && !(await getSettings()).features.bundleOffers)
    throw ApiError.unprocessable('Bundle offers are coming soon', 'FEATURE_NOT_AVAILABLE');
  if (input.type === 'percent' && !input.percentOff) throw ApiError.unprocessable('percentOff is required');
  if (input.type === 'fixed' && !input.amountOffCents) throw ApiError.unprocessable('amountOffCents is required');
  if (input.serviceIds) {
    const owned = await Service.countDocuments({ _id: { $in: input.serviceIds }, mechanicId });
    if (owned !== new Set(input.serviceIds).size) throw ApiError.unprocessable('Unknown service in serviceIds');
  }
  if (input.startsAt && input.endsAt && new Date(input.endsAt) <= new Date(input.startsAt))
    throw ApiError.unprocessable('End date must be after the start date');
}

export async function createOffer(mechanicId: string, input: OfferInput) {
  await validateOffer(mechanicId, input);
  const offer = await Offer.create({
    mechanicId,
    type: input.type,
    title: input.title,
    percentOff: input.type === 'percent' ? input.percentOff : undefined,
    amountOffCents: input.type === 'fixed' ? input.amountOffCents : undefined,
    serviceIds: input.serviceIds,
    audience: input.audience,
    usageLimit: input.usageLimit ?? null,
    startsAt: input.startsAt ? new Date(input.startsAt) : new Date(),
    endsAt: input.endsAt ? new Date(input.endsAt) : null,
  });
  return serializeOffer(offer.toObject());
}

export async function updateOffer(mechanicId: string, offerId: string, input: Partial<OfferInput> & { isActive?: boolean }) {
  const offer = await Offer.findOne({ _id: offerId, mechanicId });
  if (!offer) throw ApiError.notFound('Offer not found');
  await validateOffer(mechanicId, { ...input, type: input.type ?? offer.type });
  if (input.title !== undefined) offer.title = input.title;
  if (input.type !== undefined) offer.type = input.type;
  if (input.percentOff !== undefined) offer.percentOff = input.percentOff;
  if (input.amountOffCents !== undefined) offer.amountOffCents = input.amountOffCents;
  if (input.serviceIds !== undefined) offer.serviceIds = input.serviceIds.map((id) => new Types.ObjectId(id));
  if (input.audience !== undefined) offer.audience = input.audience;
  if (input.usageLimit !== undefined) offer.usageLimit = input.usageLimit;
  if (input.startsAt !== undefined) offer.startsAt = new Date(input.startsAt);
  if (input.endsAt !== undefined) offer.endsAt = input.endsAt ? new Date(input.endsAt) : null;
  if (input.isActive !== undefined) offer.isActive = input.isActive;
  await offer.save();
  return serializeOffer(offer.toObject());
}

export async function deleteOffer(mechanicId: string, offerId: string) {
  const offer = await Offer.findOne({ _id: offerId, mechanicId });
  if (!offer) throw ApiError.notFound('Offer not found');
  if (offer.usedCount > 0) {
    // Keep history for receipts; just end it.
    offer.isActive = false;
    await offer.save();
    return { deleted: false, ended: true };
  }
  await offer.deleteOne();
  return { deleted: true };
}

/** Is this customer new to this mechanic (no paid booking before)? */
export async function isNewCustomer(customerId: string | undefined, mechanicId: string | Types.ObjectId) {
  if (!customerId) return true;
  return !(await Booking.exists({ customerId, mechanicId, status: { $in: PAID_BOOKING_STATUSES } }));
}

/** The offer giving the biggest discount on this service for this customer, or null. */
export async function bestOfferFor(
  service: IService,
  customerId: string | undefined,
  opts: { offerId?: string; newCustomer?: boolean } = {},
): Promise<{ offer: IOffer; discountCents: number } | null> {
  const now = new Date();
  const candidates = await Offer.find({
    mechanicId: service.mechanicId,
    serviceIds: service._id,
    isActive: true,
    type: { $in: ['percent', 'fixed'] },
    startsAt: { $lte: now },
    $or: [{ endsAt: null }, { endsAt: { $gt: now } }],
    ...(opts.offerId ? { _id: opts.offerId } : {}),
  }).lean();
  const newCustomer = opts.newCustomer ?? (await isNewCustomer(customerId, service.mechanicId));
  let best: { offer: IOffer; discountCents: number } | null = null;
  for (const offer of candidates) {
    if (offerStatus(offer, now) !== 'active') continue;
    if (offer.audience === 'new_customers' && !newCustomer) continue;
    const discountCents = offerDiscountCents(offer, service.priceCents);
    if (!best || discountCents > best.discountCents) best = { offer, discountCents };
  }
  return best;
}
