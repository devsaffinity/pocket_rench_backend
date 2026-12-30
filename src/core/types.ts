export const ROLES = ['customer', 'mechanic', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface AuthUser {
  id: string;
  role: Role;
}

/** Signed-in admin panel user (cookie session). */
export interface AdminAuth {
  id: string;
  name: string;
  email: string;
  roleId: string;
  permissions: string[];
  sessionId: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthUser;
    admin?: AdminAuth;
    rawBody?: Buffer;
  }
}
