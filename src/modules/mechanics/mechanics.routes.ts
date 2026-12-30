import { z } from 'zod';
import { createRouter } from '../../core/router';
import { cents, csv, idParams, objectId, pageQuery, queryBool } from '../../utils/validation';
import * as mechanics from './mechanics.service';
import { OFFER_TYPES } from './offer.model';
import * as pricing from './pricing.service';
import * as search from './search.service';
import { SERVICE_KINDS } from './service.model';
import { VERIFICATION_DOC_TYPES } from './verification.model';

// ─── /mechanics/me: the signed-in mechanic ────────────────────

const me = createRouter('/mechanics/me', 'Mechanic: My profile');
const mechanicOnly = ['mechanic'] as ['mechanic'];
const slug = z.string().min(1).max(80);

me.get('/profile', {
  summary: 'My professional profile',
  auth: mechanicOnly,
  handler: async ({ user }) => mechanics.serializeOwnProfile(await mechanics.getProfileOrThrow(user.id)),
});

me.patch('/profile', {
  summary: 'Edit professional profile',
  auth: mechanicOnly,
  body: z
    .object({
      workshopName: z.string().trim().max(120),
      bio: z.string().trim().max(1000),
      trade: slug,
      yearsExperience: z.number().int().min(0).max(80),
      cityId: objectId,
      specialties: z.array(slug).min(1).max(20),
      primarySpecialty: slug,
      secondarySpecialty: slug.nullable(),
      brands: z.array(z.object({ brand: slug, areas: z.array(slug).max(20).optional() })).min(1).max(30),
      skills: z.array(slug).max(40),
    })
    .partial(),
  handler: ({ user, body }) => mechanics.updateProfile(user.id, body),
});

me.put('/onboarding/experience', {
  summary: 'Onboarding step 1: trade, years of experience, city, specialties',
  auth: mechanicOnly,
  body: z.object({
    trade: slug,
    yearsExperience: z.number().int().min(0).max(80),
    cityId: objectId,
    specialties: z.array(slug).min(1).max(20),
    workshopName: z.string().trim().max(120).optional(),
  }),
  handler: ({ user, body }) => mechanics.saveExperience(user.id, body),
});

me.put('/onboarding/vehicles', {
  summary: 'Onboarding step 2: vehicle brands (and optionally what you work on per brand)',
  auth: mechanicOnly,
  body: z.object({
    brands: z.array(z.object({ brand: slug, areas: z.array(slug).max(20).optional() })).min(1).max(30),
  }),
  handler: ({ user, body }) => mechanics.saveVehicles(user.id, body),
});

me.put('/onboarding/expertise', {
  summary: 'Onboarding step 3: certifications, skills & tools, service pricing',
  auth: mechanicOnly,
  body: z.object({
    certifications: z
      .array(
        z.union([
          z.object({ slug }),
          z.object({ name: z.string().trim().min(2).max(120) }).describe('Write-in certification'),
        ]),
      )
      .max(30),
    skills: z.array(slug).max(40),
    pricing: z.object({ standardCents: cents.min(100), urgentCents: cents.min(100), videoCents: cents.min(100).optional() }),
  }),
  handler: ({ user, body }) => mechanics.saveExpertise(user.id, body as Parameters<typeof mechanics.saveExpertise>[1]),
});

me.get('/verification', {
  summary: 'Verification status + submitted documents',
  auth: mechanicOnly,
  handler: ({ user }) => mechanics.getVerification(user.id),
});

me.post('/verification/documents', {
  summary: 'Attach a proof document (upload first with purpose=verification_document)',
  auth: mechanicOnly,
  status: 201,
  body: z.object({ type: z.enum(VERIFICATION_DOC_TYPES), mediaId: objectId }),
  handler: ({ user, body }) => mechanics.addVerificationDocument(user.id, body),
});

me.delete('/verification/documents/:id', {
  summary: 'Remove a proof document (not allowed once verified)',
  auth: mechanicOnly,
  params: idParams,
  handler: ({ user, params }) => mechanics.removeVerificationDocument(user.id, params.id),
});

me.post('/verification/submit', {
  summary: 'Onboarding step 4: submit for review (status becomes "pending")',
  auth: mechanicOnly,
  handler: ({ user }) => mechanics.submitVerification(user.id),
});

me.get('/certifications', {
  summary: 'Manage Certifications: list',
  auth: mechanicOnly,
  handler: ({ user }) => mechanics.listCertifications(user.id),
});

me.post('/certifications', {
  summary: 'Add a certification (from the list or written in), optionally with a document',
  auth: mechanicOnly,
  status: 201,
  body: z
    .object({
      slug: slug.optional(),
      name: z.string().trim().min(2).max(120).optional(),
      mediaId: objectId.optional().describe('Upload with purpose=certification'),
      expiresAt: z.iso.date().optional(),
    })
    .refine((b) => b.slug || b.name, 'Provide slug or name'),
  handler: ({ user, body }) => mechanics.addCertification(user.id, body),
});

me.delete('/certifications/:id', {
  summary: 'Remove a certification',
  auth: mechanicOnly,
  params: idParams,
  handler: ({ user, params }) => mechanics.removeCertification(user.id, params.id),
});

const serviceFields = {
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(200),
  priceCents: cents.min(100),
  replyWithinHours: z.number().int().min(1).max(168),
  showOnProfile: z.boolean(),
};

