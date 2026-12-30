/**
 * Maps Pocket Wrench domain records onto the entity shapes the admin panel renders
 * (src/types/entities.ts in the admin repo). All loaders work in batches so list pages
 * stay at a fixed number of queries.
 */
import { Types } from 'mongoose';
import { mediaUrl, storage } from '../../../services/storage';
import { Booking, type IBooking } from '../../bookings/booking.model';
import { CatalogItem } from '../../catalog/catalog.model';
import { Conversation, Message, type IConversation } from '../../chat/chat.model';
import { MechanicProfile, type IMechanicProfile } from '../../mechanics/mechanic.model';
import { Service } from '../../mechanics/service.model';
import { Certification, VerificationDocument } from '../../mechanics/verification.model';
import type { IMedia } from '../../media/media.model';
import { Payment, type IPayment } from '../../payments/payment.model';
import { RefundCase } from '../../refunds/refund.model';
import { SupportRequest, type ISupportRequest } from '../../requests/request.model';
import { Review, type IReview } from '../../reviews/review.model';
import { isSuspendedNow } from '../../users/restrictions';
import { User, type IUser } from '../../users/user.model';
import { iso } from './list';

type Id = Types.ObjectId | string;
const sid = (id: Id | null | undefined) => (id ? String(id) : '');
const uniq = (ids: (Id | null | undefined)[]) => [...new Set(ids.filter(Boolean).map((i) => String(i)))];
const oids = (ids: string[]) => ids.filter((i) => Types.ObjectId.isValid(i)).map((i) => new Types.ObjectId(i));

/** Public files get their CDN URL; private ones a 1-hour signed URL. */
export async function fileUrl(key?: string | null): Promise<string | null> {
  if (!key) return null;
  return key.startsWith('private/') ? storage.signedUrl(key, 3600) : mediaUrl(key);
}

export const avatarOf = (u?: { avatarKey?: string } | null) => (u?.avatarKey ? mediaUrl(u.avatarKey) : null);

// ─── Catalog names ──────────────────────────────────────────────

export interface CatalogNames {
  cities: Map<string, { name: string; state: string }>;
  trades: Map<string, string>;
  specialties: Map<string, string>;
  brands: Map<string, string>;
}

export async function catalogNames(): Promise<CatalogNames> {
  // All items, including switched-off ones, so old records still show names.
  const rows = await CatalogItem.find({ type: { $in: ['city', 'trade', 'specialty', 'brand'] } }, { type: 1, name: 1, slug: 1, meta: 1 }).lean();
  const bySlug = (type: string) => new Map(rows.filter((r) => r.type === type).map((r) => [r.slug, r.name]));
  const cityRows = rows.filter((r) => r.type === 'city');
  const [trades, specialties, brands] = [bySlug('trade'), bySlug('specialty'), bySlug('brand')];
  return {
    cities: new Map(cityRows.map((c) => [String(c._id), { name: c.name, state: c.meta?.state ?? '' }])),
    trades,
    specialties,
    brands,
  };
}

const cityName = (names: CatalogNames, id?: Id | null) => {
  const c = id ? names.cities.get(String(id)) : undefined;
  return c ? (c.state ? `${c.name}, ${c.state}` : c.name) : '';
};

// ─── Users ──────────────────────────────────────────────────────

export function accountStatus(u: Pick<IUser, '_id' | 'status' | 'suspendedUntil'>) {
  if (u.status === 'suspended' && !isSuspendedNow(u)) return 'active';
  return u.status;
}

export function signUpMethod(u: IUser) {
  return u.authProviders?.[0]?.provider ?? (u.email ? 'email' : 'phone');
}

export async function loadUsers(ids: Id[]) {
  const rows = await User.find({ _id: { $in: oids(uniq(ids)) } }).select('+fcmTokens').lean();
  return new Map(rows.map((u) => [String(u._id), u]));
}

export const displayName = (u?: Pick<IUser, 'fullName'> | null, fallback = 'Deleted user') => u?.fullName ?? fallback;

