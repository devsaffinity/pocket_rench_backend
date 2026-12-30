import { Types } from 'mongoose';
import { mediaUrl } from '../../services/storage';
import { ApiError } from '../../utils/errors';
import { assertSlugs, catalogNameMap, listCatalog, requireCity } from '../catalog/catalog.service';
import { consumeMedia, serializeMediaRefSigned } from '../media/media.service';
import { notify } from '../notifications/notifications.service';
import { User } from '../users/user.model';
import { onboardingProgress } from '../users/users.service';
import { refreshMechanicListing } from './listing';
import { MechanicProfile, type IMechanicProfile } from './mechanic.model';
import { DEFAULT_SERVICES, Service } from './service.model';
import {
  Certification,
  VerificationDocument,
  type ICertification,
  type VerificationDocType,
} from './verification.model';

export async function getProfileOrThrow(userId: string | Types.ObjectId) {
  const profile = await MechanicProfile.findOne({ userId });
  if (!profile) throw ApiError.notFound('Mechanic profile not found');
  return profile;
}

async function nameMaps() {
  const [specialty, brand, trade, skill] = await Promise.all([
    catalogNameMap('specialty'),
    catalogNameMap('brand'),
    catalogNameMap('trade'),
    catalogNameMap('skill'),
  ]);
  return { specialty, brand, trade, skill };
}

const named = (map: Map<string, string>, slug?: string | null) =>
  slug ? { slug, name: map.get(slug) ?? slug } : null;

/** Mechanic's own full profile ("Professional Profile" screen). */
export async function serializeOwnProfile(profile: IMechanicProfile) {
  const maps = await nameMaps();
  const user = await User.findById(profile.userId).lean();
  return {
    userId: String(profile.userId),
    displayName: profile.displayName,
    avatarUrl: mediaUrl(profile.avatarKey),
    workshopName: profile.workshopName ?? null,
    trade: named(maps.trade, profile.trade),
    yearsExperience: profile.yearsExperience ?? null,
    bio: profile.bio ?? null,
    city: profile.cityId ? { id: String(profile.cityId), label: profile.cityLabel ?? null } : null,
    specialties: profile.specialties.map((s) => named(maps.specialty, s)),
    primarySpecialty: named(maps.specialty, profile.primarySpecialty),
    secondarySpecialty: named(maps.specialty, profile.secondarySpecialty),
    brands: profile.brands.map((b) => ({
      ...named(maps.brand, b.brand)!,
      areas: b.areas.map((a) => named(maps.specialty, a)),
    })),
    skills: profile.skills.map((s) => named(maps.skill, s)),
    onboarding: profile.onboarding,
    onboardingProgress: onboardingProgress(profile.onboarding),
    verificationStatus: profile.verificationStatus,
    rejectionReason: profile.rejectionReason ?? null,
    isListed: profile.isListed,
    stats: {
      requestsHelped: profile.stats.requestsHelped,
      helpfulRatings: profile.stats.helpfulCount,
      avgRating: profile.stats.avgRating,
      ratingCount: profile.stats.ratingCount,
    },
    email: user?.email ?? null,
  };
}

// ─── Onboarding ────────────────────────────────────────────────

export async function saveExperience(
  userId: string,
  input: { trade: string; yearsExperience: number; cityId: string; specialties: string[]; workshopName?: string },
) {
  const profile = await getProfileOrThrow(userId);
  await assertSlugs('trade', [input.trade]);
  profile.specialties = await assertSlugs('specialty', input.specialties);
  const city = await requireCity(input.cityId);
  profile.trade = input.trade;
  profile.yearsExperience = input.yearsExperience;
  profile.cityId = city._id;
  if (input.workshopName !== undefined) profile.workshopName = input.workshopName;
  if (!profile.primarySpecialty || !profile.specialties.includes(profile.primarySpecialty))
    profile.primarySpecialty = profile.specialties[0];
  if (profile.secondarySpecialty && !profile.specialties.includes(profile.secondarySpecialty))
    profile.secondarySpecialty = profile.specialties[1];
  profile.onboarding.experience = true;
  await profile.save();
  await User.updateOne({ _id: userId, cityId: { $exists: false } }, { cityId: city._id });
  await refreshMechanicListing(userId);
  return serializeOwnProfile(await getProfileOrThrow(userId));
}

