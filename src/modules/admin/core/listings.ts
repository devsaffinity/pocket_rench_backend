import { refreshMechanicListing } from '../../mechanics/listing';
import { MechanicProfile } from '../../mechanics/mechanic.model';

/** Recomputes search visibility and starting price for every mechanic (after a global change). */
export async function refreshAllListings() {
  const ids = await MechanicProfile.find({}, { userId: 1 }).lean();
  for (const { userId } of ids) await refreshMechanicListing(userId);
  return ids.length;
}