export function toAppUser(u: IUser, names: CatalogNames, extra: { requestsCount?: number } = {}) {
  return {
    id: String(u._id),
    name: u.fullName,
    displayName: u.fullName,
    email: u.email ?? '',
    phone: u.phone ?? '',
    dateOfBirth: u.dateOfBirth ? new Date(u.dateOfBirth).toISOString().slice(0, 10) : undefined,
    avatarUrl: avatarOf(u),
    cityId: sid(u.cityId),
    cityName: cityName(names, u.cityId),
    signUpMethod: signUpMethod(u),
    status: accountStatus(u),
    suspendedUntil: u.status === 'suspended' ? iso(u.suspendedUntil) : null,
    requestsCount: extra.requestsCount ?? 0,
    joinedAt: iso(u.createdAt)!,
    lastActiveAt: iso(u.lastActiveAt ?? u.lastLoginAt ?? u.updatedAt)!,
    devices: (u.fcmTokens ?? []).map((t, i) => ({
      id: `${String(u._id)}_${i}`,
      os: /ios/i.test(t.platform ?? '') ? ('iOS' as const) : ('Android' as const),
      deviceModel: t.platform ?? 'Unknown',
      appVersion: '—',
      lastSeenAt: iso(t.updatedAt) ?? iso(u.updatedAt)!,
    })),
    updatedAt: iso(u.updatedAt) ?? undefined,
  };
}

// ─── Mechanics ──────────────────────────────────────────────────

export function verificationStatus(p: Pick<IMechanicProfile, 'verificationStatus' | 'review'>) {
  switch (p.verificationStatus) {
    case 'incomplete':
      return 'not_submitted';
    case 'pending':
      return p.review?.reviewerId ? 'in_review' : 'pending';
    case 'verified':
      return 'approved';
    default:
      return 'rejected';
  }
}

const TIER_KINDS = ['standard', 'urgent', 'video', 'on_site'] as const;

interface MechanicStats {
  acceptanceRate: number;
  avgResponseMinutes: number;
}

/** Acceptance rate and average response time from each mechanic's paid bookings. */
export async function mechanicBookingStats(mechanicIds: Id[]): Promise<Map<string, MechanicStats>> {
  const ids = oids(uniq(mechanicIds));
  if (!ids.length) return new Map();
  const rows = await Booking.aggregate<{ _id: Types.ObjectId; answered: number; accepted: number; responseMs: number[] }>([
    { $match: { mechanicId: { $in: ids }, paidAt: { $ne: null } } },
    {
      $group: {
        _id: '$mechanicId',
        answered: { $sum: { $cond: [{ $in: ['$status', ['active', 'resolved', 'declined', 'expired']] }, 1, 0] } },
        accepted: { $sum: { $cond: [{ $in: ['$status', ['active', 'resolved']] }, 1, 0] } },
        responseMs: {
          $push: {
            $cond: [{ $and: ['$acceptedAt', '$paidAt'] }, { $subtract: ['$acceptedAt', '$paidAt'] }, '$$REMOVE'],
          },
        },
      },
    },
  ]);
  return new Map(
    rows.map((r) => {
      const avg = r.responseMs.length ? r.responseMs.reduce((a, b) => a + b, 0) / r.responseMs.length : 0;
      return [
        String(r._id),
        {
          acceptanceRate: r.answered ? Math.round((r.accepted / r.answered) * 100) : 0,
          avgResponseMinutes: Math.round(avg / 60_000),
        },
      ];
    }),
  );
}

