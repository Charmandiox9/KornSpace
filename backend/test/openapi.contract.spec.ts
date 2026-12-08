import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { SessionJwtGuard } from '../src/auth/session-jwt.guard';
import { FileLibraryController } from '../src/files/file-library.controller';
import { FileLibraryService } from '../src/files/file-library.service';
import { FilesController } from '../src/files/files.controller';
import { FilesService } from '../src/files/files.service';
import { ManagedUploadsService } from '../src/files/managed-uploads.service';
import { FoldersController } from '../src/folders/folders.controller';
import { FoldersService } from '../src/folders/folders.service';
import { buildOpenApiConfig, finalizeOpenApiDocument } from '../src/openapi';

interface OperationView {
  operationId?: string;
  summary?: string;
  tags?: string[];
  parameters?: { name: string; in: string; schema?: { format?: string } }[];
  requestBody?: unknown;
  responses?: Record<string, { description?: string; content?: unknown }>;
}

/** Complete REST contract for files, folders and sharing. Update it together with the controllers and docs/rest-api.md. */
const EXPECTED_ROUTES = [
  'GET /api/files/{id}/activity',
  'GET /api/folders/{id}/activity',
  'POST /api/files/uploads/{operationId}',
  'POST /api/files/uploads/{operationId}/complete',
  'POST /api/files/{id}/move',
  'POST /api/folders/{id}/move',
  'PUT /api/files/uploads/{operationId}/parts/{partNumber}',
  'PUT /api/files/{id}/description',
  'PUT /api/folders/{id}/description',
  'DELETE /api/files/{id}/invitations/{invitationId}',
  'DELETE /api/files/{id}/permanent',
  'DELETE /api/files/{id}/permissions/{userId}',
  'DELETE /api/files/trash',
  'DELETE /api/files/uploads/{operationId}',
  'DELETE /api/folders/{id}',
  'DELETE /api/folders/{id}/editors/{userId}',
  'DELETE /api/folders/{id}/invitations/{invitationId}',
  'DELETE /api/folders/{id}/permissions/{userId}',
  'GET /api/files',
  'GET /api/files/trash',
  'GET /api/files/uploads/{operationId}',
  'GET /api/files/{id}',
  'GET /api/files/{id}/invitations',
  'GET /api/files/{id}/permissions',
  'GET /api/files/{id}/preview',
  'GET /api/files/{id}/recipients',
  'GET /api/files/{id}/status',
  'GET /api/folders',
  'GET /api/folders/{id}/editors',
  'GET /api/folders/{id}/invitations',
  'GET /api/folders/{id}/permissions',
  'PATCH /api/files/{id}',
  'PATCH /api/files/{id}/permissions/{userId}',
  'PATCH /api/folders/{id}',
  'PATCH /api/folders/{id}/permissions/{userId}',
  'POST /api/files',
  'POST /api/files/name-conflict',
  'POST /api/files/{id}/access',
  'POST /api/files/{id}/restore',
  'POST /api/files/{id}/trash',
  'POST /api/folders',
  'PUT /api/files/{id}/permissions',
  'PUT /api/folders/{id}/editors',
  'PUT /api/folders/{id}/permissions',
];

/** Operations scoped to the caller's own upload attempt or personal library never return 403: others' resources answer 404. */
const enforcesRole = (route: string) => !/\/uploads\/|\/access$|\/name-conflict$/u.test(route);

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

