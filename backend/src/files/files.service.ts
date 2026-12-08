import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Optional,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand, ListMultipartUploadsCommand } from '@aws-sdk/client-s3';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { PrismaService } from '../prisma/prisma.service';
import { folderAccess } from '../folders/folder-policy';
import { authorizeFile } from '../authorization/resource-policy';
import { fileAccess, nameConflict, validateFileName } from './file-policy';
import { FILE_STORAGE_CLIENTS, type FileStorageClients, type MultipartFile, type MultipartUpload, type ProcessFileMessage, type StoredFileResponse, type UploadFileResult, type UploadLifecycle } from './file.types';

const defaultAsyncThresholdBytes = 10 * 1024 * 1024;
const defaultMaxFileSizeBytes = 1024 * 1024 * 1024;

interface FileStorageConfiguration {
  endpoint: string;
  bucket: string;
  queueUrl: string;
  region: string;
  asyncThresholdBytes: number;
  maxFileSizeBytes: number;
}

interface FileStreamMetadata {
  stream: Transform;
  checksum: () => string;
  receivedBytes: () => number;
}

class InvalidFileBodyError extends Error {}
class OversizedFileBodyError extends Error {}

export class FileRangeNotSatisfiableError extends Error {
  constructor(readonly fileSize: number) {
    super('The requested file range is not satisfiable.');
  }
}