export async function saveVehicles(userId: string, input: { brands: { brand: string; areas?: string[] }[] }) {
  const profile = await getProfileOrThrow(userId);
  await assertSlugs('brand', input.brands.map((b) => b.brand));
  const areas = input.brands.flatMap((b) => b.areas ?? []);
  await assertSlugs('specialty', areas, 'brand areas');
  const seen = new Set<string>();
  profile.brands = input.brands
    .filter((b) => !seen.has(b.brand) && seen.add(b.brand))
    .map((b) => ({ brand: b.brand, areas: [...new Set(b.areas ?? [])] }));
  profile.onboarding.vehicles = true;
  await profile.save();
  await refreshMechanicListing(userId);
  return serializeOwnProfile(profile);
}

export async function saveExpertise(
  userId: string,
  input: {
    certifications: { slug?: string; name?: string }[];
    skills: string[];
    pricing: { standardCents: number; urgentCents: number; videoCents?: number };
  },
) {
  const profile = await getProfileOrThrow(userId);
  profile.skills = await assertSlugs('skill', input.skills);

  // Certifications: picked from the list or written in. Each one is reviewed by the team.
  const certNames = await catalogNameMap('certification');
  const slugs = input.certifications.map((c) => c.slug).filter((s): s is string => Boolean(s));
  await assertSlugs('certification', slugs);
  const existing = await Certification.find({ mechanicId: userId }).lean();
  const existingKeys = new Set(existing.map((c) => c.slug ?? c.name.toLowerCase()));
  const toCreate = input.certifications
    .map((c) => (c.slug ? { slug: c.slug, name: certNames.get(c.slug)! } : { name: c.name!.trim() }))
    .filter((c) => !existingKeys.has('slug' in c && c.slug ? c.slug : c.name.toLowerCase()));
  if (toCreate.length) await Certification.insertMany(toCreate.map((c) => ({ ...c, mechanicId: userId })));

  await upsertDefaultService(userId, 'standard', input.pricing.standardCents, true);
  await upsertDefaultService(userId, 'urgent', input.pricing.urgentCents, true);
  if (input.pricing.videoCents !== undefined)
    await upsertDefaultService(userId, 'video', input.pricing.videoCents, true);

  profile.onboarding.expertise = true;
  await profile.save();
  await refreshMechanicListing(userId);
  return serializeOwnProfile(profile);
}

async function upsertDefaultService(
  mechanicId: string,
  kind: keyof typeof DEFAULT_SERVICES,
  priceCents: number,
  isActive: boolean,
) {
  const def = DEFAULT_SERVICES[kind];
  const order = { standard: 0, urgent: 1, video: 2, on_site: 3 }[kind];
  await Service.updateOne(
    { mechanicId, kind },
    {
      $set: { priceCents },
      $setOnInsert: {
        name: def.name,
        description: def.description,
        replyWithinHours: def.replyWithinHours,
        isActive,
        showOnProfile: true,
        sortOrder: order,
      },
    },
    { upsert: true },
  );
}

// ─── Verification documents ────────────────────────────────────

export async function addVerificationDocument(userId: string, input: { type: VerificationDocType; mediaId: string }) {
  const [media] = await consumeMedia(userId, [input.mediaId], 'verification_document', {
    kinds: ['document', 'image'],
    attachTo: { type: 'verification', id: new Types.ObjectId(userId) },
  });
  const doc = await VerificationDocument.create({
    mechanicId: userId,
    type: input.type,
    mediaId: media!._id,
    fileKey: media!.key,
    fileName: media!.originalName,
    fileSize: media!.size,
    mimeType: media!.mimeType,
  });
  return serializeVerificationDoc(doc.toObject());
}

