import { OAuth2Client } from 'google-auth-library';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/errors';
import type { AuthProvider } from '../users/user.model';

export interface SocialProfile {
  provider: AuthProvider;
  providerId: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
}

const googleClient = new OAuth2Client();
const appleJwks = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

async function verifyGoogle(idToken: string): Promise<SocialProfile> {
  if (!env.GOOGLE_CLIENT_IDS.length) throw ApiError.badRequest('Google sign-in is not configured', 'SOCIAL_DISABLED');
  try {
    const ticket = await googleClient.verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_IDS });
    const p = ticket.getPayload();
    if (!p?.sub) throw new Error('no subject');
    return {
      provider: 'google',
      providerId: p.sub,
      email: p.email?.toLowerCase(),
      emailVerified: Boolean(p.email_verified),
      name: p.name,
    };
  } catch {
    throw ApiError.unauthorized('Google sign-in failed', 'SOCIAL_TOKEN_INVALID');
  }
}

async function verifyApple(idToken: string): Promise<SocialProfile> {
  if (!env.APPLE_CLIENT_IDS.length) throw ApiError.badRequest('Apple sign-in is not configured', 'SOCIAL_DISABLED');
  try {
    const { payload } = await jwtVerify(idToken, appleJwks, {
      issuer: 'https://appleid.apple.com',
      audience: env.APPLE_CLIENT_IDS,
    });
    if (!payload.sub) throw new Error('no subject');
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : undefined;
    const verified = payload.email_verified === true || payload.email_verified === 'true';
    return { provider: 'apple', providerId: payload.sub, email, emailVerified: verified };
  } catch {
    throw ApiError.unauthorized('Apple sign-in failed', 'SOCIAL_TOKEN_INVALID');
  }
}

/** Replaceable in tests. */
export const socialVerifiers: Record<AuthProvider, (idToken: string) => Promise<SocialProfile>> = {
  google: verifyGoogle,
  apple: verifyApple,
};