export async function toMechanics(profiles: IMechanicProfile[], names: CatalogNames) {
  const userIds = profiles.map((p) => p.userId);
  const [users, services, certs, stats, requestCounts] = await Promise.all([
    loadUsers(userIds),
    Service.find({ mechanicId: { $in: userIds } }).sort({ sortOrder: 1 }).lean(),
    Certification.find({ mechanicId: { $in: userIds } }).lean(),
    mechanicBookingStats(userIds),
    Booking.aggregate<{ _id: Types.ObjectId; n: number }>([
      { $match: { mechanicId: { $in: userIds }, paidAt: { $ne: null } } },
      { $group: { _id: '$mechanicId', n: { $sum: 1 } } },
    ]),
  ]);
  const reqCount = new Map(requestCounts.map((r) => [String(r._id), r.n]));
  const servicesBy = new Map<string, typeof services>();
  for (const s of services) {
    const k = String(s.mechanicId);
    servicesBy.set(k, [...(servicesBy.get(k) ?? []), s]);
  }
  const certsBy = new Map<string, typeof certs>();
  for (const c of certs) {
    const k = String(c.mechanicId);
    certsBy.set(k, [...(certsBy.get(k) ?? []), c]);
  }

  return Promise.all(
    profiles.map(async (p) => {
      const key = String(p.userId);
      const user = users.get(key);
      const base = user
        ? toAppUser(user, names, { requestsCount: reqCount.get(key) ?? 0 })
        : {
            id: key,
            name: p.displayName,
            email: '',
            phone: '',
            avatarUrl: null,
            cityId: sid(p.cityId),
            cityName: p.cityLabel ?? '',
            signUpMethod: 'email',
            status: 'deleted',
            requestsCount: 0,
            joinedAt: iso(p.createdAt)!,
            lastActiveAt: iso(p.updatedAt)!,
            devices: [],
          };
      const svc = servicesBy.get(key) ?? [];
      const st = stats.get(key);
      const specialtyName = (s?: string) => (s ? (names.specialties.get(s) ?? s) : undefined);
      const primary = p.primarySpecialty ? [p.primarySpecialty] : p.specialties.slice(0, 1);
      const secondary = p.specialties.filter((s) => !primary.includes(s));
      return {
        ...base,
        cityId: sid(p.cityId) || base.cityId,
        cityName: p.cityLabel || base.cityName,
        workshopName: p.workshopName ?? '',
        bio: p.bio ?? '',
        tradeId: p.trade ?? '',
        tradeName: p.trade ? (names.trades.get(p.trade) ?? p.trade) : '',
        yearsExperience: p.yearsExperience ?? 0,
        primarySpecialties: primary.map((s) => specialtyName(s)!),
        secondarySpecialties: secondary.map((s) => specialtyName(s)!),
        brands: p.brands.map((b) => ({
          brandId: b.brand,
          brandName: names.brands.get(b.brand) ?? b.brand,
          capabilities: b.areas,
          makeId: b.brand,
          makeName: names.brands.get(b.brand) ?? b.brand,
        })),
        skills: p.skills,
        certifications: await Promise.all(
          (certsBy.get(key) ?? []).map(async (c) => ({
            id: String(c._id),
            certificationTypeId: c.slug ?? null,
            name: c.name,
            issuingBody: '',
            isWriteIn: !c.slug,
            entryMode: c.fileKey ? ('upload' as const) : ('manual' as const),
            certificateNumber: null,
            issuedAt: null,
            expiresAt: iso(c.expiresAt),
            fileUrl: await fileUrl(c.fileKey),
            status: c.expiresAt && c.expiresAt < new Date() ? 'expired' : c.status,
          })),
        ),
        pricingTiers: TIER_KINDS.map((kind) => {
          const s = svc.find((x) => x.kind === kind);
          return {
            templateId: kind,
            name: s?.name ?? kind,
            description: s?.description ?? '',
            priceCents: s?.priceCents ?? 0,
            currency: 'USD' as const,
            enabled: Boolean(s?.isActive && s.showOnProfile),
          };
        }).filter((t) => t.priceCents > 0 || t.enabled),
        customTiers: svc
          .filter((s) => s.kind === 'custom')
          .map((s) => ({
            id: String(s._id),
            name: s.name,
            description: s.description ?? '',
            priceCents: s.priceCents,
            currency: 'USD' as const,
            enabled: s.isActive && s.showOnProfile,
          })),
        minimumChargeCents: 0,
        verificationStatus: verificationStatus(p),
        ratingAvg: p.stats.avgRating,
        ratingCount: p.stats.ratingCount,
        helpfulCount: p.stats.helpfulCount,
        requestsHelped: p.stats.requestsHelped,
        acceptanceRate: st?.acceptanceRate ?? 0,
        avgResponseMinutes: st?.avgResponseMinutes ?? 0,
        plan: p.isPremium ? ('high_visibility' as const) : ('free' as const),
        featured: p.featured,
        featuredUntil: iso(p.featuredUntil),
        isLive: false,
        // Extra fields the updated admin shows.
        payoutStatus: p.payoutStatus,
        payoutsEnabled: p.payoutsEnabled,
        isListed: p.isListed,
        startingPriceCents: p.startingPriceCents ?? null,
      };
    }),
  );
}

