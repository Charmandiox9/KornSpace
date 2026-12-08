import { moveResource } from '../common/move-resource';
import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { folderAccess, folderPermissionRows, accessibleFolderIds, inheritedFolderRole, strongestRole, type ResourcePermission } from '../folders/folder-policy';
import type { FileRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { authorizeFile } from '../authorization/resource-policy';
import { fileAccess, nameConflict, validateFileName } from './file-policy';
import type { ShareRecipient } from './file.types';
import { looksLikeEmail, SharingService } from '../sharing/sharing.service';
import type { GrantResult, InvitationView } from '../sharing/sharing.types';

export interface LibraryFilters {
  search?: string;
  kind?: string;
  ownerId?: string;
  modifiedAfter?: string;
  folderId?: string;
  recent?: boolean;
  shared?: boolean;
}

@Injectable()
export class FileLibraryService {
  constructor(private readonly prisma: PrismaService, private readonly sharing: SharingService = new SharingService(prisma)) {}

  move(id: string, userId: string, destinationId: string | null): Promise<void> {
    return moveResource(this.prisma, 'files', id, userId, destinationId);
  }

  async storage(userId: string) {
    const records = await this.prisma.storedFile.findMany({ where: { ownerId: userId }, include: { folder: { select: { id: true, name: true } } }, orderBy: [{ sizeBytes: 'desc' }, { id: 'asc' }] });
    return {
      totalBytes: Number(records.reduce((sum, file) => sum + file.sizeBytes, 0n)),
      trashBytes: Number(records.filter((file) => file.deletedAt).reduce((sum, file) => sum + file.sizeBytes, 0n)),
      files: records.map((file) => ({ id: file.id, name: file.name, description: file.description, contentType: file.contentType, sizeBytes: Number(file.sizeBytes), status: file.status, checksum: file.checksum, createdAt: file.createdAt.toISOString(), updatedAt: file.updatedAt.toISOString(), deletedAt: file.deletedAt?.toISOString() ?? null, ownerId: userId, ownerName: '', folderId: file.folderId, folderName: file.folder?.name ?? null, permission: 'OWNER', openedAt: null })),
    };
  }

  async checkName(userId: string, value: string, folderId: string | null) {
    const name = validateFileName(value);
    if (folderId) userId = (await folderAccess(this.prisma, folderId, userId, true)).folder.ownerId;
    const conflict = await this.prisma.storedFile.findFirst({ where: { ownerId: userId, folderId, name, deletedAt: null } });
    if (conflict) nameConflict(conflict);
    return { available: true };
  }

  async rename(id: string, userId: string, value: string, replaceId?: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const { file } = await fileAccess(tx, id, userId, true);
        if (file.deletedAt || file.deletionPending) throw new NotFoundException('No se encontró el archivo.');
        const name = validateFileName(value);
        const conflict = await tx.storedFile.findFirst({ where: { ownerId: file.ownerId, folderId: file.folderId, name, deletedAt: null, id: { not: id } } });
        if (conflict) {
          await fileAccess(tx, conflict.id, userId, true);
          if (replaceId !== conflict.id) nameConflict(conflict);
          await tx.storedFile.update({ where: { id: conflict.id }, data: { deletedAt: new Date() } });
        }
        const result = await tx.storedFile.update({ where: { id }, data: { name } });
        const actor = await tx.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
        await tx.resourceActivity.create({ data: { resourceType: 'FILE', resourceId: id, fileId: id, actorId: userId, actorName: actor?.name ?? actor?.email ?? '', action: 'RENAMED', detail: name } });
        return { id: result.id, name: result.name, updatedAt: result.updatedAt.toISOString() };
      });
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
        const source = await fileAccess(this.prisma, id, userId, true);
        const current = await this.prisma.storedFile.findFirst({ where: { ownerId: source.file.ownerId, folderId: source.file.folderId, name: value.trim(), deletedAt: null, id: { not: id } } });
        if (current) await fileAccess(this.prisma, current.id, userId, true);
        nameConflict(current);
      }
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('No fue posible renombrar el archivo.');
    }
  }

  /** Metadatos de un archivo accesible; no expone la clave de S3 ni papelera de otros. */
  async fileMetadata(id: string, userId: string) {
    const { file, role } = await authorizeFile(this.prisma, id, userId, 'view');
    if (file.deletedAt || file.deletionPending) throw new NotFoundException('No se encontró el archivo solicitado.');
    return {
      id: file.id, name: file.name, contentType: file.contentType, sizeBytes: Number(file.sizeBytes), status: file.status, checksum: file.checksum,
      createdAt: file.createdAt.toISOString(), updatedAt: file.updatedAt.toISOString(), ownerId: file.ownerId, folderId: file.folderId, permission: role,
    };
  }

  async recordAccess(id: string, userId: string): Promise<void> {
    const { file } = await fileAccess(this.prisma, id, userId);
    if (file.deletedAt || file.deletionPending || file.status !== 'AVAILABLE') throw new NotFoundException('No se encontró el archivo.');
    await this.prisma.fileVisit.upsert({ where: { fileId_userId: { fileId: id, userId } }, create: { fileId: id, userId }, update: { openedAt: new Date() } });
  }

  async updateDescription(id: string, userId: string, value: string) {
    const { file } = await fileAccess(this.prisma, id, userId, true);
    if (file.deletedAt || file.deletionPending) throw new NotFoundException('No se encontró el archivo.');
    const result = await this.prisma.storedFile.update({ where: { id }, data: { description: value.trim() || null } });
    const actor = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
    await this.prisma.resourceActivity.create({ data: { resourceType: 'FILE', resourceId: id, fileId: id, actorId: userId, actorName: actor?.name ?? actor?.email ?? '', action: 'DESCRIPTION_UPDATED' } });
    return { id: result.id, description: result.description, updatedAt: result.updatedAt.toISOString() };
  }

  async activity(id: string, userId: string) {
    const { file } = await fileAccess(this.prisma, id, userId);
    if (file.deletionPending) throw new NotFoundException('No se encontró el archivo.');
    const cutoff = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    await this.prisma.resourceActivity.deleteMany({ where: { OR: [{ createdAt: { lt: cutoff } }, { action: 'OPENED' }] } });
    return this.prisma.resourceActivity.findMany({ where: { resourceType: 'FILE', resourceId: id, action: { not: 'OPENED' }, createdAt: { gte: cutoff } }, orderBy: { createdAt: 'desc' }, take: 100 });
  }

  private async ownedFile(id: string, ownerId: string) {
    const file = await this.prisma.storedFile.findFirst({ where: { id, ownerId, deletedAt: null, deletionPending: false } });
    if (!file) throw new NotFoundException('No se encontró el archivo.');
    return file;
  }

  /** Cuentas que coinciden exactamente con el correo o usuario; nunca coincidencias parciales. */
  private async findRecipients(userId: string, identifier: string): Promise<ShareRecipient[]> {
    const emailLookup = looksLikeEmail(identifier);
    const users = await this.prisma.user.findMany({
      where: { id: { not: userId }, ...(emailLookup ? { email: { equals: identifier, mode: 'insensitive' } } : { username: { equals: identifier.replace(/^@/u, ''), mode: 'insensitive' } }) },
      select: { id: true, username: true, email: true, name: true }, take: 2,
    });
    return users.map((user) => ({ userId: user.id, username: user.username, email: user.email, name: user.name }));
  }

  private cleanIdentifier(identifier: string): string {
    const value = identifier.trim();
    if (value.length < 3 || value.length > 255) throw new BadRequestException('Indica un correo o nombre de usuario válido.');
    return value;
  }

  async resolveRecipient(id: string, userId: string, identifier: string): Promise<ShareRecipient> {
    await this.ownedFile(id, userId);
    const recipients = await this.findRecipients(userId, this.cleanIdentifier(identifier));
    if (recipients.length !== 1) throw new NotFoundException('No se encontró un destinatario válido.');
    return recipients[0];
  }

  /**
   * Concede lectura o edición. Si el identificador es un correo sin cuenta, deja una
   * invitación pendiente de 30 días que se resuelve al iniciar sesión con ese correo.
   */
  async grant(id: string, userId: string, identifier: string, role: 'READER' | 'EDITOR', expectedRecipientId?: string): Promise<GrantResult> {
    await this.ownedFile(id, userId);
    const value = this.cleanIdentifier(identifier);
    const recipients = await this.findRecipients(userId, value);
    if (recipients.length === 0 && looksLikeEmail(value) && !expectedRecipientId) return this.sharing.invite({ kind: 'file', id }, userId, value, role);
    if (recipients.length !== 1) throw new NotFoundException('No se encontró un destinatario válido.');
    const recipient = recipients[0];
    if (expectedRecipientId && recipient.userId !== expectedRecipientId) throw new ConflictException('El destinatario cambió. Compruébalo antes de compartir.');
    const permission = await this.prisma.filePermission.upsert({ where: { fileId_userId: { fileId: id, userId: recipient.userId } }, create: { fileId: id, userId: recipient.userId, role }, update: { role }, select: { userId: true, role: true } });
    await this.writeActivity(id, userId, 'ACCESS_GRANTED', role);
    return { status: 'GRANTED', role: permission.role, userId: permission.userId, invitationId: null, email: null, expiresAt: null };
  }

  async listInvitations(id: string, ownerId: string): Promise<InvitationView[]> {
    await this.ownedFile(id, ownerId);
    return this.sharing.listPending({ kind: 'file', id });
  }

  async revokeInvitation(id: string, ownerId: string, invitationId: string): Promise<void> {
    await this.ownedFile(id, ownerId);
    await this.sharing.revoke({ kind: 'file', id }, invitationId);
  }

  async listPermissions(id: string, ownerId: string): Promise<ResourcePermission[]> {
    // Owners can still inspect the access list for a file in their trash. Mutation
    // endpoints continue to reject trashed files, so this only restores metadata.
    const file = await this.prisma.storedFile.findFirst({ where: { id, ownerId } });
    if (!file) throw new NotFoundException('No se encontró el archivo.');
    const grants = await this.prisma.filePermission.findMany({ where: { fileId: id }, include: { user: { select: { name: true, email: true, username: true, pictureUrl: true } } } });
    const direct: ResourcePermission[] = grants.map((grant) => ({ userId: grant.userId, name: grant.user.name, pictureUrl: grant.user.pictureUrl, email: grant.user.email, username: grant.user.username, role: grant.role, inherited: false, sourceId: file.id, sourceName: file.name }));
    const inherited = file.folderId ? (await folderPermissionRows(this.prisma, file.folderId)).map((grant) => ({ ...grant, inherited: true })) : [];
    return [...direct, ...inherited];
  }

  async updatePermission(id: string, ownerId: string, userId: string, role: FileRole): Promise<void> {
    if (!await this.prisma.storedFile.findFirst({ where: { id, ownerId, deletedAt: null } })) throw new NotFoundException('No se encontró el archivo.');
    const result = await this.prisma.filePermission.updateMany({ where: { fileId: id, userId }, data: { role } });
    if (!result.count) throw new NotFoundException('No se encontró el permiso directo.');
    await this.writeActivity(id, ownerId, 'ACCESS_UPDATED', role);
  }

  async revoke(id: string, ownerId: string, userId: string): Promise<void> {
    if (!await this.prisma.storedFile.findFirst({ where: { id, ownerId, deletedAt: null } })) throw new NotFoundException('No se encontró el archivo.');
    const result = await this.prisma.filePermission.deleteMany({ where: { fileId: id, userId } });
    if (result.count) await this.writeActivity(id, ownerId, 'ACCESS_REVOKED', null);
  }

  async browse(userId: string, filters: LibraryFilters = {}) {
    const recent = filters.recent ? await this.prisma.fileVisit.findMany({ where: { userId }, orderBy: { openedAt: 'desc' }, select: { fileId: true }, take: 200 }) : null;
    const folderIds = await accessibleFolderIds(this.prisma, userId);
    const files = await this.prisma.storedFile.findMany({
      where: {
        deletedAt: null, deletionPending: false,
        OR: [{ ownerId: userId }, { permissions: { some: { userId } } }, { folderId: { in: folderIds } }],
        ...(filters.shared ? { ownerId: { not: userId } } : filters.ownerId ? { ownerId: filters.ownerId } : {}),
        ...(filters.search ? { name: { contains: filters.search, mode: 'insensitive' as const } } : {}),
        ...(filters.kind === 'document' ? { AND: [{ OR: ['application/pdf', 'application/json', 'application/xml', 'application/msword', 'application/rtf', 'application/vnd.openxmlformats-officedocument', 'application/vnd.ms-', 'application/vnd.oasis'].map((prefix) => ({ contentType: { startsWith: prefix, mode: 'insensitive' as const } })) }] } : filters.kind ? { contentType: { startsWith: `${filters.kind}/` } } : {}),
        ...(filters.modifiedAfter ? { updatedAt: { gte: new Date(filters.modifiedAfter) } } : {}),
        ...(filters.folderId ? { folderId: filters.folderId === 'root' ? null : filters.folderId } : {}),
        ...(recent ? { id: { in: recent.map((visit) => visit.fileId) } } : {}),
      },
      include: { owner: { select: { id: true, name: true, email: true } }, folder: { select: { id: true, name: true } }, permissions: { where: { userId }, select: { role: true } }, visits: { where: { userId }, select: { openedAt: true } } },
      orderBy: { updatedAt: 'desc' },
    });
    const folderRoles = new Map<string, Promise<FileRole | null>>();
    const roleForFolder = (folderId: string): Promise<FileRole | null> => {
      let role = folderRoles.get(folderId);
      if (!role) { role = inheritedFolderRole(this.prisma, folderId, userId); folderRoles.set(folderId, role); }
      return role;
    };
    return (await Promise.all(files.map(async (file) => ({
      id: file.id, name: file.name, description: file.description, contentType: file.contentType, sizeBytes: Number(file.sizeBytes), status: file.status,
      checksum: file.checksum, createdAt: file.createdAt.toISOString(), updatedAt: file.updatedAt.toISOString(), deletedAt: null,
      ownerId: file.ownerId, ownerName: file.owner?.name ?? file.owner?.email ?? '', folderId: file.folderId, folderName: file.folder?.name ?? null,
      permission: file.ownerId === userId ? 'OWNER' : strongestRole(file.permissions[0]?.role ?? null, file.folderId ? await roleForFolder(file.folderId) : null) ?? 'READER',
      openedAt: file.visits[0]?.openedAt.toISOString() ?? null,
    })))).sort((a, b) => (b.openedAt ?? b.updatedAt).localeCompare(a.openedAt ?? a.updatedAt));
  }

  private async writeActivity(fileId: string, userId: string, action: string, detail: string | null): Promise<void> {
    try {
      const actor = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
      await this.prisma.resourceActivity.create({ data: { resourceType: 'FILE', resourceId: fileId, fileId, actorId: userId, actorName: actor?.name ?? actor?.email ?? '', action, detail } });
    } catch { /* Activity must not roll back a completed file operation. */ }
  }
}
