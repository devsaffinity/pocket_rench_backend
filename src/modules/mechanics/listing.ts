import type { Types } from 'mongoose';
import { catalogNameMap, cityLabel, getCity } from '../catalog/catalog.service';
import { getSettings, type PlatformSettings } from '../system/settings.service';
import { isSuspendedNow } from '../users/restrictions';
import { User } from '../users/user.model';
import { MechanicProfile } from './mechanic.model';
import { Service, type ServiceKind } from './service.model';

/** Video and on-site services can be configured but not booked until the feature is switched on. */
export function isServiceKindBookable(kind: ServiceKind, settings: PlatformSettings): boolean {
  if (kind === 'video') return settings.features.videoConsultation;
  if (kind === 'on_site') return settings.features.onSiteVisit;
  return true;
}

/**
 * Recomputes everything derived on the mechanic profile: name/avatar/city copied from the user,
 * search visibility, starting price and search text. Call after any change that affects them.
 */
export async function refreshMechanicListing(userId: Types.ObjectId | string): Promise<void> {
  const [profile, user, services, settings] = await Promise.all([
    MechanicProfile.findOne({ userId }),
    User.findById(userId).lean(),
    Service.find({ mechanicId: userId, isActive: true, showOnProfile: true }).lean(),
    getSettings(),
  ]);
  if (!profile || !user) return;

  profile.displayName = user.fullName;
  profile.avatarKey = user.avatarKey;

  if (profile.cityId) {
    const city = await getCity(profile.cityId);
    profile.cityLabel = cityLabel(city) ?? undefined;
    profile.location = city?.location?.coordinates?.length
      ? { type: 'Point', coordinates: city.location.coordinates }
      : undefined;
  }

  const bookable = services.filter((s) => isServiceKindBookable(s.kind, settings));
  profile.startingPriceCents = bookable.length ? Math.min(...bookable.map((s) => s.priceCents)) : undefined;

  profile.isListed =
    profile.verificationStatus === 'verified' && (user.status === 'active' || (user.status === 'suspended' && !isSuspendedNow(user)));

  const [specialties, brands, trades] = await Promise.all([
    catalogNameMap('specialty'),
    catalogNameMap('brand'),
    catalogNameMap('trade'),
  ]);
  profile.searchText = [
    profile.displayName,
    profile.workshopName,
    profile.trade && trades.get(profile.trade),
    ...profile.specialties.map((s) => specialties.get(s) ?? s),
    ...profile.brands.map((b) => brands.get(b.brand) ?? b.brand),
    ...profile.skills,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  await profile.save();
}
