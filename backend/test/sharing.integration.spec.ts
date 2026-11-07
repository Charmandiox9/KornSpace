import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { fileAccess } from '../src/files/file-policy';
import { FileLibraryService } from '../src/files/file-library.service';
import { FoldersService } from '../src/folders/folders.service';
import { folderAccess } from '../src/folders/folder-policy';
import type { PrismaService } from '../src/prisma/prisma.service';
import { INVITATION_TTL_DAYS, SharingService, looksLikeEmail, normalizeEmail } from '../src/sharing/sharing.service';
import { databaseSkip, openDatabase, resetDatabase, seed } from './helpers/database.harness';

describe('Normalización de identificadores de compartición', () => {
  it('normaliza el correo y rechaza valores sin forma de correo', () => {
    assert.equal(normalizeEmail('  Ana.Perez@Example.TEST '), 'ana.perez@example.test');
    for (const invalid of ['', 'ab', 'sin-arroba', 'a@b', 'a b@c.d', `${'x'.repeat(251)}@e.cl`]) assert.equal(normalizeEmail(invalid), null);
  });
  it('distingue un correo de un nombre de usuario con @', () => {
    assert.equal(looksLikeEmail('ana@example.test'), true);
    assert.equal(looksLikeEmail('@ana'), false);
    assert.equal(looksLikeEmail('ana'), false);
  });
});