export async function mechanicById(userId: Id, names?: CatalogNames) {
  const profile = await MechanicProfile.findOne({ userId }).lean();
  if (!profile) return null;
  return (await toMechanics([profile], names ?? (await catalogNames())))[0]!;
}

// ─── Verification applications (one per mechanic submission) ──

const DOC_TYPE_NAMES: Record<string, string> = {
  certification: 'Certification',
  trade_license: 'Trade license',
  workshop_id: 'Workshop / business ID',
};

export async function toVerificationApplications(profiles: IMechanicProfile[], names: CatalogNames) {
  const userIds = profiles.map((p) => p.userId);
  const [users, docs, certs] = await Promise.all([
    loadUsers(userIds),
    VerificationDocument.find({ mechanicId: { $in: userIds } }).sort({ createdAt: 1 }).lean(),
    Certification.find({ mechanicId: { $in: userIds } }).sort({ createdAt: 1 }).lean(),
  ]);
  return Promise.all(
    profiles.map(async (p) => {
      const key = String(p.userId);
      const user = users.get(key);
      const documents = [
        ...(await Promise.all(
          docs
            .filter((d) => String(d.mechanicId) === key)
            .map(async (d) => ({
              id: String(d._id),
              documentTypeId: d.type,
              documentTypeName: DOC_TYPE_NAMES[d.type] ?? d.type,
              fileName: d.fileName ?? 'document',
              fileUrl: (await fileUrl(d.fileKey)) ?? '',
              mimeType: d.mimeType ?? 'application/octet-stream',
              sizeBytes: d.fileSize ?? 0,
              documentNumber: null,
              issuingState: null,
              issuedAt: null,
              expiresAt: null,
              status: d.status,
              rejectionReason: d.status === 'rejected' ? (d.note ?? null) : null,
              reviewerNote: d.note ?? null,
            })),
        )),
        ...(await Promise.all(
          certs
            .filter((c) => String(c.mechanicId) === key)
            .map(async (c) => ({
              id: String(c._id),
              documentTypeId: 'certification_entry',
              documentTypeName: `Certification: ${c.name}`,
              fileName: c.name,
              fileUrl: (await fileUrl(c.fileKey)) ?? '',
              mimeType: c.fileKey?.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
              sizeBytes: 0,
              documentNumber: null,
              issuingState: null,
              issuedAt: null,
              expiresAt: iso(c.expiresAt),
              status: c.expiresAt && c.expiresAt < new Date() ? 'expired' : c.status,
              rejectionReason: c.status === 'rejected' ? (c.note ?? null) : null,
              reviewerNote: c.note ?? null,
            })),
        )),
      ];
      return {
        id: key,
        mechanicId: key,
        mechanicName: user?.fullName ?? p.displayName,
        mechanicAvatarUrl: avatarOf(user),
        tradeId: p.trade ?? '',
        tradeName: p.trade ? (names.trades.get(p.trade) ?? p.trade) : '',
        cityId: sid(p.cityId),
        cityName: p.cityLabel ?? '',
        status: verificationStatus(p),
        submittedAt: iso(p.onboarding.submittedAt ?? p.updatedAt)!,
        reviewedAt: iso(p.review?.reviewedAt ?? p.verifiedAt),
        assignedReviewerId: p.review?.reviewerId ? String(p.review.reviewerId) : null,
        assignedReviewerName: p.review?.reviewerName ?? null,
        claimedAt: iso(p.review?.claimedAt),
        hasWriteInCertifications: certs.some((c) => String(c.mechanicId) === key && !c.slug),
        documents,
        checklist: {
          nameMatches: Boolean(p.review?.checklist?.nameMatches),
          documentLegible: Boolean(p.review?.checklist?.documentLegible),
          notExpired: Boolean(p.review?.checklist?.notExpired),
          numberFormatPlausible: Boolean(p.review?.checklist?.numberFormatPlausible),
          matchesClaimedTrade: Boolean(p.review?.checklist?.matchesClaimedTrade),
        },
      };
    }),
  );
}

// ─── Attachments ────────────────────────────────────────────────

