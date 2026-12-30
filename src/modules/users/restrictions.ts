import type { Types } from 'mongoose';
import { ApiError } from '../../utils/errors';
import { User } from './user.model';

interface StatusFields {
  _id: Types.ObjectId | string;
  status: string;
  suspendedUntil?: Date | null;
}

/** True while an admin suspension is in force. Expired suspensions are lifted lazily. */
export function isSuspendedNow(user: StatusFields): boolean {
  return user.status === 'suspended' && Boolean(user.suspendedUntil && user.suspendedUntil > new Date());
}

/**
 * Error to return when a blocked or suspended account tries to use the app, or null when allowed.
 * Lifts a suspension whose end date has passed.
 */
export async function accountRestriction(user: StatusFields): Promise<ApiError | null> {
  if (user.status === 'blocked') return ApiError.forbidden('Your account has been suspended', 'ACCOUNT_BLOCKED');
  if (user.status === 'suspended') {
    if (isSuspendedNow(user)) {
      return new ApiError(403, 'ACCOUNT_SUSPENDED', 'Your account is temporarily suspended', {
        suspendedUntil: user.suspendedUntil!.toISOString(),
      });
    }
    await User.updateOne({ _id: user._id, status: 'suspended' }, { status: 'active', suspendedUntil: null });
  }
  return null;
}
