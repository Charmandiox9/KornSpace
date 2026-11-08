import { ForbiddenException } from '@nestjs/common';
import type { FileRole } from '@prisma/client';
import { fileAccess } from '../files/file-policy';
import { folderAccess } from '../folders/folder-policy';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Matriz de autorización por recurso (docs/proyecto.md, "Matriz confirmada por recurso").
 * Es la única fuente de verdad: REST, GraphQL y las operaciones sobre S3 piden una
 * acción a estos helpers en lugar de decidir por su cuenta qué rol basta.
 */
export type AccessRole = 'OWNER' | FileRole;
export type ResourceAction = 'view' | 'download' | 'create' | 'rename' | 'delete' | 'managePermissions';
export type ResourceKind = 'file' | 'folder';

const RANK: Readonly<Record<AccessRole, number>> = { READER: 1, EDITOR: 2, OWNER: 3 };

/**
 * Rol mínimo que exige cada acción tal como está implementado hoy.
 *
 * Desviación conocida respecto a la matriz aprobada: ésta reserva `delete` al
 * propietario, pero la API, su documentación Swagger y las pruebas existentes
 * (files/folders) permiten que un editor envíe a la papelera o elimine carpetas
 * vacías. Se conserva ese comportamiento hasta que producto decida; la brecha
 * está registrada en `APPROVED_MATRIX_DEVIATIONS` y en una prueba marcada `todo`.
 */
export const REQUIRED_ROLE: Readonly<Record<ResourceAction, AccessRole>> = {
  view: 'READER',
  download: 'READER',
  create: 'EDITOR',
  rename: 'EDITOR',
  delete: 'EDITOR',
  managePermissions: 'OWNER',
};

/** Acciones en las que la implementación es más permisiva que la matriz aprobada. */
export const APPROVED_MATRIX_DEVIATIONS: Readonly<Partial<Record<ResourceAction, AccessRole>>> = { delete: 'OWNER' };

export function roleAllows(role: AccessRole, action: ResourceAction): boolean {
  return RANK[role] >= RANK[REQUIRED_ROLE[action]];
}

const noun: Readonly<Record<ResourceKind, string>> = { file: 'este archivo', folder: 'esta carpeta' };

/** Lanza 403 cuando el usuario ya puede ver el recurso pero su rol no cubre la acción. */
export function assertAllowed(role: AccessRole, action: ResourceAction, kind: ResourceKind): void {
  if (roleAllows(role, action)) return;
  throw new ForbiddenException(REQUIRED_ROLE[action] === 'OWNER'
    ? `Sólo el propietario puede realizar esta acción en ${noun[kind]}.`
    : `No tienes permiso para modificar ${noun[kind]}.`);
}

/**
 * Resuelve el rol efectivo (propietario, concesión directa o heredada) y exige la acción.
 * Un recurso ajeno o inexistente responde 404 igual, sin revelar si existe.
 */
export async function authorizeFile(prisma: Parameters<typeof fileAccess>[0], id: string, userId: string, action: ResourceAction) {
  const access = await fileAccess(prisma, id, userId);
  assertAllowed(access.role, action, 'file');
  return access;
}

export async function authorizeFolder(prisma: Pick<PrismaService, 'folder' | 'folderPermission'>, id: string, userId: string, action: ResourceAction) {
  const access = await folderAccess(prisma, id, userId);
  assertAllowed(access.role, action, 'folder');
  return access;
}