const PURPOSE_CONTEXT: Record<string, 'request' | 'chat' | 'profile' | 'verification'> = {
  avatar: 'profile',
  request_attachment: 'request',
  chat: 'chat',
  verification_document: 'verification',
  certification: 'verification',
  refund_evidence: 'request',
  feedback: 'profile',
};

export async function toAttachment(m: IMedia, uploaderName: string) {
  return {
    id: String(m._id),
    fileName: m.originalName ?? m.key.split('/').pop() ?? 'file',
    url: m.removedAt ? '' : ((await fileUrl(m.key)) ?? ''),
    thumbnailUrl: m.thumbKey && !m.removedAt ? ((await fileUrl(m.thumbKey)) ?? undefined) : undefined,
    type: m.kind,
    mimeType: m.mimeType,
    sizeBytes: m.size,
    uploaderId: String(m.ownerId),
    uploaderName,
    context: PURPOSE_CONTEXT[m.purpose] ?? 'request',
    contextId: m.attachedTo?.id ? String(m.attachedTo.id) : String(m.ownerId),
    uploadedAt: iso(m.createdAt)!,
    removedAt: iso(m.removedAt),
    removedByAdminName: m.removedByAdminName ?? null,
    removalReason: m.removalReason ?? null,
    purpose: m.purpose,
  };
}

/** Request/chat attachments are stored as refs on the parent document. */
export async function refToAttachment(
  ref: { mediaId: Id; key: string; kind: string; mimeType: string; size: number; name?: string; thumbKey?: string },
  ctx: { uploaderId: string; uploaderName: string; context: 'request' | 'chat'; contextId: string; uploadedAt?: Date },
) {
  return {
    id: String(ref.mediaId),
    fileName: ref.name ?? ref.key.split('/').pop() ?? 'file',
    url: (await fileUrl(ref.key)) ?? '',
    thumbnailUrl: ref.thumbKey ? ((await fileUrl(ref.thumbKey)) ?? undefined) : undefined,
    type: ref.kind as 'image' | 'video' | 'audio' | 'document',
    mimeType: ref.mimeType,
    sizeBytes: ref.size,
    uploaderId: ctx.uploaderId,
    uploaderName: ctx.uploaderName,
    context: ctx.context,
    contextId: ctx.contextId,
    uploadedAt: iso(ctx.uploadedAt ?? new Date())!,
  };
}

// ─── Support requests ───────────────────────────────────────────

const ASSIGNMENT_OUTCOME: Record<string, 'pending' | 'accepted' | 'declined' | 'expired' | 'withdrawn'> = {
  awaiting_mechanic: 'pending',
  active: 'accepted',
  resolved: 'accepted',
  declined: 'declined',
  expired: 'expired',
  cancelled: 'withdrawn',
};

export function requestStatus(r: ISupportRequest, bookings: IBooking[], disputed: boolean) {
  if (r.removedAt) return 'removed';
  if (r.status === 'cancelled') return 'cancelled';
  if (disputed) return 'disputed';
  if (r.status === 'resolved') return 'resolved';
  const active = r.activeBookingId ? bookings.find((b) => String(b._id) === String(r.activeBookingId)) : undefined;
  if (active?.status === 'active') return 'accepted';
  if (active?.status === 'awaiting_mechanic') return 'pending';
  const last = bookings.filter((b) => b.paidAt).sort((a, b) => +b.createdAt - +a.createdAt)[0];
  if (last?.status === 'declined') return 'declined';
  if (last?.status === 'expired') return 'expired';
  return 'pending';
}