describe('Modelo y servicio de invitaciones (PostgreSQL)', { skip: databaseSkip }, () => {
  let prisma: PrismaService;
  let sharing: SharingService;
  let library: FileLibraryService;
  let folders: FoldersService;

  before(async () => {
    prisma = await openDatabase();
    sharing = new SharingService(prisma);
    library = new FileLibraryService(prisma, sharing);
    folders = new FoldersService(prisma, sharing);
  });
  beforeEach(() => resetDatabase(prisma));
  after(() => prisma.$disconnect());

  const world = async () => {
    const owner = await seed.user(prisma, 'Ana', 'ana@example.test');
    const bruno = await seed.user(prisma, 'Bruno', 'bruno@example.test');
    const folder = await seed.folder(prisma, owner.id, 'Proyectos');
    const inner = await seed.file(prisma, owner.id, 'informe.pdf', folder.id);
    const solo = await seed.file(prisma, owner.id, 'solo.txt');
    return { owner, bruno, folder, inner, solo };
  };
  const denied = (promise: Promise<unknown>) => assert.rejects(promise, NotFoundException);

  describe('compartir archivos', () => {
    it('concede a una cuenta existente (correo sin importar mayúsculas o @usuario) y devuelve GRANTED', async () => {
      const { owner, bruno, solo } = await world();
      const byMail = await library.grant(solo.id, owner.id, 'BRUNO@example.test', 'READER');
      assert.deepEqual({ status: byMail.status, userId: byMail.userId, role: byMail.role, invitationId: byMail.invitationId }, { status: 'GRANTED', userId: bruno.id, role: 'READER', invitationId: null });
      const byUser = await library.grant(solo.id, owner.id, '@bruno', 'EDITOR');
      assert.equal(byUser.status, 'GRANTED');
      assert.equal((await fileAccess(prisma, solo.id, bruno.id)).role, 'EDITOR');
      assert.equal(await prisma.shareInvitation.count(), 0);
    });

    it('deja una invitación de 30 días para un correo sin cuenta y la renueva sin duplicarla', async () => {
      const { owner, solo } = await world();
      const first = await library.grant(solo.id, owner.id, '  Nueva.Persona@Example.TEST ', 'READER');
      assert.equal(first.status, 'INVITED');
      assert.equal(first.userId, null);
      assert.equal(first.email, 'nueva.persona@example.test');
      const days = (new Date(first.expiresAt!).getTime() - Date.now()) / 86_400_000;
      assert.ok(days > INVITATION_TTL_DAYS - 0.01 && days <= INVITATION_TTL_DAYS);

      const second = await library.grant(solo.id, owner.id, 'nueva.persona@example.test', 'EDITOR');
      assert.equal(second.invitationId, first.invitationId);
      const pending = await library.listInvitations(solo.id, owner.id);
      assert.equal(pending.length, 1);
      assert.equal(pending[0].role, 'EDITOR');
    });

    it('valida destinatario y rol: sin cuenta por usuario, correo inválido, uno mismo o recipientId desactualizado', async () => {
      const { owner, bruno, solo } = await world();
      await assert.rejects(library.grant(solo.id, owner.id, '@nadie', 'READER'), NotFoundException);
      await assert.rejects(library.grant(solo.id, owner.id, 'sin-arroba-valido@', 'READER'), BadRequestException);
      await assert.rejects(library.grant(solo.id, owner.id, 'ab', 'READER'), BadRequestException);
      await assert.rejects(library.grant(solo.id, owner.id, 'ANA@example.test', 'READER'), BadRequestException);
      await assert.rejects(library.grant(solo.id, owner.id, '@ana', 'READER'), NotFoundException);
      await assert.rejects(library.grant(solo.id, owner.id, 'otra@example.test', 'READER', bruno.id), NotFoundException);
      await assert.rejects(library.grant(solo.id, owner.id, 'bruno@example.test', 'READER', owner.id), ConflictException);
      assert.equal(await prisma.shareInvitation.count(), 0);
    });

    it('sólo el propietario invita, lista y cancela, y no revela la existencia del recurso', async () => {
      const { owner, bruno, solo } = await world();
      await seed.grantFile(prisma, solo.id, bruno.id, 'EDITOR');
      await denied(library.grant(solo.id, bruno.id, 'otra@example.test', 'READER'));
      await denied(library.grant('00000000-0000-4000-8000-00000000dead', owner.id, 'otra@example.test', 'READER'));
      const invited = await library.grant(solo.id, owner.id, 'otra@example.test', 'READER');
      await denied(library.listInvitations(solo.id, bruno.id));
      await denied(library.revokeInvitation(solo.id, bruno.id, invited.invitationId!));
      assert.equal((await library.listInvitations(solo.id, owner.id)).length, 1);
      await library.revokeInvitation(solo.id, owner.id, invited.invitationId!);
      assert.equal((await library.listInvitations(solo.id, owner.id)).length, 0);
      await denied(library.revokeInvitation(solo.id, owner.id, invited.invitationId!));
    });

    it('no lista invitaciones caducadas ni de otro recurso al cancelar', async () => {
      const { owner, solo, inner } = await world();
      const expired = await prisma.shareInvitation.create({ data: { email: 'viejo@example.test', role: 'READER', fileId: solo.id, invitedById: owner.id, createdAt: new Date(Date.now() - 40 * 86_400_000), expiresAt: new Date(Date.now() - 10 * 86_400_000) } });
      assert.deepEqual(await library.listInvitations(solo.id, owner.id), []);
      await denied(library.revokeInvitation(inner.id, owner.id, expired.id));
    });
  });

  describe('compartir carpetas', () => {
    it('invita por correo sin cuenta, concede a cuentas existentes y respeta la propiedad', async () => {
      const { owner, bruno, folder } = await world();
      const granted = await folders.grantEditor(folder.id, owner.id, 'bruno@example.test', 'READER');
      assert.deepEqual({ status: granted.status, userId: granted.userId }, { status: 'GRANTED', userId: bruno.id });
      const invited = await folders.grantEditor(folder.id, owner.id, 'Clara@Example.test', 'EDITOR');
      assert.equal(invited.status, 'INVITED');
      assert.equal((await folders.listInvitations(folder.id, owner.id))[0].email, 'clara@example.test');
      await assert.rejects(folders.grantEditor(folder.id, bruno.id, 'otra@example.test', 'READER'), NotFoundException);
      await assert.rejects(folders.listInvitations(folder.id, bruno.id), NotFoundException);
      await assert.rejects(folders.grantEditor(folder.id, owner.id, 'ana@example.test', 'READER'), BadRequestException);
      await folders.revokeInvitation(folder.id, owner.id, invited.invitationId!);
      assert.equal((await folders.listInvitations(folder.id, owner.id)).length, 0);
      await assert.rejects(folders.revokeInvitation(folder.id, owner.id, invited.invitationId!), NotFoundException);
    });
  });

  describe('resolución al iniciar sesión', () => {
    it('convierte las invitaciones vigentes en permisos (archivo y carpeta heredada) y las consume', async () => {
      const { owner, folder, inner, solo } = await world();
      await library.grant(solo.id, owner.id, 'clara@example.test', 'READER');
      await folders.grantEditor(folder.id, owner.id, 'CLARA@example.test', 'EDITOR');
      const clara = await seed.user(prisma, 'Clara', 'clara@example.test');
      await denied(Promise.resolve().then(() => fileAccess(prisma, solo.id, clara.id)));

      assert.equal(await sharing.claimForUser({ id: clara.id, email: 'Clara@Example.test' }), 2);
      assert.equal((await fileAccess(prisma, solo.id, clara.id)).role, 'READER');
      assert.equal((await fileAccess(prisma, inner.id, clara.id)).role, 'EDITOR'); // heredado de la carpeta
      assert.equal((await folderAccess(prisma, folder.id, clara.id)).role, 'EDITOR');
      assert.equal(await prisma.shareInvitation.count(), 0);
      assert.equal(await sharing.claimForUser({ id: clara.id, email: 'clara@example.test' }), 0); // idempotente
    });

    it('no concede invitaciones caducadas, no rebaja permisos y no se la aplica al propietario', async () => {
      const { owner, solo, inner, folder } = await world();
      await prisma.shareInvitation.create({ data: { email: 'clara@example.test', role: 'EDITOR', fileId: solo.id, invitedById: owner.id, createdAt: new Date(Date.now() - 40 * 86_400_000), expiresAt: new Date(Date.now() - 1000) } });
      await prisma.shareInvitation.create({ data: { email: 'clara@example.test', role: 'READER', fileId: inner.id, invitedById: owner.id, expiresAt: new Date(Date.now() + 1e6) } });
      await prisma.shareInvitation.create({ data: { email: 'ana@example.test', role: 'READER', folderId: folder.id, invitedById: owner.id, expiresAt: new Date(Date.now() + 1e6) } });
      const clara = await seed.user(prisma, 'Clara', 'clara@example.test');
      await seed.grantFile(prisma, inner.id, clara.id, 'EDITOR');

      assert.equal(await sharing.claimForUser({ id: clara.id, email: clara.email }), 1);
      await denied(Promise.resolve().then(() => fileAccess(prisma, solo.id, clara.id)));
      assert.equal((await fileAccess(prisma, inner.id, clara.id)).role, 'EDITOR');
      assert.equal(await sharing.claimForUser({ id: owner.id, email: owner.email }), 0);
      assert.equal(await prisma.folderPermission.count({ where: { userId: owner.id } }), 0);
      assert.equal(await prisma.shareInvitation.count(), 0); // vigentes y caducadas se consumen/descartan
    });

    it('una invitación cancelada no concede nada y una cuenta distinta no la recibe', async () => {
      const { owner, solo } = await world();
      const invited = await library.grant(solo.id, owner.id, 'clara@example.test', 'READER');
      const intruder = await seed.user(prisma, 'Intruso', 'intruso@example.test');
      assert.equal(await sharing.claimForUser({ id: intruder.id, email: intruder.email }), 0);
      await library.revokeInvitation(solo.id, owner.id, invited.invitationId!);
      const clara = await seed.user(prisma, 'Clara', 'clara@example.test');
      assert.equal(await sharing.claimForUser({ id: clara.id, email: clara.email }), 0);
      assert.equal(await prisma.filePermission.count({ where: { userId: clara.id } }), 0);
    });

    it('ignora archivos enviados a la papelera y correos inválidos', async () => {
      const { owner } = await world();
      const trashed = await seed.file(prisma, owner.id, 'papelera.txt', null, { deletedAt: new Date() });
      await prisma.shareInvitation.create({ data: { email: 'clara@example.test', role: 'READER', fileId: trashed.id, invitedById: owner.id, expiresAt: new Date(Date.now() + 1e6) } });
      const clara = await seed.user(prisma, 'Clara', 'clara@example.test');
      assert.equal(await sharing.claimForUser({ id: clara.id, email: 'clara@example.test' }), 0);
      assert.equal(await sharing.claimForUser({ id: clara.id, email: 'no-es-correo' }), 0);
    });
  });
});
