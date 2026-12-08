import { MoveResourceDto } from '../common/dto/move-resource.dto';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Optional,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiNoContentResponse, ApiAcceptedResponse, ApiBadRequestResponse, ApiBody, ApiConflictResponse, ApiConsumes, ApiCreatedResponse, ApiForbiddenResponse, ApiHeader, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiPartialContentResponse, ApiPayloadTooLargeResponse, ApiProduces, ApiProperty, ApiPropertyOptional, ApiQuery, ApiServiceUnavailableResponse, ApiTags, ApiUnauthorizedResponse, ApiUnsupportedMediaTypeResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';
import { FileLibraryService } from './file-library.service';
import { FileRangeNotSatisfiableError, FilesService } from './files.service';
import type { MultipartFile, StoredFileResponse, UploadFileResult, UploadOperationResponse } from './file.types';
import { ManagedUploadsService } from './managed-uploads.service';
import type { UploadPhase } from './upload-registry.service';
import { SessionJwtGuard } from '../auth/session-jwt.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUserContext } from '../auth/auth.types';

export class FileResponseDto implements StoredFileResponse {
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 1000 }) description?: string | null;
  @ApiPropertyOptional({ format: 'date-time' }) updatedAt?: string;
  @ApiProperty({ required: false, enum: ['OWNER', 'READER', 'EDITOR'] }) permission?: 'OWNER' | 'READER' | 'EDITOR';
  @ApiProperty({ required: false, type: String, nullable: true, format: 'uuid' }) ownerId?: string | null;
  @ApiProperty({ format: 'uuid' })
  id!: string;
  @ApiProperty()
  name!: string;
  @ApiProperty()
  contentType!: string;
  @ApiProperty()
  sizeBytes!: number;
  @ApiProperty({ enum: ['PROCESSING', 'AVAILABLE', 'FAILED'] })
  status!: 'PROCESSING' | 'AVAILABLE' | 'FAILED';
  @ApiProperty({ nullable: true })
  checksum!: string | null;
  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
  @ApiProperty({ nullable: true, type: String })
  deletedAt!: string | null;
}

class UploadResponseDto implements UploadFileResult {
  @ApiProperty({ type: FileResponseDto })
  file!: StoredFileResponse;
  @ApiProperty()
  asynchronous!: boolean;
}

class UploadOperationResponseDto implements UploadOperationResponse {
  @ApiProperty({ enum: ['uploading', 'confirming', 'cancelling', 'cleanupPending', 'cancelled', 'completed', 'failed'] })
  phase!: UploadPhase;
  @ApiProperty({ type: FileResponseDto, nullable: true })
  file!: StoredFileResponse | null;
  @ApiProperty()
  asynchronous!: boolean;
}

class MultipartFileDto implements MultipartFile {
  @ApiProperty({ maxLength: 255 }) @IsString() @MaxLength(255) name!: string;
  @ApiProperty({ maxLength: 255 }) @IsString() @MaxLength(255) contentType!: string;
  @ApiProperty({ minimum: 1 }) @IsInt() @Min(1) sizeBytes!: number;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() folderId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) @IsOptional() @IsUUID() replaceFileId?: string;
}

class MultipartStartResponseDto {
  @ApiProperty({ description: 'Tamaño en bytes de cada parte, salvo la última.' })
  partSizeBytes!: number;
}

async function withRequestSignal<T>(request: Request, response: Response, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const close = () => { if (!response.writableFinished) abort(); };
  request.once('aborted', abort);
  response.once('close', close);
  if (request.aborted) abort();
  try {
    return await action(controller.signal);
  } finally {
    request.removeListener('aborted', abort);
    response.removeListener('close', close);
  }
}