export async function removeVerificationDocument(userId: string, docId: string) {
  const doc = await VerificationDocument.findOne({ _id: docId, mechanicId: userId });
  if (!doc) throw ApiError.notFound('Document not found');
  if (doc.status === 'verified') throw ApiError.conflict('Verified documents cannot be removed', 'DOCUMENT_VERIFIED');
  await doc.deleteOne();
  return { deleted: true };
}

async function serializeVerificationDoc(doc: {
  _id: Types.ObjectId;
  type: string;
  status: string;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  fileKey: string;
  mediaId: Types.ObjectId;
  createdAt: Date;
  note?: string;
}) {
  const file = await serializeMediaRefSigned({
    mediaId: doc.mediaId,
    key: doc.fileKey,
    kind: doc.mimeType?.startsWith('image/') ? 'image' : 'document',
    mimeType: doc.mimeType ?? 'application/octet-stream',
    size: doc.fileSize ?? 0,
    name: doc.fileName,
    isPrivate: true,
  });
  return {
    id: String(doc._id),
    type: doc.type,
    status: doc.status,
    note: doc.note ?? null,
    file,
    uploadedAt: doc.createdAt,
  };
}

export async function getVerification(userId: string) {
  const [profile, docs, certs] = await Promise.all([
    getProfileOrThrow(userId),
    VerificationDocument.find({ mechanicId: userId }).sort({ createdAt: 1 }).lean(),
    Certification.find({ mechanicId: userId }).sort({ createdAt: 1 }).lean(),
  ]);
  return {
    status: profile.verificationStatus,
    submittedAt: profile.onboarding.submittedAt ?? null,
    verifiedAt: profile.verifiedAt ?? null,
    rejectionReason: profile.rejectionReason ?? null,
    averageReviewTime: '< 2 hours',
    documents: await Promise.all(docs.map(serializeVerificationDoc)),
    certifications: certs.map(serializeCertification),
  };
}

export async function submitVerification(userId: string) {
  const profile = await getProfileOrThrow(userId);
  const { experience, vehicles, expertise } = profile.onboarding;
  if (!experience || !vehicles || !expertise)
    throw ApiError.unprocessable('Complete the experience, vehicles and expertise steps first', 'ONBOARDING_INCOMPLETE');
  if (profile.verificationStatus === 'verified') return getVerification(userId);
  const docCount = await VerificationDocument.countDocuments({ mechanicId: userId, status: { $ne: 'rejected' } });
  if (!docCount)
    throw ApiError.unprocessable('Upload at least one certification, trade license or workshop ID', 'DOCUMENTS_REQUIRED');

  profile.onboarding.documents = true;
  profile.onboarding.submittedAt = new Date();
  profile.verificationStatus = 'pending';
  profile.rejectionReason = undefined;
  await profile.save();
  return getVerification(userId);
}

// ─── Certifications (Manage Certifications) ────────────────────

export function serializeCertification(c: ICertification) {
  return {
    id: String(c._id),
    name: c.name,
    slug: c.slug ?? null,
    status: c.status,
    expiresAt: c.expiresAt ?? null,
    submittedAt: c.submittedAt,
    hasDocument: Boolean(c.mediaId),
    note: c.note ?? null,
  };
}

export async function listCertifications(userId: string) {
  const certs = await Certification.find({ mechanicId: userId }).sort({ createdAt: 1 }).lean();
  return certs.map(serializeCertification);
}

export async function addCertification(
  userId: string,
  input: { slug?: string; name?: string; mediaId?: string; expiresAt?: string },
) {
  let name = input.name?.trim();
  if (input.slug) {
    await assertSlugs('certification', [input.slug]);
    name = (await catalogNameMap('certification')).get(input.slug);
  }
  if (!name) throw ApiError.unprocessable('Certification name is required');
  let media;
  if (input.mediaId) {
    [media] = await consumeMedia(userId, [input.mediaId], 'certification', {
      kinds: ['document', 'image'],
      attachTo: { type: 'certification', id: new Types.ObjectId(userId) },
    });
  }
  const cert = await Certification.create({
    mechanicId: userId,
    name,
    slug: input.slug,
    mediaId: media?._id,
    fileKey: media?.key,
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : undefined,
  });
  return serializeCertification(cert.toObject());
}

