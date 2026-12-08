import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ApolloDriver, type ApolloDriverConfig } from '@nestjs/apollo';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { GqlExecutionContext, GraphQLModule } from '@nestjs/graphql';
import { Test } from '@nestjs/testing';
import { GraphQLError } from 'graphql';
import { SessionJwtGuard } from '../src/auth/session-jwt.guard';
import { FileLibraryResolver } from '../src/files/file-library.resolver';
import { FileLibraryService } from '../src/files/file-library.service';
import { FoldersResolver } from '../src/folders/folders.resolver';
import { FoldersService } from '../src/folders/folders.service';
import { graphqlExposure } from '../src/graphql.config';
import { PrismaService } from '../src/prisma/prisma.service';
import { SharingService } from '../src/sharing/sharing.service';
import { databaseSkip, openDatabase, resetDatabase, seed } from './helpers/database.harness';

describe('Exposición de GraphQL', () => {
  it('habilita GraphiQL e introspección sólo fuera de producción', () => {
    assert.deepEqual(graphqlExposure('production'), { graphiql: false, introspection: false });
    assert.deepEqual(graphqlExposure('development'), { graphiql: true, introspection: true });
    assert.deepEqual(graphqlExposure(undefined), { graphiql: true, introspection: true });
  });

  it('los resolvers delegan en servicios de dominio: no importan Prisma, S3 ni SQS', () => {
    const roots = ['src/files', 'src/folders', 'src'].map((dir) => join(__dirname, '..', '..', dir));
    const resolvers = [...new Set(roots.flatMap((dir) => readdirSync(dir).filter((name) => name.endsWith('.resolver.ts')).map((name) => join(dir, name))))];
    assert.ok(resolvers.length >= 3, 'se esperaban al menos tres resolvers');
    for (const file of resolvers) {
      const source = readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /PrismaService|@prisma\/client|@aws-sdk/u, `${file} no debe acceder a datos directamente`);
    }
  });
});