function encodeContentDispositionFilename(name: string): string {
  return encodeURIComponent(name).replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

const previewContentTypes = new Set([
  'image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/png', 'image/webp',
  'video/mp4', 'video/ogg', 'video/webm', 'application/pdf', 'text/plain', 'application/json', 'application/xml',
]);

@Controller('files')
@UseGuards(SessionJwtGuard)
@ApiTags('Files')
@ApiUnauthorizedResponse({ description: 'Sesión ausente o inválida.' })
@ApiBadRequestResponse({ description: 'Identificadores, parámetros o cuerpo no válidos.' })
@ApiNotFoundResponse({ description: 'Recurso inexistente o no accesible para la cuenta.' })
@ApiForbiddenResponse({ description: 'El rol efectivo no permite modificar el recurso.' })
@ApiServiceUnavailableResponse({ description: 'PostgreSQL, S3, SQS o Redis no están disponibles; la operación puede reintentarse.' })
export class FilesController {
  constructor(private readonly filesService: FilesService, @Optional() private readonly uploads?: ManagedUploadsService, @Optional() private readonly library?: FileLibraryService) {}

  @Post(':id/move')
  @HttpCode(204)
  @ApiNoContentResponse({ description: 'Elemento movido o ya ubicado en el destino.' })
  @ApiOperation({ summary: 'Mueve a otra carpeta conservando identidad, contenido y propietario; el destino actual no genera actividad' })
  @ApiForbiddenResponse({ description: 'Origen o destino sin permiso de escritura.' })
  @ApiConflictResponse({ description: 'Nombre repetido o movimiento concurrente; no se modifica el elemento.' })
  @ApiBadRequestResponse({ description: 'Destino inválido o ciclo entre carpetas.' })
  move(@Param('id', new ParseUUIDPipe()) id: string, @Body() input: MoveResourceDto, @CurrentUser() user: AuthenticatedUserContext): Promise<void> {
    return this.library!.move(id, user.userId, input.destinationId);
  }

  @Get()
  @ApiOperation({ summary: 'Lista los archivos del usuario autenticado' })
  @ApiOkResponse({ type: FileResponseDto, isArray: true })
  @ApiUnauthorizedResponse({ description: 'La sesión está ausente o no es válida.' })
  @ApiServiceUnavailableResponse({ description: 'No fue posible consultar PostgreSQL.' })
  list(@CurrentUser() user: AuthenticatedUserContext): Promise<StoredFileResponse[]> {
    return this.filesService.list(user.userId);
  }

  @Get('trash')
  @ApiOperation({ summary: 'Lista los archivos de la papelera del usuario' })
  @ApiOkResponse({ type: FileResponseDto, isArray: true })
  listTrash(@CurrentUser() user: AuthenticatedUserContext): Promise<StoredFileResponse[]> {
    return this.filesService.listTrash(user.userId);
  }

  @ApiForbiddenResponse({ description: 'Los lectores no pueden eliminar archivos.' })
  @Post(':id/trash')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mueve un archivo propio a la papelera durante 10 días' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Archivo enviado a la papelera.' })
  async moveToTrash(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUserContext): Promise<void> {
    await this.filesService.moveToTrash(id, user.userId);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @ApiConflictResponse({ description: 'El nombre ya existe. Confirmar con replaceFileId para mover la colisión a la papelera.' })
  @ApiOperation({ summary: 'Restaura un archivo propio de la papelera' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Archivo restaurado.' })
  async restoreFromTrash(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUserContext, @Query('replaceFileId', new ParseUUIDPipe({ optional: true })) replaceFileId?: string): Promise<void> {
    await this.filesService.restoreFromTrash(id, user.userId, replaceFileId);
  }

  @Delete(':id/permanent')
  @ApiOperation({ summary: 'Elimina definitivamente un archivo propio de la papelera' })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiOkResponse({ description: 'Archivo eliminado.' })
  async permanentlyDelete(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUserContext): Promise<void> {
    await this.filesService.permanentlyDelete(id, user.userId);
  }

  @Post()
  @ApiForbiddenResponse({ description: 'Los lectores no pueden subir archivos a la carpeta destino.' })
  @ApiOperation({ summary: 'Sube un archivo a S3 y encola los mayores a 10 MiB' })
  @ApiQuery({ name: 'name', required: true, description: 'Nombre de 1 a 255 caracteres, sin caracteres de control.' })
  @ApiQuery({ name: 'folderId', required: false, format: 'uuid', description: 'Carpeta propia de destino; omitido para la raíz.' })
  @ApiHeader({ name: 'Content-Type', required: true, description: 'Tipo MIME válido del archivo.' })
  @ApiHeader({ name: 'Content-Length', required: true, description: 'Tamaño decimal positivo, igual a los bytes transmitidos.' })
  @ApiHeader({ name: 'X-Replace-File-Id', required: false, description: 'UUID de la colisión confirmada. El archivo anterior pasa a la papelera sólo después de guardar el nuevo contenido.' })
  @ApiHeader({ name: 'X-Upload-Id', required: false, description: 'UUID único por intento. Permite consultar y cancelar la carga antes de la confirmación; no reutilizar en un reintento.' })
  @ApiCreatedResponse({ type: UploadResponseDto, description: 'Archivo pequeño guardado y disponible.' })
  @ApiAcceptedResponse({ type: UploadResponseDto, description: 'Archivo grande guardado y en procesamiento.' })
  @ApiBadRequestResponse({ description: 'Falta nombre, Content-Type o Content-Length; el archivo está vacío o sus metadatos no son válidos.' })
  @ApiPayloadTooLargeResponse({ description: 'El archivo excede el máximo configurado.' })
  @ApiConflictResponse({ description: 'El identificador del intento ya fue usado o cancelado. Consulta su estado y usa uno nuevo al reintentar.' })
  @ApiServiceUnavailableResponse({ description: 'Falló el almacenamiento S3, el guardado de metadatos en PostgreSQL o el encolado.' })
  @ApiNotFoundResponse({ description: 'La carpeta de destino no existe o no pertenece al usuario.' })
  @ApiUnauthorizedResponse({ description: 'La sesión está ausente o no es válida.' })
  async upload(
    @Req() request: Request,
    @Query('name') name: string | undefined,
    @Query('folderId', new ParseUUIDPipe({ optional: true })) folderId: string | undefined,
    @Headers('content-type') contentType: string | undefined,
    @Headers('content-length') contentLength: string | undefined,
    @Res({ passthrough: true }) response: Response,
    @CurrentUser() user: AuthenticatedUserContext,
    @Headers('x-upload-id') operationId?: string,
    @Headers('x-replace-file-id') replaceFileId?: string,
  ): Promise<UploadFileResult> {
    if (contentLength === undefined || !/^\d+$/u.test(contentLength)) {
      throw new BadRequestException('La solicitud debe incluir Content-Length decimal válido.');
    }
    const sizeBytes = Number(contentLength);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new BadRequestException('La solicitud debe incluir Content-Length válido para un archivo no vacío.');
    }
    if (!name) {
      throw new BadRequestException('El parámetro name es obligatorio.');
    }
    if (!contentType) {
      throw new BadRequestException('La solicitud debe incluir Content-Type válido.');
    }
    if (operationId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(operationId)) {
      throw new BadRequestException('X-Upload-Id debe ser un UUID v4 válido.');
    }
    if (replaceFileId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(replaceFileId)) throw new BadRequestException('X-Replace-File-Id no es válido.');
    return withRequestSignal(request, response, async (signal) => {
      if (operationId && !this.uploads) throw new ServiceUnavailableException('El servicio de cargas no está disponible.');
      const result = operationId && this.uploads
        ? await this.uploads.upload(request, name, contentType, sizeBytes, user.userId, operationId, signal, folderId ?? null, replaceFileId)
        : await this.filesService.upload(request, name, contentType, sizeBytes, user.userId, { signal, folderId: folderId ?? null, replaceFileId });
      response.status(result.asynchronous ? 202 : 201);
      return result;
    });
  }

  @Post('uploads/:operationId')
  @ApiOperation({ summary: 'Inicia una carga por partes en S3' })
  @ApiCreatedResponse({ type: MultipartStartResponseDto })
  @ApiBadRequestResponse({ description: 'Los metadatos del archivo no son válidos.' })
  @ApiPayloadTooLargeResponse({ description: 'El archivo excede el máximo configurado.' })
  @ApiForbiddenResponse({ description: 'El usuario no puede escribir en la carpeta.' })
  @ApiConflictResponse({ description: 'El nombre del archivo o la operación ya existe.' })
  @ApiUnauthorizedResponse({ description: 'La sesión no es válida.' })
  async startMultipart(@Param('operationId', new ParseUUIDPipe({ version: '4' })) operationId: string, @Body() file: MultipartFileDto, @CurrentUser() user: AuthenticatedUserContext): Promise<MultipartStartResponseDto> {
    if (!this.uploads) throw new ServiceUnavailableException();
    return { partSizeBytes: await this.uploads.startMultipart(user.userId, operationId, file) };
  }

  @Put('uploads/:operationId/parts/:partNumber')
  @HttpCode(204)
  @ApiOperation({ summary: 'Envía la siguiente parte de la carga, numerada desde uno' })
  @ApiConsumes('application/octet-stream')
  @ApiBody({ required: true, schema: { type: 'string', format: 'binary' } })
  @ApiHeader({ name: 'Content-Length', required: true, description: 'Número de bytes de la parte.' })
  @ApiNoContentResponse({ description: 'Parte confirmada por el almacenamiento.' })
  @ApiBadRequestResponse({ description: 'El tamaño o el orden de la parte es incorrecto.' })
  @ApiNotFoundResponse({ description: 'La operación no existe para el usuario.' })
  @ApiUnsupportedMediaTypeResponse({ description: 'La parte debe enviarse como application/octet-stream.' })
  @ApiUnauthorizedResponse({ description: 'La sesión no es válida.' })
  async uploadPart(
    @Param('operationId', new ParseUUIDPipe({ version: '4' })) operationId: string,
    @Param('partNumber', ParseIntPipe) partNumber: number, @Headers('content-length') length: string | undefined,
    @Req() request: Request, @Res({ passthrough: true }) response: Response, @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<void> {
    const uploads = this.uploads;
    if (!uploads) throw new ServiceUnavailableException();
    if (request.headers['content-type'] !== 'application/octet-stream') throw new UnsupportedMediaTypeException();
    if (!length || !/^\d+$/u.test(length)) throw new BadRequestException('La parte debe declarar Content-Length.');
    await withRequestSignal(request, response, (signal) => uploads.uploadPart(user.userId, operationId, partNumber, Number(length), request, signal));
  }

  @Post('uploads/:operationId/complete')
  @ApiOperation({ summary: 'Ensambla las partes en S3 y guarda el archivo' })
  @ApiCreatedResponse({ type: UploadResponseDto })
  @ApiAcceptedResponse({ type: UploadResponseDto })
  @ApiBadRequestResponse({ description: 'Todavía faltan partes por subir.' })
  @ApiNotFoundResponse({ description: 'La operación no existe para el usuario.' })
  @ApiConflictResponse({ description: 'La operación se canceló o existe un archivo con el mismo nombre.' })
  @ApiUnauthorizedResponse({ description: 'La sesión no es válida.' })
  async completeMultipart(
    @Param('operationId', new ParseUUIDPipe({ version: '4' })) operationId: string,
    @Req() request: Request, @Res({ passthrough: true }) response: Response, @CurrentUser() user: AuthenticatedUserContext,
  ): Promise<UploadFileResult> {
    const uploads = this.uploads;
    if (!uploads) throw new ServiceUnavailableException();
    const result = await withRequestSignal(request, response, (signal) => uploads.completeMultipart(user.userId, operationId, signal));
    response.status(result.asynchronous ? 202 : 201);
    return result;
  }

  @Get('uploads/:operationId')
  @ApiOperation({ summary: 'Consulta el estado de un intento de carga del usuario autenticado' })
  @ApiParam({ name: 'operationId', format: 'uuid' })
  @ApiOkResponse({ type: UploadOperationResponseDto })
  @ApiNotFoundResponse({ description: 'No existe una operación con ese identificador para el usuario autenticado.' })
  @ApiUnauthorizedResponse({ description: 'La sesión no es válida.' })
  @ApiServiceUnavailableResponse({ description: 'El registro o la limpieza no están disponibles temporalmente.' })
  getUpload(@Param('operationId', new ParseUUIDPipe({ version: '4' })) operationId: string, @CurrentUser() user: AuthenticatedUserContext): Promise<UploadOperationResponse> {
    if (!this.uploads) throw new ServiceUnavailableException();
    return this.uploads.status(user.userId, operationId);
  }

  @Delete('uploads/:operationId')
  @ApiOperation({ summary: 'Solicita cancelar un intento de carga; conserva archivos que ya están confirmándose o completados' })
  @ApiParam({ name: 'operationId', format: 'uuid' })
  @ApiOkResponse({ type: UploadOperationResponseDto, description: 'Cancelación idempotente. cancelled confirma limpieza; confirming/completed significa que la confirmación ganó la carrera.' })
  @ApiUnauthorizedResponse({ description: 'La sesión no es válida.' })
  @ApiServiceUnavailableResponse({ description: 'La cancelación no se pudo confirmar; puede reintentarse con el mismo identificador.' })
  cancelUpload(@Param('operationId', new ParseUUIDPipe({ version: '4' })) operationId: string, @CurrentUser() user: AuthenticatedUserContext): Promise<UploadOperationResponse> {
    if (!this.uploads) throw new ServiceUnavailableException();
    return this.uploads.cancel(user.userId, operationId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Descarga el contenido de un archivo disponible' })
  @ApiParam({ name: 'id', description: 'Identificador UUID del archivo.' })
  @ApiProduces('application/octet-stream')
  @ApiOkResponse({ description: 'Contenido binario; Content-Type y Content-Disposition reflejan los metadatos seguros del archivo.', schema: { type: 'string', format: 'binary' } })
  @ApiNotFoundResponse({ description: 'El archivo no existe o el usuario no tiene acceso.' })
  @ApiUnauthorizedResponse({ description: 'La sesión está ausente o no es válida.' })
  @ApiServiceUnavailableResponse({ description: 'El archivo no está disponible o el almacenamiento no pudo entregarlo.' })
  async download(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUserContext, @Res() response: Response): Promise<void> {
    const { file, body } = await this.filesService.getDownload(id, user.userId);
    void this.library?.recordAccess(id, user.userId).catch(() => undefined);
    response.setHeader('Content-Type', file.contentType);
    response.setHeader('Content-Length', file.sizeBytes);
    response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeContentDispositionFilename(file.name)}`);
    body.on('error', () => response.destroy());
    body.pipe(response);
  }

  @Get(':id/preview')
  @ApiOperation({ summary: 'Previsualiza un archivo disponible compatible, sin exponer URL de almacenamiento' })
  @ApiParam({ name: 'id', description: 'Identificador UUID del archivo.' })
  @ApiQuery({ name: 'trash', required: false, enum: ['true'], description: 'Permite previsualizar el elemento en papelera sólo a su propietario.' })
  @ApiHeader({ name: 'Range', required: false, description: 'Rango de bytes para búsqueda eficiente en audio y video.' })
  @ApiProduces('image/*', 'video/*')
  @ApiOkResponse({ description: 'Contenido en línea para previsualización.' })
  @ApiPartialContentResponse({ description: 'Rango de bytes solicitado para previsualización.' })
  @ApiNotFoundResponse({ description: 'El archivo no existe o no pertenece al usuario.' })
  @ApiUnauthorizedResponse({ description: 'La sesión está ausente o no es válida.' })
  @ApiServiceUnavailableResponse({ description: 'El archivo no está disponible o S3 no pudo entregarlo.' })
  @ApiUnsupportedMediaTypeResponse({ description: 'El contenido no es una imagen o video admitido para previsualización.' })
  async preview(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUserContext, @Query('trash') trash: string | undefined, @Headers('range') range: string | undefined, @Res() response: Response): Promise<void> {
    let result: Awaited<ReturnType<FilesService['getDownload']>>;
    try {
      result = await this.filesService.getDownload(id, user.userId, trash === 'true', range);
    } catch (error: unknown) {
      if (error instanceof FileRangeNotSatisfiableError) {
        response.status(416).setHeader('Accept-Ranges', 'bytes').setHeader('Content-Range', `bytes */${error.fileSize}`).end();
        return;
      }
      throw error;
    }
    const { file, body } = result;
    const contentType = file.contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!previewContentTypes.has(contentType)) throw new UnsupportedMediaTypeException('Este tipo de archivo no admite previsualización.');
    if (!file.deletedAt) void this.library?.recordAccess(id, user.userId).catch(() => undefined);
    response.setHeader('Content-Type', contentType);
    response.setHeader('Accept-Ranges', 'bytes');
    response.setHeader('Content-Length', result.contentLength);
    if (result.contentRange) response.setHeader('Content-Range', result.contentRange);
    if (result.partial) response.status(206);
    response.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeContentDispositionFilename(file.name)}`);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', 'sandbox');
    body.on('error', () => response.destroy());
    body.pipe(response);
  }

  @Get(':id/status')
  @ApiOperation({ summary: 'Consulta el estado del procesamiento de un archivo' })
  @ApiParam({ name: 'id', description: 'Identificador UUID del archivo.' })
  @ApiOkResponse({ type: FileResponseDto })
  getStatus(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUserContext): Promise<StoredFileResponse> {
    return this.filesService.getStatus(id, user.userId);
  }
}
