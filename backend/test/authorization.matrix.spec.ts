import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { FileRole } from '@prisma/client';
import { APPROVED_MATRIX_DEVIATIONS, REQUIRED_ROLE, assertAllowed, roleAllows, type AccessRole, type ResourceAction } from '../src/authorization/resource-policy';
import { FileLibraryService } from '../src/files/file-library.service';
import { FilesService } from '../src/files/files.service';
import { FoldersService } from '../src/folders/folders.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import { databaseSkip, openDatabase, resetDatabase, seed } from './helpers/database.harness';

type Actor = 'owner' | 'editor' | 'reader' | 'stranger';
const actors: Actor[] = ['owner', 'editor', 'reader', 'stranger'];
const roleOf: Record<Actor, AccessRole | null> = { owner: 'OWNER', editor: 'EDITOR', reader: 'READER', stranger: null };

/** Resultado esperado: 404 si no ve el recurso, 403 si lo ve pero no alcanza el rol, ok si alcanza. */
function expected(actor: Actor, action: ResourceAction): 'ok' | 'forbidden' | 'notFound' {
  const role = roleOf[actor];
  if (!role) return 'notFound';
  return roleAllows(role, action) ? 'ok' : 'forbidden';
}

async function outcome(call: () => Promise<unknown>): Promise<'ok' | 'forbidden' | 'notFound'> {
  try { await call(); return 'ok'; } catch (error: unknown) {
    if (error instanceof ForbiddenException) return 'forbidden';
    if (error instanceof NotFoundException) return 'notFound';
    throw error;
  }
}

describe('Matriz de roles (función pura)', () => {
  it('cubre todas las acciones y ordena propietario > editor > lector', () => {
    const matrix = Object.fromEntries((['OWNER', 'EDITOR', 'READER'] as AccessRole[]).map((role) => [role, (Object.keys(REQUIRED_ROLE) as ResourceAction[]).filter((action) => roleAllows(role, action))]));
    assert.deepEqual(matrix.READER, ['view', 'download']);
    assert.deepEqual(matrix.EDITOR, ['view', 'download', 'create', 'rename', 'delete']);
    assert.deepEqual(matrix.OWNER, ['view', 'download', 'create', 'rename', 'delete', 'managePermissions']);
  });
  it('lanza 403 con mensajes distintos para modificar y para acciones de propietario', () => {
    assert.throws(() => assertAllowed('READER', 'rename', 'file'), { message: 'No tienes permiso para modificar este archivo.' });
    assert.throws(() => assertAllowed('EDITOR', 'managePermissions', 'folder'), { message: 'Sólo el propietario puede realizar esta acción en esta carpeta.' });
    assert.doesNotThrow(() => assertAllowed('OWNER', 'managePermissions', 'file'));
  });
});