me.get('/services', {
  summary: 'Pricing tiers',
  auth: mechanicOnly,
  handler: ({ user }) => pricing.listMyServices(user.id),
});

me.post('/services', {
  summary: 'Add a tier ("Add Custom Tier", or a built-in one like On-Site Visit)',
  auth: mechanicOnly,
  status: 201,
  body: z.object({
    kind: z.enum(SERVICE_KINDS),
    name: serviceFields.name.optional(),
    description: serviceFields.description.optional(),
    priceCents: serviceFields.priceCents,
    replyWithinHours: serviceFields.replyWithinHours.optional(),
    showOnProfile: serviceFields.showOnProfile.optional(),
  }),
  handler: ({ user, body }) => pricing.createService(user.id, body),
});

me.patch('/services/:id', {
  summary: 'Edit a tier / toggle it on or off',
  auth: mechanicOnly,
  params: idParams,
  body: z.object({ ...serviceFields, isActive: z.boolean() }).partial(),
  handler: ({ user, params, body }) => pricing.updateService(user.id, params.id, body),
});

me.delete('/services/:id', {
  summary: 'Delete a custom tier',
  auth: mechanicOnly,
  params: idParams,
  handler: ({ user, params }) => pricing.deleteService(user.id, params.id),
});

const offerBody = z.object({
  type: z.enum(OFFER_TYPES).describe('bundle is not available yet'),
  title: z.string().trim().min(2).max(40),
  percentOff: z.number().int().min(1).max(90).optional(),
  amountOffCents: cents.min(100).optional(),
  serviceIds: z.array(objectId).min(1),
  audience: z.enum(['new_customers', 'everyone']).default('everyone'),
  usageLimit: z.number().int().min(1).nullable().optional().describe('null = unlimited'),
  startsAt: z.iso.datetime({ offset: true }).optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

me.get('/offers', {
  summary: 'My offers',
  auth: mechanicOnly,
  handler: ({ user }) => pricing.listMyOffers(user.id),
});

me.post('/offers', {
  summary: 'Create (publish) an offer',
  auth: mechanicOnly,
  status: 201,
  body: offerBody,
  handler: ({ user, body }) => pricing.createOffer(user.id, body),
});

me.patch('/offers/:id', {
  summary: 'Edit / pause an offer',
  auth: mechanicOnly,
  params: idParams,
  body: offerBody.partial().extend({ isActive: z.boolean().optional() }),
  handler: ({ user, params, body }) => pricing.updateOffer(user.id, params.id, body),
});

me.delete('/offers/:id', {
  summary: 'Delete an offer (offers already used are ended instead)',
  auth: mechanicOnly,
  params: idParams,
  handler: ({ user, params }) => pricing.deleteOffer(user.id, params.id),
});

// ─── Public: find a mechanic ──────────────────────────────────

const pub = createRouter('/mechanics', 'Find a mechanic');

export const searchFiltersSchema = z.object({
  q: z.string().trim().max(100).optional(),
  specialties: csv.optional().describe('Comma-separated specialty slugs'),
  nearMe: queryBool.optional().describe('Within radiusMiles (default 15) of lat/lng or your city'),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  radiusMiles: z.coerce.number().min(1).max(500).optional(),
  experience: z.enum(search.EXPERIENCE_FILTERS).optional(),
  minPriceCents: z.coerce.number().int().min(0).optional(),
  maxPriceCents: z.coerce.number().int().min(0).optional(),
  verifiedOnly: queryBool.optional().describe('Always true: only verified mechanics are listed'),
  sort: z.enum(search.SORTS).optional(),
});

pub.get('/', {
  summary: 'Search mechanics (Suggested Mechanics / Explore / filters)',
  auth: 'optional',
  query: searchFiltersSchema.extend(pageQuery.shape),
  handler: ({ query, optionalUser }) => {
    const { page, limit, verifiedOnly: _v, ...filters } = query;
    return search.searchMechanics(filters, page, limit, optionalUser?.id);
  },
});

pub.get('/:id', {
  summary: "A mechanic's public profile, with the prices the viewer would pay",
  auth: 'optional',
  params: idParams,
  handler: ({ params, optionalUser }) => search.getPublicProfile(params.id, optionalUser?.id),
});

// ─── Saved searches ───────────────────────────────────────────

const saved = createRouter('/saved-searches', 'Find a mechanic');

saved.get('/', {
  summary: 'My saved searches',
  auth: true,
  handler: ({ user }) => search.listSavedSearches(user.id),
});

saved.post('/', {
  summary: 'Save the current filters',
  auth: true,
  status: 201,
  body: z.object({
    name: z.string().trim().min(1).max(60),
    filters: z.object({
      q: z.string().max(100).optional(),
      specialties: z.array(z.string()).max(20).optional(),
      nearMe: z.boolean().optional(),
      radiusMiles: z.number().min(1).max(500).optional(),
      experience: z.enum(search.EXPERIENCE_FILTERS).optional(),
      minPriceCents: z.number().int().min(0).optional(),
      maxPriceCents: z.number().int().min(0).optional(),
      sort: z.enum(search.SORTS).optional(),
    }),
  }),
  handler: ({ user, body }) => search.createSavedSearch(user.id, body.name, body.filters),
});

saved.delete('/:id', {
  summary: 'Delete a saved search',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => search.deleteSavedSearch(user.id, params.id),
});

export const mechanicsMeRouter = me;
export const mechanicsPublicRouter = pub;
export const savedSearchRouter = saved;