@Injectable()
export class FilesService {
  private readonly configuration: FileStorageConfiguration;
  private readonly s3: S3Client;
  private readonly sqs: SQSClient;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(FILE_STORAGE_CLIENTS) clients?: FileStorageClients,
  ) {
    this.configuration = {
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:4566',
      bucket: process.env.S3_BUCKET ?? 'kornspace-files',
      queueUrl: process.env.SQS_QUEUE_URL ?? 'http://localhost:4566/000000000000/kornspace-file-processing',
      region: process.env.AWS_REGION ?? 'us-east-1',
      asyncThresholdBytes: this.readPositiveInteger('FILE_ASYNC_THRESHOLD_BYTES', defaultAsyncThresholdBytes),
      maxFileSizeBytes: this.readPositiveInteger('FILE_MAX_SIZE_BYTES', defaultMaxFileSizeBytes),
    };
    const clientConfiguration = {
      endpoint: this.configuration.endpoint,
      region: this.configuration.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    };
    this.s3 = clients?.s3 ?? new S3Client(clientConfiguration);
    this.sqs = clients?.sqs ?? new SQSClient({
      ...clientConfiguration,
      endpoint: process.env.SQS_ENDPOINT ?? this.configuration.endpoint,
    });
  }

  async list(ownerId: string): Promise<StoredFileResponse[]> {
    try {
      const files = await this.prisma.storedFile.findMany({ where: { ownerId, deletedAt: null }, orderBy: { createdAt: 'desc' } });
      return files.map((file) => this.toResponse(file));
    } catch {
      throw new ServiceUnavailableException('No fue posible consultar los archivos.');
    }
  }

  async listTrash(ownerId: string): Promise<StoredFileResponse[]> {
    const files = await this.prisma.storedFile.findMany({ where: { ownerId, deletedAt: { not: null } }, orderBy: { deletedAt: 'desc' } });
    return files.map((file) => this.toResponse(file));
  }

  async moveToTrash(id: string, ownerId: string): Promise<void> {
    // La política de borrado vive en REQUIRED_ROLE.delete (ver desviación documentada allí).
    const { file } = await authorizeFile(this.prisma, id, ownerId, 'delete');
    const result = await this.prisma.storedFile.updateMany({ where: { id, ownerId: file.ownerId, deletedAt: null, deletionPending: false }, data: { deletedAt: new Date() } });
    if (!result.count) throw new NotFoundException('No se encontró el archivo.');
    const location = file.folderId ? (await this.prisma.folder.findUnique({ where: { id: file.folderId }, select: { name: true } }))?.name ?? null : null;
    await this.writeActivity(id, ownerId, 'FILE_TRASHED', location ?? 'ROOT');
  }

  async restoreFromTrash(id: string, ownerId: string, replaceFileId?: string): Promise<void> {
    const file = await this.prisma.storedFile.findFirst({ where: { id, ownerId, deletionPending: false, deletedAt: { not: null, gt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) } } });
    if (!file) throw new NotFoundException('No se encontró el archivo en la papelera.');
    let restored;
    try {
      restored = await this.prisma.$transaction(async (tx) => {
        const conflict = await tx.storedFile.findFirst({ where: { ownerId, folderId: file.folderId, name: file.name, deletedAt: null } });
        if (conflict && conflict.id !== replaceFileId) nameConflict(conflict);
        if (conflict) await tx.storedFile.update({ where: { id: conflict.id }, data: { deletedAt: new Date() } });
        const result = await tx.storedFile.updateMany({ where: { id, ownerId, deletedAt: file.deletedAt, deletionPending: false }, data: { deletedAt: null } });
        if (!result.count) throw new NotFoundException('El archivo ya no está disponible en la papelera.');
        return result;
      });
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
        const current = await this.prisma.storedFile.findFirst({ where: { ownerId, folderId: file.folderId, name: file.name, deletedAt: null } });
        nameConflict(current);
      }
      throw error;
    }
    if (!restored.count) throw new NotFoundException('El archivo ya no está en la papelera.');
    if (file.status === 'PROCESSING') await this.requeueProcessing(id);
    const location = file.folderId ? (await this.prisma.folder.findUnique({ where: { id: file.folderId }, select: { name: true } }))?.name ?? null : null;
    await this.writeActivity(id, ownerId, 'FILE_RESTORED', location ?? 'ROOT');
  }

  async permanentlyDelete(id: string, ownerId: string): Promise<void> {
    const file = await this.prisma.storedFile.findFirst({ where: { id, ownerId, deletedAt: { not: null } } });
    if (!file) throw new NotFoundException('No se encontró el archivo en la papelera.');
    try {
      const claimed = await this.prisma.storedFile.updateMany({ where: { id, ownerId, deletedAt: file.deletedAt }, data: { deletionPending: true } });
      if (!claimed.count) throw new NotFoundException('El archivo ya no está en la papelera.');
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.configuration.bucket, Key: file.s3Key }));
      const actor = await this.prisma.user.findUnique({ where: { id: ownerId }, select: { name: true, email: true } });
      const location = file.folderId ? (await this.prisma.folder.findUnique({ where: { id: file.folderId }, select: { name: true } }))?.name ?? null : null;
      await this.prisma.$transaction(async (tx) => {
        await tx.resourceActivity.updateMany({ where: { fileId: id }, data: { fileId: null } });
        await tx.resourceActivity.create({ data: { resourceType: 'FILE', resourceId: id, actorId: ownerId, actorName: actor?.name ?? actor?.email ?? '', action: 'FILE_DELETED', detail: location ?? 'ROOT' } });
        await tx.storedFile.deleteMany({ where: { id, ownerId, deletionPending: true } });
      });
    } catch (error: unknown) {
      if (error instanceof NotFoundException) throw error;
      throw new ServiceUnavailableException('La eliminación está pendiente. Puedes reintentar.');
    }
  }

  async emptyTrash(ownerId: string): Promise<{ deleted: number; pending: number }> {
    const files = await this.prisma.storedFile.findMany({ where: { ownerId, deletedAt: { not: null } } });
    let deleted = 0;
    for (const file of files) {
      try { await this.permanentlyDelete(file.id, ownerId); deleted += 1; } catch { /* Keep pending metadata for retry. */ }
    }
    return { deleted, pending: files.length - deleted };
  }

  async purgeExpiredTrash(): Promise<void> {
    const expired = await this.prisma.storedFile.findMany({ where: { deletedAt: { not: null }, OR: [{ deletedAt: { lte: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) } }, { deletionPending: true }] }, take: 50 });
    for (const file of expired) {
      try {
        if (file.ownerId) await this.permanentlyDelete(file.id, file.ownerId);
      } catch { /* Keep metadata in trash so the next sweep retries cleanup. */ }
    }
  }

  async upload(
    source: Readable,
    name: string,
    contentType: string,
    sizeBytes: number,
    ownerId: string,
    lifecycle: UploadLifecycle = {},
  ): Promise<UploadFileResult> {
    return this.storeUpload({ name, contentType, sizeBytes }, ownerId, lifecycle,
      (key, asynchronous) => this.writeSingleObject(source, key, contentType, sizeBytes, asynchronous, lifecycle.signal));
  }

  async startMultipart(fileId: string, contentType: string): Promise<string> {
    const response = await this.s3.send(new CreateMultipartUploadCommand({
      Bucket: this.configuration.bucket, Key: `files/${fileId}`, ContentType: contentType.trim(),
    }));
    if (!response.UploadId) throw new ServiceUnavailableException('No se pudo iniciar la carga por partes.');
    return response.UploadId;
  }

  async uploadPart(fileId: string, uploadId: string, partNumber: number, body: Buffer, signal: AbortSignal): Promise<string> {
    const result = await this.s3.send(new UploadPartCommand({
      Bucket: this.configuration.bucket, Key: `files/${fileId}`, UploadId: uploadId,
      PartNumber: partNumber, Body: body, ContentLength: body.length,
    }), { abortSignal: signal });
    if (!result.ETag) throw new ServiceUnavailableException('El almacenamiento no confirmó la parte.');
    return result.ETag;
  }

  async completeMultipart(file: MultipartUpload, ownerId: string, lifecycle: UploadLifecycle): Promise<UploadFileResult> {
    return this.storeUpload(file, ownerId, { folderId: file.folderId, replaceFileId: file.replaceFileId, ...lifecycle }, async (key, asynchronous) => {
      await this.s3.send(new CompleteMultipartUploadCommand({
        Bucket: this.configuration.bucket, Key: key, UploadId: file.uploadId,
        MultipartUpload: { Parts: file.parts.map((ETag, index) => ({ ETag, PartNumber: index + 1 })) },
      }));
      if (asynchronous) return null;
      const { Body } = await this.s3.send(new GetObjectCommand({ Bucket: this.configuration.bucket, Key: key }), { abortSignal: lifecycle.signal });
      if (!(Body instanceof Readable)) throw new Error('The completed object has no readable body');
      const content = this.createHashingStream(Body, file.sizeBytes);
      for await (const _ of content.stream) { /* Drain the stream to calculate its checksum. */ }
      return content.checksum();
    });
  }

  async abortMultipart(fileId: string, uploadId?: string): Promise<void> {
    const key = `files/${fileId}`;
    const ids = uploadId ? [uploadId] : (await this.s3.send(new ListMultipartUploadsCommand({
      Bucket: this.configuration.bucket, Prefix: key,
    }))).Uploads?.filter((upload) => upload.Key === key).map((upload) => upload.UploadId) ?? [];
    for (const id of ids) {
      if (!id) continue;
      try {
        await this.s3.send(new AbortMultipartUploadCommand({ Bucket: this.configuration.bucket, Key: key, UploadId: id }));
      } catch (error: unknown) {
        if (!(error instanceof Error) || error.name !== 'NoSuchUpload') throw error;
      }
    }
  }

  async checkUploadTarget({ name, contentType, sizeBytes, folderId, replaceFileId }: MultipartFile, actorId: string): Promise<{ ownerId: string; normalizedName: string }> {
    const normalizedName = this.validateUpload(name, contentType, sizeBytes);
    const ownerId = folderId ? (await folderAccess(this.prisma, folderId, actorId, true)).folder.ownerId : actorId;
    const collision = await this.prisma.storedFile.findFirst({ where: { ownerId, folderId: folderId ?? null, name: normalizedName, deletedAt: null } });
    if (collision && collision.id !== replaceFileId) nameConflict(collision);
    return { ownerId, normalizedName };
  }

  private async storeUpload(
    { name, contentType, sizeBytes }: MultipartFile, actorId: string, lifecycle: UploadLifecycle,
    writeObject: (key: string, asynchronous: boolean) => Promise<string | null>,
  ): Promise<UploadFileResult> {
    const { ownerId, normalizedName } = await this.checkUploadTarget({ name, contentType, sizeBytes, folderId: lifecycle.folderId, replaceFileId: lifecycle.replaceFileId }, actorId);
    lifecycle.signal?.throwIfAborted();
    const id = lifecycle.fileId ?? randomUUID();
    const s3Key = `files/${id}`;
    const asynchronous = sizeBytes > this.configuration.asyncThresholdBytes;
    let checksum: string | null;
    try {
      checksum = await writeObject(s3Key, asynchronous);
      lifecycle.signal?.throwIfAborted();
      await lifecycle.beforeCommit?.();
    } catch (error: unknown) {
      await this.deleteObjectQuietly(s3Key);
      if (error instanceof InvalidFileBodyError) {
        throw new BadRequestException(error.message);
      }
      if (error instanceof OversizedFileBodyError) {
        throw new PayloadTooLargeException(`El tamaño máximo permitido es ${this.configuration.maxFileSizeBytes} bytes.`);
      }
      throw new ServiceUnavailableException('No fue posible guardar el archivo en el almacenamiento.');
    }

    let replacedId: string | undefined;
    const replacedAt = new Date();
    let file: Awaited<ReturnType<PrismaService['storedFile']['create']>>;
    try {
      const create = (tx: Pick<PrismaService, 'storedFile'>) => tx.storedFile.create({
        data: {
          id,
          name: normalizedName,
          contentType: contentType.trim(),
          sizeBytes: BigInt(sizeBytes),
          s3Key,
          ownerId,
          folderId: lifecycle.folderId ?? null,
          checksum,
          status: asynchronous ? 'PROCESSING' : 'AVAILABLE',
        },
      });
      file = await this.prisma.$transaction(async (tx) => {
        const target = await tx.storedFile.findFirst({ where: { ownerId, folderId: lifecycle.folderId ?? null, name: normalizedName, deletedAt: null } });
        if (target && target.id !== lifecycle.replaceFileId) nameConflict(target);
        if (target) {
          await tx.storedFile.update({ where: { id: target.id }, data: { deletedAt: replacedAt } });
          const actor = await tx.user.findUnique({ where: { id: actorId }, select: { name: true, email: true } });
          await tx.resourceActivity.create({ data: { resourceType: 'FILE', resourceId: target.id, fileId: target.id, actorId, actorName: actor?.name ?? actor?.email ?? '', action: 'FILE_TRASHED', detail: lifecycle.folderId ? (await tx.folder.findUnique({ where: { id: lifecycle.folderId }, select: { name: true } }))?.name ?? 'ROOT' : 'ROOT' } });
          replacedId = target.id;
        }
        const created = await create(tx);
        if (target) {
          const grants = await tx.filePermission.findMany({ where: { fileId: target.id } });
          if (grants.length) await tx.filePermission.createMany({ data: grants.map((grant) => ({ fileId: created.id, userId: grant.userId, role: grant.role })) });
        }
        return created;
      });
    } catch (error: unknown) {
      await this.deleteObjectQuietly(s3Key);
      if (error instanceof ConflictException) throw error;
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
        const current = await this.prisma.storedFile.findFirst({ where: { ownerId, folderId: lifecycle.folderId ?? null, name: normalizedName, deletedAt: null } });
        nameConflict(current);
      }
      throw new ServiceUnavailableException('El archivo llegó al almacenamiento, pero no fue posible guardar sus metadatos.');
    }

    if (asynchronous) {
      const message: ProcessFileMessage = { fileId: id, s3Key };
      try {
        await this.sqs.send(new SendMessageCommand({
          QueueUrl: this.configuration.queueUrl,
          MessageBody: JSON.stringify(message),
        }));
      } catch {
        await this.prisma.storedFile.delete({ where: { id } }).catch(() => undefined);
        await this.deleteObjectQuietly(s3Key);
        if (replacedId) await this.prisma.storedFile.updateMany({ where: { id: replacedId, deletedAt: replacedAt, deletionPending: false }, data: { deletedAt: null } }).catch(() => undefined);
        throw new ServiceUnavailableException('No fue posible programar el procesamiento del archivo.');
      }
    }

    const folderName = lifecycle.folderId ? (await this.prisma.folder.findUnique({ where: { id: lifecycle.folderId }, select: { name: true } }))?.name ?? null : null;
    await this.writeActivity(id, actorId, 'UPLOADED', folderName ?? 'ROOT');
    return { file: this.toResponse(file), asynchronous };
  }

  async cleanupUpload(fileId: string): Promise<void> {
    // Disable downloads before deleting an object; retain FAILED metadata if cleanup must retry.
    await this.prisma.storedFile.updateMany({ where: { id: fileId }, data: { status: 'FAILED' } });
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.configuration.bucket, Key: `files/${fileId}` }));
    await this.prisma.storedFile.deleteMany({ where: { id: fileId } });
  }

  async requeueProcessing(fileId: string): Promise<void> {
    const message: ProcessFileMessage = { fileId, s3Key: `files/${fileId}` };
    await this.sqs.send(new SendMessageCommand({ QueueUrl: this.configuration.queueUrl, MessageBody: JSON.stringify(message) }));
  }

  async getDownload(id: string, ownerId: string, includeTrash = false, requestedRange?: string): Promise<{ file: StoredFileResponse; body: Readable; contentLength: number; contentRange?: string; partial: boolean }> {
    const { file } = await authorizeFile(this.prisma, id, ownerId, 'download');
    if (file.deletionPending || file.deletedAt && (!includeTrash || file.ownerId !== ownerId)) {
      throw new NotFoundException('No se encontró el archivo solicitado.');
    }
    if (file.status !== 'AVAILABLE') {
      throw new ServiceUnavailableException('El archivo todavía no está disponible.');
    }

    const fileSize = Number(file.sizeBytes);
    const parsedRange = this.parseByteRange(requestedRange, fileSize);
    let body: Readable | undefined;
    let contentLength = fileSize;
    let contentRange: string | undefined;
    try {
      const result = await this.s3.send(new GetObjectCommand({
        Bucket: this.configuration.bucket,
        Key: file.s3Key,
        ...(parsedRange ? { Range: `bytes=${parsedRange.start}-${parsedRange.end}` } : {}),
      }));
      if (result.Body && 'pipe' in result.Body) body = result.Body as Readable;
      if (parsedRange) {
        const expectedLength = parsedRange.end - parsedRange.start + 1;
        if (body && !result.ContentRange && result.$metadata.httpStatusCode !== 206 && result.ContentLength !== expectedLength) {
          body = this.sliceReadable(body, parsedRange.start, expectedLength);
        }
        contentLength = expectedLength;
        contentRange = result.ContentRange ?? `bytes ${parsedRange.start}-${parsedRange.end}/${fileSize}`;
      }
    } catch {
      throw new ServiceUnavailableException('No fue posible recuperar el archivo del almacenamiento.');
    }
    if (!body) {
      throw new ServiceUnavailableException('El almacenamiento no devolvió el contenido del archivo.');
    }
    return { file: this.toResponse(file), body, contentLength, ...(contentRange ? { contentRange } : {}), partial: !!parsedRange };
  }

  private parseByteRange(rangeHeader: string | undefined, fileSize: number): { start: number; end: number } | undefined {
    const normalizedRange = rangeHeader?.trim();
    if (!normalizedRange || normalizedRange.includes(',')) return undefined;
    const match = /^bytes=(\d*)-(\d*)$/u.exec(normalizedRange);
    if (!match || (!match[1] && !match[2])) return undefined;

    let start: number;
    let end: number;
    if (!match[1]) {
      const suffixLength = Number(match[2]);
      if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) throw new FileRangeNotSatisfiableError(fileSize);
      start = Math.max(0, fileSize - suffixLength);
      end = fileSize - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Number(match[2]) : fileSize - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= fileSize || end < start) {
        throw new FileRangeNotSatisfiableError(fileSize);
      }
      end = Math.min(end, fileSize - 1);
    }
    return { start, end };
  }

  private sliceReadable(source: Readable, offset: number, length: number): Readable {
    let skippedBytes = 0;
    let sentBytes = 0;
    const slice = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        let chunkOffset = 0;
        if (skippedBytes < offset) {
          const bytesToSkip = Math.min(offset - skippedBytes, chunk.length);
          skippedBytes += bytesToSkip;
          chunkOffset = bytesToSkip;
        }
        const remainingBytes = length - sentBytes;
        const bytesToSend = Math.min(chunk.length - chunkOffset, remainingBytes);
        if (bytesToSend > 0) {
          sentBytes += bytesToSend;
          this.push(chunk.subarray(chunkOffset, chunkOffset + bytesToSend));
        }
        callback();
        if (sentBytes >= length) {
          source.unpipe(slice);
          source.destroy();
          this.push(null);
        }
      },
    });
    source.on('error', (error: Error) => slice.destroy(error));
    source.pipe(slice);
    return slice;
  }

  async getStatus(id: string, ownerId: string): Promise<StoredFileResponse> {
    // El estado es un metadato: lo ven propietario, editores y lectores.
    const { file } = await authorizeFile(this.prisma, id, ownerId, 'view');
    return this.toResponse(file);
  }

  private validateUpload(name: string, contentType: string, sizeBytes: number): string {
    const normalizedName = validateFileName(name);
    if (!normalizedName || normalizedName.length > 255 || /[\u0000-\u001f]/u.test(normalizedName)) {
      throw new BadRequestException('El nombre del archivo no es válido.');
    }
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new BadRequestException('El archivo debe contener al menos un byte y declarar un tamaño válido.');
    }
    if (sizeBytes > this.configuration.maxFileSizeBytes) {
      throw new PayloadTooLargeException(`El tamaño máximo permitido es ${this.configuration.maxFileSizeBytes} bytes.`);
    }
    const normalizedContentType = contentType.trim();
    const mimeTypePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\s*;\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+|"[^"\r\n]*"))*$/u;
    if (!normalizedContentType || normalizedContentType.length > 255 || !mimeTypePattern.test(normalizedContentType)) {
      throw new BadRequestException('El tipo de contenido no es válido.');
    }
    return normalizedName;
  }

  private async writeSingleObject(source: Readable, key: string, contentType: string, sizeBytes: number, asynchronous: boolean, signal?: AbortSignal): Promise<string | null> {
    const content = this.createHashingStream(source, sizeBytes);
    const storageController = new AbortController();
    const abort = () => {
      source.unpipe(content.stream);
      if (content.receivedBytes() === sizeBytes) {
        // Wait for acknowledgement before compensating a PUT that received all bytes.
        if (!content.stream.writableEnded) content.stream.end();
      } else {
        content.stream.destroy();
        storageController.abort();
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await this.s3.send(new PutObjectCommand({
        Bucket: this.configuration.bucket, Key: key, Body: content.stream,
        ContentLength: sizeBytes, ContentType: contentType.trim(),
      }), { abortSignal: storageController.signal });
      return asynchronous ? null : content.checksum();
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  private createHashingStream(source: Readable, expectedSizeBytes: number): FileStreamMetadata {
    const hash = createHash('sha256');
    let sizeBytes = 0;
    const maxFileSizeBytes = this.configuration.maxFileSizeBytes;
    const stream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.byteLength;
        if (sizeBytes > maxFileSizeBytes) {
          callback(new OversizedFileBodyError());
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
      flush: (callback) => {
        if (sizeBytes === 0) {
          callback(new InvalidFileBodyError('No se permiten archivos vacíos.'));
          return;
        }
        if (sizeBytes !== expectedSizeBytes) {
          callback(new InvalidFileBodyError('El tamaño recibido no coincide con Content-Length.'));
          return;
        }
        callback();
      },
    });
    source.once('error', (error: Error) => stream.destroy(error));
    // A transport abort may precede the SDK attaching its stream consumer.
    stream.on('error', () => undefined);
    source.pipe(stream);
    return { stream, checksum: () => hash.digest('hex'), receivedBytes: () => sizeBytes };
  }

  private async deleteObjectQuietly(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.configuration.bucket, Key: key })).catch(() => undefined);
  }

  private async writeActivity(fileId: string, userId: string, action: string, detail: string | null): Promise<void> {
    try {
      const actor = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
      await this.prisma.resourceActivity.create({ data: { resourceType: 'FILE', resourceId: fileId, fileId, actorId: userId, actorName: actor?.name ?? actor?.email ?? '', action, detail } });
    } catch { /* Activity must not roll back a completed file operation. */ }
  }

  private toResponse(file: {
    id: string;
    ownerId: string | null;
    name: string;
    description: string | null;
    contentType: string;
    sizeBytes: bigint;
    status: 'PROCESSING' | 'AVAILABLE' | 'FAILED';
    checksum: string | null;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
  }): StoredFileResponse {
    return {
      id: file.id,
      ownerId: file.ownerId,
      name: file.name,
      description: file.description,
      contentType: file.contentType,
      sizeBytes: Number(file.sizeBytes),
      status: file.status,
      checksum: file.checksum,
      createdAt: file.createdAt.toISOString(),
      updatedAt: file.updatedAt.toISOString(),
      deletedAt: file.deletedAt?.toISOString() ?? null,
    };
  }

  private readPositiveInteger(name: string, fallback: number): number {
    const parsed = Number(process.env[name]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  }
}