describe('Contrato OpenAPI de archivos, carpetas y compartición', () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  before(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [FilesController, FileLibraryController, FoldersController],
      providers: [
        { provide: FilesService, useValue: {} },
        { provide: FileLibraryService, useValue: {} },
        { provide: FoldersService, useValue: {} },
        { provide: ManagedUploadsService, useValue: {} },
      ],
    }).overrideGuard(SessionJwtGuard).useValue({ canActivate: () => true }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
    document = finalizeOpenApiDocument(SwaggerModule.createDocument(app, buildOpenApiConfig()));
  });
  after(() => app.close());

  const operations = () => Object.entries(document.paths).flatMap(([path, item]) =>
    HTTP_METHODS.flatMap((method) => {
      const operation = (item as Record<string, OperationView | undefined>)[method];
      return operation ? [{ route: `${method.toUpperCase()} ${path}`, operation }] : [];
    }));

  it('expone exactamente las rutas del contrato aprobado', () => {
    assert.deepEqual(operations().map(({ route }) => route).sort(), [...EXPECTED_ROUTES].sort());
  });

  it('describe cada operación con resumen, etiqueta e identificador único', () => {
    const ids = new Set<string>();
    for (const { route, operation } of operations()) {
      assert.ok(operation.summary && operation.summary.trim().length >= 10, `${route} necesita un resumen descriptivo`);
      assert.ok(operation.tags && operation.tags.length > 0, `${route} necesita al menos una etiqueta`);
      assert.ok(operation.operationId && !ids.has(operation.operationId), `${route} necesita un operationId único`);
      ids.add(operation.operationId);
    }
  });

  it('documenta una respuesta de éxito y los errores aplicables de cada operación', () => {
    const gaps: string[] = [];
    for (const { route, operation } of operations()) {
      const codes = Object.keys(operation.responses ?? {});
      const hasInput = (operation.parameters?.length ?? 0) > 0 || operation.requestBody !== undefined;
      const mutates = !route.startsWith('GET');
      if (!codes.some((code) => code.startsWith('2'))) gaps.push(`${route}: falta respuesta 2xx`);
      if (!codes.includes('401')) gaps.push(`${route}: falta 401 (sesión ausente o inválida)`);
      if (hasInput && !codes.includes('400')) gaps.push(`${route}: falta 400 (entrada inválida)`);
      if (route.includes('{') && !codes.includes('404')) gaps.push(`${route}: falta 404 (recurso inexistente o ajeno)`);
      if (mutates && enforcesRole(route) && !codes.includes('403')) gaps.push(`${route}: falta 403 (rol insuficiente)`);
      if (!codes.includes('503')) gaps.push(`${route}: falta 503 (servicio no disponible)`);
      for (const [code, response] of Object.entries(operation.responses ?? {})) {
        if (!response.description || response.description.trim().length === 0) gaps.push(`${route}: ${code} sin descripción`);
      }
    }
    assert.deepEqual(gaps, []);
  });

  it('declara el formato uuid en identificadores de ruta y de consulta', () => {
    const checked: string[] = [];
    for (const { route, operation } of operations()) {
      for (const parameter of operation.parameters ?? []) {
        if (!/^(id|[a-z]+Id)$/u.test(parameter.name)) continue;
        assert.equal(parameter.schema?.format, 'uuid', `${route} parámetro ${parameter.name} debe ser uuid`);
        checked.push(parameter.name);
      }
    }
    assert.ok(checked.includes('id') && checked.includes('userId') && checked.includes('invitationId') && checked.includes('operationId') && checked.includes('folderId'));
  });

  it('las rutas con cuerpo declaran su esquema de solicitud', () => {
    const withBody = operations().filter(({ operation }) => operation.requestBody !== undefined).map(({ route }) => route);
    for (const route of ['PUT /api/files/{id}/permissions', 'PUT /api/folders/{id}/permissions', 'POST /api/folders', 'PATCH /api/folders/{id}', 'PATCH /api/files/{id}', 'POST /api/files/name-conflict']) {
      assert.ok(withBody.includes(route), `${route} debe documentar requestBody`);
    }
  });

  it('el esquema de respuesta de compartir distingue GRANTED de INVITED', () => {
    const grant = (document.components?.schemas ?? {}).GrantResultDto as { properties?: { status?: { enum?: string[] } } } | undefined;
    assert.deepEqual(grant?.properties?.status?.enum, ['GRANTED', 'INVITED']);
  });
});