describe('Consultas GraphQL de metadatos (PostgreSQL)', { skip: databaseSkip }, () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let url: string;

  // Doble de la guardia de sesión: identifica al usuario por cabecera y responde UNAUTHENTICATED sin ella.
  const guard = {
    canActivate(context: ExecutionContext): boolean {
      const request = GqlExecutionContext.create(context).getContext<{ req: { headers: Record<string, string>; authContext?: { userId: string } } }>().req;
      const userId = request.headers['x-test-user'];
      if (!userId) throw new GraphQLError('Inicia sesión para continuar.', { extensions: { code: 'UNAUTHENTICATED' } });
      request.authContext = { userId };
      return true;
    },
  };

  before(async () => {
    prisma = await openDatabase();
    const moduleRef = await Test.createTestingModule({
      imports: [GraphQLModule.forRoot<ApolloDriverConfig>({ driver: ApolloDriver, autoSchemaFile: true, context: ({ req, res }: { req: unknown; res: unknown }) => ({ req, res }) })],
      providers: [FoldersResolver, FileLibraryResolver, FoldersService, FileLibraryService, SharingService, { provide: PrismaService, useValue: prisma }],
    }).overrideGuard(SessionJwtGuard).useValue(guard).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/graphql`;
  });
  beforeEach(() => resetDatabase(prisma));
  after(async () => { await app.close(); await prisma.$disconnect(); });

  async function gql(query: string, user?: string, variables: Record<string, unknown> = {}) {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}) }, body: JSON.stringify({ query, variables }) });
    return (await response.json()) as { data?: Record<string, any> | null; errors?: { message: string; extensions?: Record<string, unknown> }[] };
  }

  async function world() {
    const owner = await seed.user(prisma, 'Ana');
    const editor = await seed.user(prisma, 'Bruno');
    const reader = await seed.user(prisma, 'Clara');
    const stranger = await seed.user(prisma, 'Dario');
    const folder = await seed.folder(prisma, owner.id, 'Proyectos');
    const inner = await seed.folder(prisma, owner.id, 'Borradores', folder.id);
    const file = await seed.file(prisma, owner.id, 'informe.txt', folder.id);
    const privateFile = await seed.file(prisma, owner.id, 'privado.txt');
    await seed.grantFolder(prisma, folder.id, editor.id, 'EDITOR');
    await seed.grantFolder(prisma, folder.id, reader.id, 'READER');
    return { owner, editor, reader, stranger, folder, inner, file, privateFile };
  }

  const contents = 'query ($id: ID) { folderContents(parentId: $id) { folder { id name permission } breadcrumbs { name } folders { id name permission } files { id name permission ownerId folderId } } }';

  it('devuelve carpetas y archivos con el rol efectivo de cada usuario', async () => {
    const { owner, editor, reader, folder, inner, file } = await world();
    const expectations: [string, string][] = [[owner.id, 'OWNER'], [editor.id, 'EDITOR'], [reader.id, 'READER']];
    for (const [user, permission] of expectations) {
      const { data, errors } = await gql(contents, user, { id: folder.id });
      assert.equal(errors, undefined, `errores para ${permission}`);
      assert.equal(data?.folderContents.folder.permission, permission);
      assert.deepEqual(data?.folderContents.folders.map((item: { id: string }) => item.id), [inner.id]);
      assert.deepEqual(data?.folderContents.files.map((item: { id: string; permission: string; folderId: string }) => [item.id, item.permission, item.folderId]), [[file.id, permission, folder.id]]);
    }
  });

  it('en la raíz el destinatario sólo ve lo compartido, nunca ancestros ni hermanos', async () => {
    const { reader, folder } = await world();
    const { data } = await gql(contents, reader.id);
    assert.equal(data?.folderContents.folder, null);
    assert.deepEqual(data?.folderContents.folders.map((item: { id: string }) => item.id), [folder.id]);
    assert.deepEqual(data?.folderContents.files, []);
  });

  it('un usuario ajeno recibe el mismo error para una carpeta ajena que para una inexistente', async () => {
    const { stranger, folder, file } = await world();
    const ghost = '00000000-0000-4000-8000-00000000dead';
    const alien = await gql(contents, stranger.id, { id: folder.id });
    const missing = await gql(contents, stranger.id, { id: ghost });
    assert.equal(alien.data, null);
    assert.equal(alien.errors?.[0].message, missing.errors?.[0].message);
    const folderQuery = 'query ($id: ID!) { folder(id: $id) { id name } }';
    assert.equal((await gql(folderQuery, stranger.id, { id: folder.id })).errors?.[0].message, (await gql(folderQuery, stranger.id, { id: ghost })).errors?.[0].message);
    const fileQuery = 'query ($id: ID!) { fileMetadata(id: $id) { id name } }';
    assert.equal((await gql(fileQuery, stranger.id, { id: file.id })).errors?.[0].message, (await gql(fileQuery, stranger.id, { id: ghost })).errors?.[0].message);
  });

  it('metadatos de archivo y carpeta para propietario, editor y lector; no para ajenos ni archivos privados', async () => {
    const { owner, editor, reader, stranger, folder, file, privateFile } = await world();
    const fileQuery = 'query ($id: ID!) { fileMetadata(id: $id) { id name permission sizeBytes status checksum ownerId folderId updatedAt } }';
    for (const [user, permission] of [[owner.id, 'OWNER'], [editor.id, 'EDITOR'], [reader.id, 'READER']] as const) {
      const { data, errors } = await gql(fileQuery, user, { id: file.id });
      assert.equal(errors, undefined);
      assert.equal(data?.fileMetadata.permission, permission);
      assert.equal(data?.fileMetadata.sizeBytes, 4);
    }
    assert.ok((await gql(fileQuery, stranger.id, { id: file.id })).errors);
    assert.ok((await gql(fileQuery, reader.id, { id: privateFile.id })).errors, 'archivo del propietario no compartido');
    const { data } = await gql('query ($id: ID!) { folder(id: $id) { id name permission ownerId parentId } }', reader.id, { id: folder.id });
    assert.equal(data?.folder.permission, 'READER');
  });

  it('exige sesión y valida los identificadores', async () => {
    const { owner, folder } = await world();
    assert.equal((await gql(contents, undefined, { id: folder.id })).errors?.[0].extensions?.code, 'UNAUTHENTICATED');
    assert.ok((await gql(contents, owner.id, { id: 'no-es-uuid' })).errors);
    assert.ok((await gql('query { fileMetadata(id: "123") { id } }', owner.id)).errors);
  });

  it('una revocación invalida las consultas posteriores y la papelera oculta el archivo', async () => {
    const { owner, reader, folder, file } = await world();
    assert.equal((await gql(contents, reader.id, { id: folder.id })).errors, undefined);
    await prisma.folderPermission.deleteMany({ where: { folderId: folder.id, userId: reader.id } });
    assert.ok((await gql(contents, reader.id, { id: folder.id })).errors);
    await prisma.storedFile.update({ where: { id: file.id }, data: { deletedAt: new Date() } });
    assert.ok((await gql('query ($id: ID!) { fileMetadata(id: $id) { id } }', owner.id, { id: file.id })).errors);
  });

  it('el esquema no expone claves de S3, URLs ni datos de cuentas ajenas', async () => {
    const { data } = await gql('{ __schema { types { name fields { name } } } }', undefined);
    const fields = (data?.__schema.types as { name: string; fields: { name: string }[] | null }[])
      .filter((type) => ['FileMetadata', 'FolderMetadata', 'FolderContents'].includes(type.name))
      .flatMap((type) => (type.fields ?? []).map((field) => `${type.name}.${field.name}`));
    assert.ok(fields.includes('FileMetadata.name'));
    for (const forbidden of ['s3Key', 'url', 'email', 'googleSubject', 'deletionPending']) assert.ok(!fields.some((field) => field.toLowerCase().endsWith(`.${forbidden.toLowerCase()}`)), `${forbidden} no debe exponerse`);
  });
});
