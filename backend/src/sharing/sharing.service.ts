import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { FileRole } from '@prisma/client';
import { strongestRole } from '../folders/folder-policy';
import { PrismaService } from '../prisma/prisma.service';
import type { GrantResult, InvitationView, SharedResource } from './sharing.types';

export const INVITATION_TTL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** Subconjunto de Prisma que sirve tanto para el cliente como para una transacción. */
export type SharingClient = Pick<PrismaService, 'user' | 'shareInvitation' | 'filePermission' | 'folderPermission'>;

/** Devuelve el correo normalizado o null si no tiene forma de correo. */
export function normalizeEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return email.length >= 3 && email.length <= 255 && EMAIL_PATTERN.test(email) ? email : null;
}

/** Un identificador es un correo si contiene @ y no es la forma @usuario. */
export function looksLikeEmail(identifier: string): boolean {
  const value = identifier.trim();
  return value.includes('@') && !value.startsWith('@');
}

export function invitationExpiry(from: Date = new Date()): Date {
  return new Date(from.getTime() + INVITATION_TTL_DAYS * DAY_MS);
}

function toView(invitation: { id: string; email: string; role: FileRole; createdAt: Date; expiresAt: Date }): InvitationView {
  return { id: invitation.id, email: invitation.email, role: invitation.role, createdAt: invitation.createdAt.toISOString(), expiresAt: invitation.expiresAt.toISOString() };
}

const resourceWhere = (resource: SharedResource) => (resource.kind === 'file' ? { fileId: resource.id } : { folderId: resource.id });

@Injectable()
export class SharingService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Crea o renueva la invitación pendiente de un correo sin cuenta. El llamador ya
   * comprobó que quien invita es propietario del recurso.
   */
  async invite(resource: SharedResource, inviterId: string, rawEmail: string, role: FileRole, client: SharingClient = this.prisma): Promise<GrantResult> {
    const email = normalizeEmail(rawEmail);
    if (!email) throw new BadRequestException('Indica un correo válido.');
    const inviter = await client.user.findUnique({ where: { id: inviterId }, select: { email: true } });
    if (inviter && normalizeEmail(inviter.email) === email) throw new BadRequestException('No puedes compartir un elemento contigo mismo.');
    const existing = await client.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true } });
    if (existing) throw new ConflictException('El correo ya tiene una cuenta. Vuelve a intentar compartir.');

    const now = new Date();
    const expiresAt = invitationExpiry(now);
    const where = resource.kind === 'file' ? { fileId_email: { fileId: resource.id, email } } : { folderId_email: { folderId: resource.id, email } };
    const invitation = await client.shareInvitation.upsert({
      where,
      create: { email, role, invitedById: inviterId, expiresAt, createdAt: now, ...resourceWhere(resource) },
      update: { role, invitedById: inviterId, expiresAt, createdAt: now },
    });
    return { status: 'INVITED', role: invitation.role, userId: null, invitationId: invitation.id, email, expiresAt: invitation.expiresAt.toISOString() };
  }

  async listPending(resource: SharedResource, client: SharingClient = this.prisma): Promise<InvitationView[]> {
    const rows = await client.shareInvitation.findMany({ where: { ...resourceWhere(resource), expiresAt: { gt: new Date() } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return rows.map(toView);
  }

  async revoke(resource: SharedResource, invitationId: string, client: SharingClient = this.prisma): Promise<void> {
    const result = await client.shareInvitation.deleteMany({ where: { id: invitationId, ...resourceWhere(resource) } });
    if (!result.count) throw new NotFoundException('No se encontró la invitación.');
  }

  /**
   * Convierte las invitaciones vigentes de un correo verificado en permisos y las consume.
   * Nunca rebaja un permiso existente; las caducadas se descartan sin conceder nada.
   */
  async claimForUser(user: { id: string; email: string }): Promise<number> {
    const email = normalizeEmail(user.email);
    if (!email) return 0;
    return this.prisma.$transaction(async (tx) => {
      const invitations = await tx.shareInvitation.findMany({ where: { email }, include: { file: { select: { ownerId: true, deletedAt: true } }, folder: { select: { ownerId: true } } } });
      const now = new Date();
      let claimed = 0;
      for (const invitation of invitations) {
        const ownerId = invitation.file?.ownerId ?? invitation.folder?.ownerId ?? null;
        if (invitation.expiresAt <= now || ownerId === user.id || invitation.file?.deletedAt) continue;
        if (invitation.fileId) {
          const key = { fileId_userId: { fileId: invitation.fileId, userId: user.id } };
          const current = await tx.filePermission.findUnique({ where: key });
          const role = strongestRole(current?.role ?? null, invitation.role) ?? invitation.role;
          await tx.filePermission.upsert({ where: key, create: { fileId: invitation.fileId, userId: user.id, role }, update: { role } });
        } else if (invitation.folderId) {
          const key = { folderId_userId: { folderId: invitation.folderId, userId: user.id } };
          const current = await tx.folderPermission.findUnique({ where: key });
          const role = strongestRole(current?.role ?? null, invitation.role) ?? invitation.role;
          await tx.folderPermission.upsert({ where: key, create: { folderId: invitation.folderId, userId: user.id, role }, update: { role } });
        }
        claimed += 1;
      }
      if (invitations.length) await tx.shareInvitation.deleteMany({ where: { id: { in: invitations.map((invitation) => invitation.id) } } });
      return claimed;
    });
  }
}
