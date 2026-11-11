import { DocumentBuilder, type OpenAPIObject } from '@nestjs/swagger';
import type { ResponsesObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';

/** Names of path or query parameters that carry a resource UUID (`id`, `parentId`, `operationId`...). */
const UUID_PARAMETER_NAME = /^(id|[a-z]+Id)$/u;

const DEFAULT_RESPONSE_DESCRIPTION: Record<string, string> = {
  '200': 'Operación completada.',
  '201': 'Recurso creado.',
  '202': 'Solicitud aceptada; el procesamiento continúa en segundo plano.',
  '204': 'Operación completada sin contenido en la respuesta.',
};

export function buildOpenApiConfig(): Omit<OpenAPIObject, 'paths'> {
  return new DocumentBuilder()
    .setTitle('KornSpace REST API')
    .setDescription(
      'Endpoints REST para archivos, carpetas, compartición de acceso y transferencia de contenido. Todas las rutas privadas exigen sesión; consulta docs/rest-api.md.',
    )
    .setVersion('0.1.0')
    .addApiKey(
      { type: 'apiKey', in: 'cookie', name: 'kornspace_access' },
      'kornspace-access',
    )
    .addApiKey(
      { type: 'apiKey', in: 'cookie', name: 'kornspace_session' },
      'kornspace-session',
    )
    .build();
}

/**
 * Every identifier in the REST contract is a UUID validated by `ParseUUIDPipe`.
 * Swagger cannot infer that from the pipe, so the format is declared once here
 * instead of repeating `@ApiParam` on each endpoint.
 */
export function declareUuidParameters(document: OpenAPIObject): OpenAPIObject {
  for (const pathItem of Object.values(document.paths)) {
    for (const operation of Object.values(pathItem)) {
      if (typeof operation !== 'object' || operation === null || !('parameters' in operation)) continue;
      for (const parameter of operation.parameters ?? []) {
        if ('$ref' in parameter) continue;
        const isIdentifier = (parameter.in === 'path' || parameter.in === 'query') && UUID_PARAMETER_NAME.test(parameter.name);
        const schema = parameter.schema;
        if (isIdentifier && schema && !('$ref' in schema) && schema.format === undefined) {
          schema.format = 'uuid';
        }
      }
    }
  }
  return document;
}

/** Swagger leaves the description empty when an endpoint only declares a response type; OpenAPI expects a human-readable one. */
export function describeSuccessResponses(document: OpenAPIObject): OpenAPIObject {
  for (const pathItem of Object.values(document.paths)) {
    for (const operation of Object.values(pathItem)) {
      if (typeof operation !== 'object' || operation === null || !('responses' in operation)) continue;
      for (const [status, response] of Object.entries(operation.responses as ResponsesObject)) {
        if (!response || '$ref' in response) continue;
        const fallback = DEFAULT_RESPONSE_DESCRIPTION[status];
        if (fallback && !response.description?.trim()) response.description = fallback;
      }
    }
  }
  return document;
}

/** Normalisations applied to the generated document, shared by the server and the contract test. */
export function finalizeOpenApiDocument(document: OpenAPIObject): OpenAPIObject {
  return describeSuccessResponses(declareUuidParameters(document));
}