export async function removeCertification(userId: string, certId: string) {
  const res = await Certification.deleteOne({ _id: certId, mechanicId: userId });
  if (!res.deletedCount) throw ApiError.notFound('Certification not found');
  return { deleted: true };
}

// ─── Profile edits ─────────────────────────────────────────────

export async function updateProfile(
  userId: string,
  input: Partial<{
    workshopName: string;
    bio: string;
    trade: string;
    yearsExperience: number;
    cityId: string;
    specialties: string[];
    primarySpecialty: string;
    secondarySpecialty: string | null;
    brands: { brand: string; areas?: string[] }[];
    skills: string[];
  }>,
) {
  const profile = await getProfileOrThrow(userId);
  if (input.workshopName !== undefined) profile.workshopName = input.workshopName;
  if (input.bio !== undefined) profile.bio = input.bio;
  if (input.yearsExperience !== undefined) profile.yearsExperience = input.yearsExperience;
  if (input.trade !== undefined) {
    await assertSlugs('trade', [input.trade]);
    profile.trade = input.trade;
  }
  if (input.cityId !== undefined) profile.cityId = (await requireCity(input.cityId))._id;
  if (input.specialties !== undefined) profile.specialties = await assertSlugs('specialty', input.specialties);
  if (input.primarySpecialty !== undefined) {
    await assertSlugs('specialty', [input.primarySpecialty]);
    profile.primarySpecialty = input.primarySpecialty;
    if (!profile.specialties.includes(input.primarySpecialty)) profile.specialties.unshift(input.primarySpecialty);
  }
  if (input.secondarySpecialty !== undefined) {
    if (input.secondarySpecialty) {
      await assertSlugs('specialty', [input.secondarySpecialty]);
      if (!profile.specialties.includes(input.secondarySpecialty)) profile.specialties.push(input.secondarySpecialty);
    }
    profile.secondarySpecialty = input.secondarySpecialty ?? undefined;
  }
  if (input.skills !== undefined) profile.skills = await assertSlugs('skill', input.skills);
  await profile.save();
  if (input.brands !== undefined) await saveVehicles(userId, { brands: input.brands });
  await refreshMechanicListing(userId);
  return serializeOwnProfile(await getProfileOrThrow(userId));
}

/**
 * Approve / reject a mechanic's verification (Jeffrey's review). Used by the admin panel
 * (admin API pending the admin UI) and by the dev tools.
 */
export async function reviewVerification(
  userId: string,
  decision: { approve: boolean; reason?: string; reviewedBy?: string },
) {
  const profile = await getProfileOrThrow(userId);
  const now = new Date();
  const status = decision.approve ? 'verified' : 'rejected';
  profile.verificationStatus = status;
  profile.verifiedAt = decision.approve ? now : undefined;
  profile.rejectionReason = decision.approve ? undefined : decision.reason;
  await profile.save();
  await VerificationDocument.updateMany(
    { mechanicId: userId, status: 'pending' },
    { status, reviewedAt: now, reviewedBy: decision.reviewedBy, note: decision.reason },
  );
  if (decision.approve)
    await Certification.updateMany({ mechanicId: userId, status: 'pending' }, { status: 'verified', reviewedAt: now });
  await refreshMechanicListing(userId);
  await notify(userId, 'verification_update', {
    title: decision.approve ? "You're verified!" : 'Verification needs attention',
    body: decision.approve
      ? 'Your expertise has been verified and your mechanic profile is live.'
      : (decision.reason ?? 'We could not verify your documents. Please upload them again.'),
  });
  return getVerification(userId);
}

export async function warmCatalog() {
  await listCatalog('specialty');
}
