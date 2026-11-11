import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient, type Message } from '@aws-sdk/client-sqs';
import { PrismaService } from '../prisma/prisma.service';
import type { ProcessFileMessage } from './file.types';
import { FileEventsGateway } from './file-events.gateway';
import { FilesService } from './files.service';
import { decideFailure, processingAttempts, receiveCount } from './file-processing.policy';

@Injectable()
export class FileProcessingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FileProcessingWorker.name);
  private readonly s3: S3Client;
  private readonly sqs: SQSClient;
  private readonly queueUrl = process.env.SQS_QUEUE_URL ?? 'http://localhost:4566/000000000000/kornspace-file-processing';
  private readonly deadLetterUrl = process.env.SQS_DLQ_URL;
  private readonly bucket = process.env.S3_BUCKET ?? 'kornspace-files';
  private running = true;
  private trashSweep?: ReturnType<typeof setInterval>;

  constructor(private readonly prisma: PrismaService, private readonly fileEvents: FileEventsGateway, private readonly filesService: FilesService) {
    const configuration = {
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:4566',
      region: process.env.AWS_REGION ?? 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
      },
    };
    this.s3 = new S3Client(configuration);
    this.sqs = new SQSClient({
      ...configuration,
      endpoint: process.env.SQS_ENDPOINT ?? configuration.endpoint,
    });
  }

  onModuleInit(): void {
    if (process.env.NODE_ENV !== 'test') {
      this.trashSweep = setInterval(() => { void this.filesService.purgeExpiredTrash().catch(() => this.logger.warn('Trash cleanup will retry.')); }, 60 * 60 * 1000);
      this.trashSweep.unref();
      void this.filesService.purgeExpiredTrash().catch(() => this.logger.warn('Trash cleanup will retry.'));
    }
    if (process.env.NODE_ENV !== 'test') {
      void this.consume();
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.trashSweep);
    this.running = false;
    this.s3.destroy();
    this.sqs.destroy();
  }

  private async consume(): Promise<void> {
    while (this.running) {
      try {
        const response = await this.sqs.send(new ReceiveMessageCommand({
          QueueUrl: this.queueUrl,
          MaxNumberOfMessages: 5,
          WaitTimeSeconds: 10,
          VisibilityTimeout: 300,
          MessageAttributeNames: ['All'],
          MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        }));
        for (const message of response.Messages ?? []) {
          await this.processMessage(message);
        }
      } catch (error: unknown) {
        if (this.running) {
          this.logger.error(`File queue polling failed: ${this.errorMessage(error)}`);
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
      }
    }
  }

  /** Handles one SQS message; resolves once it was deleted, retried with backoff or dead-lettered. */
  async processMessage(sqsMessage: Message): Promise<void> {
    const { Body: body, ReceiptHandle: receiptHandle } = sqsMessage;
    if (!body || !receiptHandle) {
      return;
    }
    const attempt = receiveCount(sqsMessage.Attributes?.ApproximateReceiveCount);
    let message: ProcessFileMessage | undefined;
    try {
      const parsedMessage = this.parseBody(body);
      if (!this.isProcessFileMessage(parsedMessage)) {
        await this.copyToDeadLetter(body, 'invalid-message');
        await this.deleteMessage(receiptHandle);
        return;
      }
      message = parsedMessage;
      const file = await this.prisma.storedFile.findFirst({ where: { id: message.fileId, deletedAt: null } });
      if (!file || file.status !== 'PROCESSING') {
        // Already processed, failed or deleted: redelivery is idempotent and must not touch the file again.
        await this.deleteMessage(receiptHandle);
        return;
      }
      const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: message.s3Key }));
      if (!object.Body || !('on' in object.Body)) {
        throw new Error('S3 object body is unavailable.');
      }
      const hash = createHash('sha256');
      for await (const chunk of object.Body as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
      }
      const updated = await this.prisma.storedFile.updateMany({
        where: { id: message.fileId, status: 'PROCESSING', deletedAt: null },
        data: { checksum: hash.digest('hex'), status: 'AVAILABLE' },
      });
      if (updated.count > 0 && file.ownerId) this.fileEvents.publishFileStatus(file.ownerId, file.id, 'AVAILABLE');
      await this.deleteMessage(receiptHandle);
      this.logger.log(`File processing completed: ${message.fileId}`);
    } catch (error: unknown) {
      await this.handleFailure(error, attempt, body, receiptHandle, message);
    }
  }

  private async handleFailure(error: unknown, attempt: number, body: string, receiptHandle: string, message: ProcessFileMessage | undefined): Promise<void> {
    const decision = decideFailure(error, attempt, processingAttempts());
    if (decision.action === 'retry') {
      this.logger.warn(`File processing failed (attempt ${attempt}); retrying in ${decision.delaySeconds}s: ${this.errorMessage(error)}`);
      await this.sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receiptHandle, VisibilityTimeout: decision.delaySeconds })).catch(() => this.logger.warn('Retry delay could not be set; SQS will redeliver after the default timeout.'));
      return;
    }
    this.logger.error(`File processing gave up (${decision.reason}) after ${attempt} attempt(s): ${this.errorMessage(error)}`);
    try {
      // Copy first: if any later step fails the message is redelivered and the diagnosis copy is never lost.
      await this.copyToDeadLetter(body, decision.reason);
      if (message) await this.markFailed(message.fileId);
      await this.deleteMessage(receiptHandle);
    } catch (cleanupError: unknown) {
      // Neither the status nor the dead-letter copy is lost: the message stays in the queue and SQS redrive moves it after the next receives.
      this.logger.error(`Could not finalize the failed message; it will be redelivered: ${this.errorMessage(cleanupError)}`);
    }
  }

  /** Marks a still-processing file as FAILED so the user does not wait forever, and notifies the owner. */
  private async markFailed(fileId: string): Promise<void> {
    const file = await this.prisma.storedFile.findFirst({ where: { id: fileId, status: 'PROCESSING', deletedAt: null } });
    if (!file) return;
    const updated = await this.prisma.storedFile.updateMany({ where: { id: fileId, status: 'PROCESSING', deletedAt: null }, data: { status: 'FAILED' } });
    if (updated.count > 0 && file.ownerId) this.fileEvents.publishFileStatus(file.ownerId, file.id, 'FAILED');
  }

  /** Keeps a copy of messages that cannot be processed so they can be diagnosed or replayed. */
  private async copyToDeadLetter(body: string, reason: string): Promise<void> {
    if (!this.deadLetterUrl) {
      this.logger.warn('SQS_DLQ_URL is not configured; the failed message is discarded after being logged.');
      return;
    }
    await this.sqs.send(new SendMessageCommand({
      QueueUrl: this.deadLetterUrl,
      MessageBody: body,
      MessageAttributes: { FailureReason: { DataType: 'String', StringValue: reason } },
    }));
  }

  private async deleteMessage(receiptHandle: string): Promise<void> {
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receiptHandle }));
  }

  /** A body that is not JSON can never succeed, so it is treated like any other invalid message. */
  private parseBody(body: string): unknown {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'Unknown error';
  }

  private isProcessFileMessage(value: unknown): value is ProcessFileMessage {
    if (typeof value !== 'object' || value === null) return false;
    const record = value as Record<string, unknown>;
    return typeof record.fileId === 'string' && typeof record.s3Key === 'string';
  }
}
