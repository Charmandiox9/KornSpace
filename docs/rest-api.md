# Contrato REST

Referencia de los endpoints REST de archivos, carpetas y compartición. La fuente de verdad ejecutable es OpenAPI (`GET /api/docs`, generada desde los controladores de NestJS); este documento la resume y la prueba `backend/test/openapi.contract.spec.ts` falla si una ruta se añade, se elimina o pierde documentación sin actualizar el contrato. Para autenticación, consulta [OAuth de Google y sesiones](auth-google.md); para las reglas de rol, [Backend](backend.md#autorización).

## Convenciones

- Todas las rutas llevan el prefijo `/api` y exigen sesión (cookie `kornspace_access` con JWT y sesión activa en Redis). Sin sesión responden `401`.
- Los identificadores (`id`, `userId`, `invitationId`, `operationId`, `parentId`, `folderId`, `replaceFileId`) son UUID; uno mal formado responde `400`. `operationId` y `X-Upload-Id` son UUID v4.
- Un recurso inexistente o ajeno responde `404` igual, para no revelar su existencia. `403` significa que la cuenta ve el recurso pero su rol no basta.
- Los cuerpos se validan con DTO: propiedades desconocidas se rechazan (`400`) y los errores no repiten los valores recibidos.
- `503` indica que PostgreSQL, S3, SQS o Redis no estuvieron disponibles; la operación puede reintentarse y el servidor compensa lo que alcanzó a crear.
- Fechas en ISO 8601 UTC (`date-time`). El tamaño máximo de archivo es 100 MiB (`413` al excederlo).

Roles efectivos (de menor a mayor): `READER` (ver, descargar) → `EDITOR` (crear, subir, renombrar, eliminar) → `OWNER` (administrar permisos). La política vive en `backend/src/authorization/resource-policy.ts`.

## Archivos (`Files`)

| Método y ruta | Rol | Descripción | Respuestas |
| --- | --- | --- | --- |
| `GET /files` | propio | Lista los archivos propios. | 200 |
| `POST /files?name=&folderId=` | editor de la carpeta | Sube el binario (cuerpo crudo). Cabeceras: `Content-Type`, `Content-Length` (obligatorias), `X-Upload-Id`, `X-Replace-File-Id`. | 201 (disponible), 202 (>10 MiB en procesamiento), 400, 403, 404, 409, 413, 503 |
| `GET /files/{id}` | lector | Descarga el contenido (`Content-Disposition: attachment`). | 200 binario, 404, 503 |
| `GET /files/{id}/preview` | lector | Contenido en línea de imágenes y videos admitidos. | 200, 404, 415, 503 |
| `GET /files/{id}/status` | lector | Estado de procesamiento (`PROCESSING`, `AVAILABLE`, `FAILED`). | 200, 404 |
| `PATCH /files/{id}` | editor | Renombra; con `replaceFileId` confirma reemplazar una colisión. | 200, 400, 403, 404, 409 |
| `POST /files/name-conflict` | propio | Comprueba si el nombre está libre en la carpeta. | 200 `{ available }` |
| `POST /files/{id}/access` | lector | Registra una apertura para «recientes». | 204 |
| `GET /files/uploads/{operationId}` | propio | Estado de un intento de carga. | 200, 404 |
| `DELETE /files/uploads/{operationId}` | propio | Cancela el intento de forma idempotente. | 200, 503 |
| `GET /files/trash` | propio | Lista la papelera. | 200 |
| `POST /files/{id}/trash` | propio | Envía a la papelera (10 días). | 200, 404 |
| `POST /files/{id}/restore` | propio | Restaura; `?replaceFileId=` confirma reemplazo. | 200, 409 |
| `DELETE /files/{id}/permanent` | propio | Elimina definitivamente un archivo de la papelera. | 200, 404 |
| `DELETE /files/trash` | propio | Vacía la papelera; admite reintento. | 200 `{ deleted, pending }` |

## Carpetas (`Folders`)

| Método y ruta | Rol | Descripción | Respuestas |
| --- | --- | --- | --- |
| `GET /folders?parentId=` | lector | Contenido directo de la raíz o de una carpeta: carpetas, archivos y migas de pan. | 200, 400, 404 |
| `POST /folders` `{ name, parentId? }` | editor del padre | Crea una carpeta. | 201, 400, 404, 409 |
| `PATCH /folders/{id}` `{ name }` | editor | Renombra; no mueve la carpeta. | 200, 400, 403, 404, 409 |
| `DELETE /folders/{id}` | editor | Elimina una carpeta vacía (incluye papelera). | 204, 403, 404, 409 |

## Compartición

Archivos (`/files/{id}/…`) y carpetas (`/folders/{id}/…`) comparten el mismo contrato; sólo el propietario lo usa.

| Método y ruta | Descripción | Respuestas |
| --- | --- | --- |
| `GET …/permissions` (carpetas también `…/editors`) | Concesiones directas y heredadas. | 200, 404 |
| `PUT …/permissions` `{ identifier, role }` (carpetas también `…/editors`) | Concede `READER` o `EDITOR` por correo o `@usuario`. | 200 `GRANTED` o `INVITED`, 400, 404, 409 |
| `PATCH …/permissions/{userId}` `{ role }` | Cambia una concesión directa (la heredada se cambia en su carpeta de origen). | 204, 404 |
| `DELETE …/permissions/{userId}` (carpetas también `…/editors/{userId}`) | Revoca el acceso. | 204, 404 |
| `GET …/invitations` | Invitaciones pendientes por correo. | 200, 404 |
| `DELETE …/invitations/{invitationId}` | Cancela una invitación. | 204, 404 |
| `GET /files/{id}/recipients?identifier=` | Resuelve un correo o usuario exacto para confirmar el destinatario antes de compartir. | 200, 404 |

`INVITED` significa que el correo no tiene cuenta: queda una invitación pendiente de 30 días que se convierte en permiso cuando esa persona inicia sesión con el correo verificado.

## Pruebas del contrato

`pnpm --filter kornspace-backend test:unit` genera el documento OpenAPI desde los controladores reales y comprueba que:

- el inventario de rutas coincide con el contrato aprobado;
- cada operación tiene resumen, etiqueta y `operationId` únicos;
- documenta una respuesta 2xx y los errores aplicables (401, 400, 403, 404, 503);
- los identificadores declaran `format: uuid` y las rutas con cuerpo describen su esquema.
