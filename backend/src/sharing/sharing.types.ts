import type { FileRole } from '@prisma/client';

export type SharedResourceKind = 'file' | 'folder';

export interface SharedResource {
  kind: SharedResourceKind;
  id: string;
}

export interface InvitationView {
  id: string;
  email: string;
  role: FileRole;
  createdAt: string;
  expiresAt: string;
}

export interface GrantResult {
  /** GRANTED: la cuenta existe y el permiso quedó activo. INVITED: invitación pendiente por correo. */
  status: 'GRANTED' | 'INVITED';
  role: FileRole;
  userId: string | null;
  invitationId: string | null;
  email: string | null;
  expiresAt: string | null;
}