describe('Matriz de autorización por acción, rol y tipo de recurso (PostgreSQL)', { skip: databaseSkip }, () => {
  let prisma: PrismaService;
  let files: FilesService;
  let library: FileLibraryService;
  let folders: FoldersService;
  let s3Commands: unknown[];

  const fakeS3 = {
    send: async (command: unknown): Promise<unknown> => {
      s3Commands.push(command);
      if (command instanceof GetObjectCommand) return { Body: Readable.from([Buffer.from('datos')]) };
      if (command instanceof PutObjectCommand) { for await (const _chunk of command.input.Body as Readable) { /* consumir */ } }
      return {};
    },
  } as unknown as S3Client;
  const fakeSqs = { send: async (): Promise<unknown> => ({}) } as unknown as SQSClient;

  before(async () => {
    prisma = await openDatabase();
    files = new FilesService(prisma, { s3: fakeS3, sqs: fakeSqs });
    library = new FileLibraryService(prisma);
    folders = new FoldersService(prisma);
  });
  beforeEach(async () => { await resetDatabase(prisma); s3Commands = []; });
  after(() => prisma.$disconnect());

  /** Propietario y tres actores; el archivo está en una carpeta compartida con el rol dado o compartido directamente. */
  async function scenario(grant: 'direct' | 'inherited') {
    const users = { owner: await seed.user(prisma, 'Ana'), editor: await seed.user(prisma, 'Bruno'), reader: await seed.user(prisma, 'Clara'), stranger: await seed.user(prisma, 'Dario') };
    const folder = await seed.folder(prisma, users.owner.id, 'Compartida');
    const inside = await seed.folder(prisma, users.owner.id, 'Interna', folder.id);
    const file = await seed.file(prisma, users.owner.id, 'informe.txt', grant === 'inherited' ? folder.id : null);
    const share = (target: 'file' | 'folder', actor: 'editor' | 'reader', role: FileRole) =>
      target === 'file' ? seed.grantFile(prisma, file.id, users[actor].id, role) : seed.grantFolder(prisma, folder.id, users[actor].id, role);
    if (grant === 'direct') { await share('file', 'editor', 'EDITOR'); await share('file', 'reader', 'READER'); }
    else { await share('folder', 'editor', 'EDITOR'); await share('folder', 'reader', 'READER'); }
    return { users, folder, inside, file };
  }

  for (const grant of ['direct', 'inherited'] as const) {
    describe(`archivo con permiso ${grant === 'direct' ? 'directo' : 'heredado de la carpeta'}`, () => {
      for (const actor of actors) {
        it(`${actor}: ver metadatos, descargar, renombrar y eliminar según la matriz`, async () => {
          const { users, file } = await scenario(grant);
          const id = users[actor].id;
          assert.equal(await outcome(() => files.getStatus(file.id, id)), expected(actor, 'view'), 'ver metadatos');

          s3Commands = [];
          assert.equal(await outcome(async () => { const { body } = await files.getDownload(file.id, id); body.destroy(); }), expected(actor, 'download'), 'descargar');
          const reads = s3Commands.filter((command) => command instanceof GetObjectCommand).length;
          assert.equal(reads, expected(actor, 'download') === 'ok' ? 1 : 0, 'S3 sólo se consulta tras autorizar');

          assert.equal(await outcome(() => library.rename(file.id, id, `renombrado-${actor}.txt`)), expected(actor, 'rename'), 'renombrar');
          const stored = await prisma.storedFile.findUniqueOrThrow({ where: { id: file.id } });
          assert.equal(stored.name === `renombrado-${actor}.txt`, expected(actor, 'rename') === 'ok');

          assert.equal(await outcome(() => files.moveToTrash(file.id, id)), expected(actor, 'delete'), 'eliminar');
          assert.equal((await prisma.storedFile.findUniqueOrThrow({ where: { id: file.id } })).deletedAt !== null, expected(actor, 'delete') === 'ok');
        });

        it(`${actor}: administrar permisos e invitaciones sólo si es propietario (sin revelar existencia)`, async () => {
          const { users, file } = await scenario(grant);
          const id = users[actor].id;
          const attempts = [
            () => library.grant(file.id, id, 'dario@example.test', 'READER'),
            () => library.listPermissions(file.id, id),
            () => library.listInvitations(file.id, id),
            // En el caso heredado no existe una concesión directa que actualizar: se modifica en la carpeta.
            ...(grant === 'direct' || actor !== 'owner' ? [() => library.updatePermission(file.id, id, users.reader.id, 'EDITOR')] : []),
            () => library.revoke(file.id, id, users.reader.id),
          ];
          for (const attempt of attempts) {
            const result = await outcome(attempt);
            if (actor === 'owner') assert.equal(result, 'ok'); else assert.notEqual(result, 'ok');
          }
          if (actor !== 'owner') assert.equal(await prisma.filePermission.count({ where: { fileId: file.id, userId: users.stranger.id } }), 0);
        });
      }

      it('una revocación invalida descargas posteriores y no altera a los demás destinatarios', async () => {
        const { users, file, folder } = await scenario(grant);
        assert.equal(await outcome(async () => (await files.getDownload(file.id, users.reader.id)).body.destroy()), 'ok');
        if (grant === 'direct') await library.revoke(file.id, users.owner.id, users.reader.id);
        else await folders.revokeEditor(folder.id, users.owner.id, users.reader.id);
        assert.equal(await outcome(() => files.getDownload(file.id, users.reader.id)), 'notFound');
        assert.equal(await outcome(() => files.getStatus(file.id, users.reader.id)), 'notFound');
        assert.equal(await outcome(async () => (await files.getDownload(file.id, users.editor.id)).body.destroy()), 'ok');
      });
    });
  }

  describe('carpeta compartida', () => {
    for (const actor of actors) {
      it(`${actor}: ver contenido, crear, subir, renombrar y eliminar según la matriz`, async () => {
        const { users, folder } = await scenario('inherited');
        const id = users[actor].id;
        assert.equal(await outcome(() => folders.listContents(id, folder.id)), expected(actor, 'view'), 'ver contenido');

        assert.equal(await outcome(() => folders.create(id, `nueva-${actor}`, folder.id)), expected(actor, 'create'), 'crear carpeta');
        assert.equal(await prisma.folder.count({ where: { name: `nueva-${actor}` } }), expected(actor, 'create') === 'ok' ? 1 : 0);

        s3Commands = [];
        const upload = () => files.upload(Readable.from([Buffer.from('abcd')]), `subido-${actor}.txt`, 'text/plain', 4, id, { folderId: folder.id });
        assert.equal(await outcome(upload), expected(actor, 'create'), 'subir archivo');
        const puts = s3Commands.filter((command) => command instanceof PutObjectCommand).length;
        assert.equal(puts, expected(actor, 'create') === 'ok' ? 1 : 0, 'S3 no recibe bytes de quien no puede subir');
        assert.equal(await prisma.storedFile.count({ where: { name: `subido-${actor}.txt` } }), expected(actor, 'create') === 'ok' ? 1 : 0);

        assert.equal(await outcome(() => folders.rename(folder.id, id, `Renombrada-${actor}`)), expected(actor, 'rename'), 'renombrar');
      });

      it(`${actor}: eliminar una carpeta vacía y administrar permisos`, async () => {
        const { users, inside } = await scenario('inherited');
        const id = users[actor].id;
        const result = await outcome(() => folders.remove(inside.id, id));
        assert.equal(result, expected(actor, 'delete'), 'eliminar carpeta vacía');
        assert.equal(await prisma.folder.count({ where: { id: inside.id } }), expected(actor, 'delete') === 'ok' ? 0 : 1);
        const shared = await prisma.folder.findFirstOrThrow({ where: { name: 'Compartida' } });
        const manage = await outcome(() => folders.grantEditor(shared.id, id, 'dario@example.test', 'READER'));
        if (actor === 'owner') assert.equal(manage, 'ok'); else assert.notEqual(manage, 'ok');
      });
    }

    it('un editor puede crear dentro de subcarpetas heredadas y un lector no ve carpetas hermanas ni ancestros', async () => {
      const { users, folder, inside } = await scenario('inherited');
      const sibling = await seed.folder(prisma, users.owner.id, 'Hermana');
      assert.equal(await outcome(() => folders.create(users.editor.id, 'profunda', inside.id)), 'ok');
      assert.equal(await outcome(() => folders.listContents(users.reader.id, inside.id)), 'ok');
      assert.equal(await outcome(() => folders.listContents(users.reader.id, sibling.id)), 'notFound');
      const view = await folders.listContents(users.reader.id, inside.id);
      assert.deepEqual(view.breadcrumbs.map((crumb) => crumb.name), ['Compartida']);
      assert.equal(view.folder?.id, inside.id);
      const root = await folders.listContents(users.reader.id, null);
      assert.deepEqual(root.folders.map((item) => item.id), [folder.id]);
    });
  });

  describe('operaciones sin sesión efectiva y recursos inexistentes', () => {
    it('un identificador inexistente responde igual que uno ajeno, sin metadatos', async () => {
      const { users, file, folder } = await scenario('direct');
      const ghost = '00000000-0000-4000-8000-00000000dead';
      const calls = [
        (id: string) => files.getStatus(id, users.stranger.id),
        (id: string) => files.getDownload(id, users.stranger.id),
        (id: string) => library.rename(id, users.stranger.id, 'x'),
        (id: string) => files.moveToTrash(id, users.stranger.id),
        (id: string) => library.listPermissions(id, users.stranger.id),
      ];
      for (const call of calls) {
        const real = await call(file.id).then(() => null, (error: unknown) => error);
        const missing = await call(ghost).then(() => null, (error: unknown) => error);
        assert.ok(real instanceof NotFoundException && missing instanceof NotFoundException);
        assert.equal((real as NotFoundException).message, (missing as NotFoundException).message);
      }
      const realFolder = await folders.listContents(users.stranger.id, folder.id).then(() => null, (error: unknown) => error);
      const missingFolder = await folders.listContents(users.stranger.id, ghost).then(() => null, (error: unknown) => error);
      assert.equal((realFolder as NotFoundException).message, (missingFolder as NotFoundException).message);
    });

    it('un archivo en la papelera deja de ser accesible para quien lo tenía compartido', async () => {
      const { users, file } = await scenario('direct');
      await files.moveToTrash(file.id, users.owner.id);
      assert.equal(await outcome(() => files.getDownload(file.id, users.reader.id)), 'notFound');
      assert.equal(await outcome(() => files.getStatus(file.id, users.editor.id)), 'notFound');
    });

    it('un archivo ajeno nunca llega a S3 ni se elimina por un borrado forzado del almacenamiento', async () => {
      const { users, file } = await scenario('direct');
      s3Commands = [];
      assert.equal(await outcome(() => files.permanentlyDelete(file.id, users.reader.id)), 'notFound');
      assert.equal(s3Commands.filter((command) => command instanceof DeleteObjectCommand).length, 0);
    });
  });

  describe('brecha frente a la matriz aprobada (decisión de producto pendiente)', () => {
    for (const [action, approved] of Object.entries(APPROVED_MATRIX_DEVIATIONS) as [ResourceAction, AccessRole][]) {
      it(`${action}: la matriz aprobada exige ${approved} pero hoy basta ${REQUIRED_ROLE[action]}`, { todo: 'Producto debe decidir si se alinea el código o se actualiza la matriz de docs/proyecto.md.' }, () => {
        assert.equal(REQUIRED_ROLE[action], approved);
      });
    }
  });
});
