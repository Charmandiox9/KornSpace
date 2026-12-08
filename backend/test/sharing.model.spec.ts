import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { PrismaService } from '../src/prisma/prisma.service';
import { databaseSkip, openDatabase, resetDatabase, seed } from './helpers/database.harness';

describe('Modelo de invitaciones de compartición (PostgreSQL)', { skip: databaseSkip }, () => {
  let prisma: PrismaService;

  before(async () => { prisma = await openDatabase(); });
  beforeEach(() => resetDatabase(prisma));
  after(() => prisma.$disconnect());

  const world = async () => {
    const owner = await seed.user(prisma, 'Ana', 'ana@example.test');
    const folder = await seed.folder(prisma, owner.id, 'Proyectos');
    const solo = await seed.file(prisma, owner.id, 'solo.txt');
    return { owner, folder, solo };
  };

  describe('restricciones del esquema', () => {
    it('rechaza invitaciones duplicadas por recurso y correo, y exige un único recurso', async () => {
      const { owner, folder, solo } = await world();
      const base = { email: 'nuevo@example.test', role: 'READER' as const, invitedById: owner.id, expiresAt: new Date(Date.now() + 1e6) };
      await prisma.shareInvitation.create({ data: { ...base, fileId: solo.id } });
      await assert.rejects(prisma.shareInvitation.create({ data: { ...base, fileId: solo.id } }), { code: 'P2002' });
      await prisma.shareInvitation.create({ data: { ...base, folderId: folder.id } });
      await assert.rejects(prisma.shareInvitation.create({ data: { ...base, folderId: folder.id } }), { code: 'P2002' });
      await assert.rejects(prisma.shareInvitation.create({ data: { ...base, email: 'otro@example.test' } }), /ShareInvitation_one_resource_check/u);
      await assert.rejects(prisma.shareInvitation.create({ data: { ...base, email: 'otro@example.test', fileId: solo.id, folderId: folder.id } }), /ShareInvitation_one_resource_check/u);
    });

    it('exige correo normalizado, fecha de caducidad posterior y un rol válido', async () => {
      const { owner, solo } = await world();
      const base = { role: 'READER' as const, invitedById: owner.id, fileId: solo.id };
      await assert.rejects(prisma.shareInvitation.create({ data: { ...base, email: 'Mayus@Example.test', expiresAt: new Date(Date.now() + 1e6) } }), /ShareInvitation_email_normalized_check/u);
      await assert.rejects(prisma.shareInvitation.create({ data: { ...base, email: 'ok@example.test', expiresAt: new Date(Date.now() - 1e6) } }), /ShareInvitation_expiry_check/u);
      await assert.rejects(prisma.$executeRawUnsafe(`INSERT INTO "ShareInvitation" ("id","email","role","fileId","invitedById","expiresAt") VALUES (gen_random_uuid(),'x@example.test','OWNER','${solo.id}','${owner.id}', now() + interval '1 day')`));
    });

    it('elimina las invitaciones al borrar el recurso y protege a los propietarios', async () => {
      const { owner, folder, solo } = await world();
      const base = { email: 'nuevo@example.test', role: 'EDITOR' as const, invitedById: owner.id, expiresAt: new Date(Date.now() + 1e6) };
      await prisma.shareInvitation.create({ data: { ...base, fileId: solo.id } });
      await prisma.shareInvitation.create({ data: { ...base, folderId: folder.id } });
      await assert.rejects(prisma.user.delete({ where: { id: owner.id } }), { code: 'P2003' }); // el propietario tiene archivos: Restrict
      await prisma.storedFile.delete({ where: { id: solo.id } });
      assert.equal(await prisma.shareInvitation.count({ where: { fileId: solo.id } }), 0);
      assert.equal(await prisma.shareInvitation.count(), 1);
    });
  });

});
