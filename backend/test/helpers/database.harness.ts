import type { FileRole } from '@prisma/client';
import { PrismaService } from '../../src/prisma/prisma.service';

/**
 * Las pruebas de integración usan PostgreSQL real para verificar claves foráneas,
 * unicidad y restricciones CHECK que un doble en memoria no reproduce. Sin
 * KORN_TEST_DATABASE_URL se omiten, de modo que `pnpm test` sigue funcionando sin base.
 *
 * Preparación local:
 *   DATABASE_URL=<url> DATABASE_URL_UNPOOLED=<url> pnpm prisma:migrate:deploy
 *   KORN_TEST_DATABASE_URL=<url> pnpm test
 * La base indicada se vacía entre pruebas: no uses una base con datos reales.
 */
export const testDatabaseUrl = process.env.KORN_TEST_DATABASE_URL;
export const databaseSkip: string | false = testDatabaseUrl ? false : 'Define KORN_TEST_DATABASE_URL para ejecutar las pruebas contra PostgreSQL.';

export async function openDatabase(): Promise<PrismaService> {
  const prisma = new PrismaService({ datasourceUrl: testDatabaseUrl });
  await prisma.$connect();
  const [table] = await prisma.$queryRaw<{ present: boolean }[]>`SELECT to_regclass('"ShareInvitation"') IS NOT NULL AS present`;
  if (!table?.present) throw new Error('La base de pruebas no tiene las migraciones aplicadas (falta ShareInvitation).');
  return prisma;
}

export async function resetDatabase(prisma: PrismaService): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "ShareInvitation", "FilePermission", "FolderPermission", "FileVisit", "FilePreference", "FolderPreference", "StoredFile", "Folder", "User" CASCADE');
}

let counter = 0;
const next = () => (counter += 1);

export const seed = {
  user: (prisma: PrismaService, name: string, email = `${name}@example.test`) =>
    prisma.user.create({ data: { googleSubject: `sub-${name}-${next()}`, email, name, username: name.toLowerCase().replace(/[^a-z0-9_]/gu, '') } }),
  folder: (prisma: PrismaService, ownerId: string, name: string, parentId: string | null = null) =>
    prisma.folder.create({ data: { ownerId, name, parentId } }),
  file: (prisma: PrismaService, ownerId: string, name: string, folderId: string | null = null, extra: { deletedAt?: Date } = {}) =>
    prisma.storedFile.create({ data: { ownerId, name, folderId, contentType: 'text/plain', sizeBytes: 4n, s3Key: `files/${next()}-${name}`, status: 'AVAILABLE', ...extra } }),
  grantFile: (prisma: PrismaService, fileId: string, userId: string, role: FileRole) =>
    prisma.filePermission.create({ data: { fileId, userId, role } }),
  grantFolder: (prisma: PrismaService, folderId: string, userId: string, role: FileRole) =>
    prisma.folderPermission.create({ data: { folderId, userId, role } }),
};