export async function toSupportRequests(requests: ISupportRequest[], names: CatalogNames) {
  const reqIds = requests.map((r) => r._id);
  const [bookings, openCases] = await Promise.all([
    Booking.find({ requestId: { $in: reqIds }, status: { $ne: 'pending_payment' } }).sort({ createdAt: 1 }).lean(),
    RefundCase.find({ status: 'under_review' }, { bookingId: 1 }).lean(),
  ]);
  const disputedBookings = new Set(openCases.map((c) => String(c.bookingId)));
  const reviews = await Review.find({ bookingId: { $in: bookings.map((b) => b._id) } }).lean();
  const reviewByBooking = new Map(reviews.map((rv) => [String(rv.bookingId), rv]));
  const users = await loadUsers([...requests.map((r) => r.customerId), ...bookings.map((b) => b.mechanicId)]);

  return Promise.all(
    requests.map(async (r) => {
      const key = String(r._id);
      const own = bookings.filter((b) => String(b.requestId) === key);
      const customer = users.get(String(r.customerId));
      const current =
        own.find((b) => String(b._id) === String(r.activeBookingId)) ??
        [...own].reverse().find((b) => ['active', 'resolved'].includes(b.status));
      const currentMechanic = current ? users.get(String(current.mechanicId)) : undefined;
      const firstAccepted = own.find((b) => b.acceptedAt && b.paidAt);
      const review = current ? reviewByBooking.get(String(current._id)) : undefined;
      const attachments = await Promise.all(
        r.attachments.map((a) =>
          refToAttachment(a, {
            uploaderId: String(r.customerId),
            uploaderName: displayName(customer),
            context: 'request',
            contextId: key,
            uploadedAt: r.createdAt,
          }),
        ),
      );
      return {
        id: key,
        title: r.title,
        description: r.description,
        categoryId: r.category,
        categoryName: names.specialties.get(r.category) ?? r.category,
        vehicle: {
          year: r.vehicle.year,
          makeId: r.vehicle.make,
          makeName: names.brands.get(r.vehicle.make) ?? r.vehicle.make,
          modelId: r.vehicle.model,
          modelName: r.vehicle.model,
          engineVariant: r.vehicle.engine,
        },
        urgency: r.urgency,
        requesterId: String(r.customerId),
        requesterName: displayName(customer),
        requesterAvatarUrl: avatarOf(customer),
        cityId: sid(customer?.cityId),
        cityName: cityName(names, customer?.cityId),
        currentMechanicId: current ? String(current.mechanicId) : null,
        currentMechanicName: current ? displayName(currentMechanic) : null,
        assignedMechanicId: current ? String(current.mechanicId) : null,
        status: requestStatus(r, own, own.some((b) => disputedBookings.has(String(b._id)))),
        createdAt: iso(r.createdAt)!,
        firstResponseMinutes:
          firstAccepted?.acceptedAt && firstAccepted.paidAt
            ? Math.max(0, Math.round((+firstAccepted.acceptedAt - +firstAccepted.paidAt) / 60_000))
            : null,
        attachmentsCount: r.attachments.length,
        attachments,
        assignments: own.map((b) => ({
          id: String(b._id),
          mechanicId: String(b.mechanicId),
          mechanicName: displayName(users.get(String(b.mechanicId))),
          sentAt: iso(b.paidAt ?? b.createdAt)!,
          respondedAt: iso(b.acceptedAt ?? b.declinedAt ?? b.expiredAt ?? b.cancelledAt),
          outcome: ASSIGNMENT_OUTCOME[b.status] ?? 'pending',
          declineReason: b.declineReason ?? null,
          assignedByAdminName: null,
          // Booking details the updated admin shows.
          serviceName: b.service.name,
          totalCents: b.pricing.totalCents,
          bookingStatus: b.status,
        })),
        markedHelpful: Boolean(review?.helpful),
        ratingScore: review?.rating ?? null,
      };
    }),
  );
}

// ─── Conversations & messages ──────────────────────────────────

export async function toConversations(convs: IConversation[]) {
  const ids = convs.map((c) => c._id);
  const [counts, users, requests] = await Promise.all([
    Message.aggregate<{ _id: Types.ObjectId; messages: number; media: number }>([
      { $match: { conversationId: { $in: ids }, type: { $ne: 'system' } } },
      {
        $group: {
          _id: '$conversationId',
          messages: { $sum: 1 },
          media: { $sum: { $cond: [{ $ifNull: ['$media', false] }, 1, 0] } },
        },
      },
    ]),
    loadUsers(convs.flatMap((c) => [c.customerId, c.mechanicId])),
    SupportRequest.find(
      { _id: { $in: convs.map((c) => c.requestId) } },
      { title: 1 },
    ).lean(),
  ]);
  const countBy = new Map(counts.map((c) => [String(c._id), c]));
  const titleBy = new Map(requests.map((r) => [String(r._id), r.title]));
  return convs.map((c) => ({
    id: String(c._id),
    requestId: String(c.requestId),
    requestTitle: titleBy.get(String(c.requestId)) ?? 'Request',
    userId: String(c.customerId),
    userName: displayName(users.get(String(c.customerId))),
    mechanicId: String(c.mechanicId),
    mechanicName: displayName(users.get(String(c.mechanicId))),
    messagesCount: countBy.get(String(c._id))?.messages ?? 0,
    mediaCount: countBy.get(String(c._id))?.media ?? 0,
    lastActivityAt: iso(c.lastMessageAt)!,
    flags: (c.flags ?? []) as Array<'phone' | 'email' | 'off_platform_payment' | 'profanity'>,
    flagsReviewed: c.flagsReviewed ?? true,
  }));
}

