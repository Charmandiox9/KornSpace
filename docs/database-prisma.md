# PostgreSQL y Prisma

Prisma Client es el único ORM del backend y `PrismaService` centraliza el cliente. El esquema está en `backend/prisma/schema.prisma`; las migraciones versionadas, en `backend/prisma/migrations/`.

`User` enlaza la identidad de Google con KornSpace. `StoredFile.ownerId` identifica a su propietario. Los archivos anteriores al inicio de sesión pueden conservar `ownerId` nulo y no se muestran a las cuentas autenticadas. Los cambios del esquema incluyen una migración versionada.

Las carpetas usan una raíz lógica: `Folder.parentId = null` identifica carpetas en raíz y `StoredFile.folderId = null` mantiene archivos en raíz. Los nombres son únicos por propietario y carpeta; PostgreSQL compara los nombres distinguiendo mayúsculas. Se permiten subcarpetas sin límite fijo de profundidad. Las claves foráneas compuestas impiden colocar una carpeta o un archivo bajo una carpeta de otro propietario. Al crear el modelo, los archivos existentes conservan `ownerId` y `folderId` queda nulo.

## Compartición e invitaciones

Los permisos directos viven en `FilePermission` y `FolderPermission` (sólo `READER` o `EDITOR`; el propietario se deriva de `ownerId` y no es un rol concedible). Una concesión en una carpeta alcanza a todos sus descendientes y prevalece el rol más amplio.

`ShareInvitation` guarda la invitación pendiente a un correo que aún no tiene cuenta:

- `email` se almacena normalizado en minúsculas (restricción CHECK) y se compara así al resolverla.
- Apunta a exactamente un archivo **o** una carpeta (restricción CHECK) y es única por recurso y correo (`@@unique([fileId, email])`, `@@unique([folderId, email])`); volver a invitar renueva rol y caducidad en lugar de duplicar.
- Caduca a los 30 días (`expiresAt > createdAt` por CHECK). Las caducadas no se listan ni se conceden.
- Se elimina en cascada con su archivo o carpeta y con quien invitó.
- Se resuelve al iniciar sesión con Google con ese mismo correo (`email_verified === true`): cada invitación vigente se convierte en permiso —sin rebajar uno existente ni concederlo al propietario— y todas las del correo se consumen. No se envía correo automático.

`StoredFile.owner` pasa de `onDelete: SetNull` a `Restrict`: borrar una cuenta con archivos falla en lugar de dejarlos huérfanos. Las filas históricas con `ownerId` nulo se conservan tal cual (siguen invisibles); la migración `20261107190000_share_invitations` no reescribe migraciones aplicadas ni datos.

## Pruebas contra PostgreSQL

Las pruebas de integración (`sharing.integration`, `authorization.matrix`, `graphql.metadata`) usan una base real para verificar claves foráneas, unicidad y CHECK. Se omiten si no existe `KORN_TEST_DATABASE_URL`, así que `pnpm test` funciona sin base. Para ejecutarlas:

```sh
# base descartable: se vacía entre pruebas
DATABASE_URL=<url> DATABASE_URL_UNPOOLED=<url> pnpm prisma:migrate:deploy
KORN_TEST_DATABASE_URL=<url> pnpm --filter kornspace-backend test
```

Los archivos de prueba se ejecutan en serie (`--test-concurrency=1`) porque comparten esa base.

## Comandos

Desde la raíz, los scripts cargan automáticamente el `.env` raíz:

```sh
pnpm prisma:generate
pnpm prisma:migrate:dev --name nombre-descriptivo
pnpm prisma:migrate:deploy
pnpm prisma:migrate:status
```

- `generate`: regenera los tipos y Prisma Client.
- `migrate:dev`: crea una migración con nombre y la aplica a la base de desarrollo.
- `migrate:deploy`: aplica migraciones existentes; lo ejecuta el entrypoint de Docker antes de iniciar NestJS.
- `migrate:status`: muestra el estado de las migraciones.

Los mismos scripts pueden ejecutarse desde `backend/`.

## Cambiar el esquema

1. Edita `backend/prisma/schema.prisma`.
2. Con la base de desarrollo disponible, ejecuta `pnpm prisma:migrate:dev --name nombre-descriptivo`.
3. Revisa y versiona el nuevo directorio de `backend/prisma/migrations/` junto al esquema.
4. Ejecuta build y pruebas.

No uses `prisma db push` para sustituir migraciones versionadas ni edites una migración aplicada en un entorno compartido.

## Conexiones

- `DATABASE_URL`: conexión agrupada de Neon para consultas de la aplicación.
- `DATABASE_URL_UNPOOLED`: conexión directa utilizada por Prisma Migrate. En PostgreSQL autogestionado puede apuntar a la misma conexión directa.
- El overlay Compose reemplaza ambas con `POSTGRES_DATABASE_URL`, que apunta al servicio `postgres`.

El backend aplica `prisma migrate deploy` al arrancar. Si falla, revisa los logs del backend y confirma que la URL corresponde a la base del modo activo.