// ─── Ratings ────────────────────────────────────────────────────

export async function toRatings(reviews: IReview[]) {
  const users = await loadUsers(reviews.flatMap((r) => [r.customerId, r.mechanicId]));
  const bookings = await Booking.find({ _id: { $in: reviews.map((r) => r.bookingId) } }, { requestId: 1 }).lean();
  const reqBy = new Map(bookings.map((b) => [String(b._id), String(b.requestId)]));
  return reviews.map((r) => ({
    id: String(r._id),
    fromUserId: String(r.customerId),
    fromUserName: displayName(users.get(String(r.customerId))),
    toMechanicId: String(r.mechanicId),
    toMechanicName: displayName(users.get(String(r.mechanicId))),
    requestId: reqBy.get(String(r.bookingId)) ?? '',
    bookingId: String(r.bookingId),
    helpful: r.helpful,
    score: r.rating ?? null,
    comment: r.comment ?? null,
    visible: r.visible !== false,
    suspiciousReason: r.suspiciousReason ?? null,
    flaggedSuspicious: Boolean(r.suspiciousReason),
    createdAt: iso(r.createdAt)!,
  }));
}

// ─── Payments → transactions ───────────────────────────────────

export function transactionStatus(p: IPayment) {
  if (p.chargebackStatus && !['won', 'warning_closed'].includes(p.chargebackStatus)) return 'disputed';
  switch (p.status) {
    case 'paid':
      return 'captured';
    case 'refunded':
      return 'refunded';
    case 'partially_refunded':
      return 'partially_refunded';
    case 'failed':
    case 'cancelled':
      return 'failed';
    default:
      return 'authorized';
  }
}

export async function toTransactions(payments: IPayment[]) {
  const [users, bookings] = await Promise.all([
    loadUsers(payments.flatMap((p) => [p.customerId, p.mechanicId])),
    Booking.find({ _id: { $in: payments.map((p) => p.bookingId) } }).lean(),
  ]);
  const bookingBy = new Map(bookings.map((b) => [String(b._id), b]));
  return payments.map((p) => {
    const b = bookingBy.get(String(p.bookingId));
    return {
      id: String(p._id),
      requestId: b ? String(b.requestId) : '',
      bookingId: String(p.bookingId),
      userId: String(p.customerId),
      userName: displayName(users.get(String(p.customerId))),
      mechanicId: String(p.mechanicId),
      mechanicName: displayName(users.get(String(p.mechanicId))),
      tierName: b?.service.name ?? p.description,
      amountCents: p.amountCents,
      platformFeeCents: b ? b.pricing.serviceFeeCents + b.pricing.commissionCents : 0,
      mechanicNetCents: b?.pricing.mechanicNetCents ?? 0,
      refundedCents: p.refundedCents,
      currency: 'USD' as const,
      status: transactionStatus(p),
      stripeReference: p.providerPaymentIntentId,
      receiptNo: p.receiptNo ?? null,
      method: p.method ?? null,
      createdAt: iso(p.paidAt ?? p.createdAt)!,
      // Fee breakdown for the updated admin.
      breakdown: b
        ? {
            priceCents: b.pricing.priceCents,
            discountCents: b.pricing.discountCents,
            serviceFeeCents: b.pricing.serviceFeeCents,
            commissionCents: b.pricing.commissionCents,
          }
        : null,
    };
  });
}

export { sid, uniq, oids, Payment };
