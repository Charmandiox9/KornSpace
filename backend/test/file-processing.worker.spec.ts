import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { beforeEach, describe, it } from 'node:test';
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { Message } from '@aws-sdk/client-sqs';
import { decideFailure, isPermanentFailure, processingAttempts, receiveCount, retryDelaySeconds } from '../src/files/file-processing.policy';
import { FileProcessingWorker } from '../src/files/file-processing.worker';

describe('Política de reintentos del procesamiento de archivos', () => {
  it('usa 5 intentos por defecto y rechaza configuraciones inválidas', () => {
    assert.equal(processingAttempts(undefined), 5);
    for (const invalid of ['', 'abc', '0', '-1', '21', '1.5']) assert.equal(processingAttempts(invalid), 5, invalid);
    assert.equal(processingAttempts('3'), 3);
    assert.equal(processingAttempts(' 20 '), 20);
  });

  it('interpreta ApproximateReceiveCount y lo trata como primer intento si falta', () => {
    assert.equal(receiveCount('4'), 4);
    for (const missing of [undefined, '', 'x', '0']) assert.equal(receiveCount(missing), 1, String(missing));
  });

  it('espera cada vez más entre intentos, con tope de 10 minutos', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 30].map(retryDelaySeconds), [30, 60, 120, 240, 480, 600, 600, 600]);
  });

  it('un objeto inexistente es un fallo permanente; los demás se reintentan', () => {
    assert.equal(isPermanentFailure(Object.assign(new Error('x'), { name: 'NoSuchKey' })), true);
    assert.equal(isPermanentFailure({ $metadata: { httpStatusCode: 404 } }), true);
    assert.equal(isPermanentFailure(new Error('timeout')), false);
    assert.equal(isPermanentFailure('boom'), false);
    assert.deepEqual(decideFailure(new Error('timeout'), 1, 5), { action: 'retry', delaySeconds: 30 });
    assert.deepEqual(decideFailure(new Error('timeout'), 4, 5), { action: 'retry', delaySeconds: 240 });
    assert.deepEqual(decideFailure(new Error('timeout'), 5, 5), { action: 'fail', reason: 'attempts-exhausted' });
    assert.deepEqual(decideFailure(Object.assign(new Error('x'), { name: 'NoSuchKey' }), 1, 5), { action: 'fail', reason: 'permanent' });
  });
});

interface FileRow { id: string; ownerId: string | null; status: 'PROCESSING' | 'AVAILABLE' | 'FAILED'; checksum: string | null; deletedAt: Date | null }

function createHarness(options: { s3?: (key: string) => Promise<unknown>; failDeadLetter?: boolean } = {}) {
  const files = new Map<string, FileRow>();
  const sent: unknown[] = [];
  const events: { userId: string; fileId: string; status: string }[] = [];
  const prisma = {
    storedFile: {
      findFirst: async ({ where }: { where: { id: string; status?: string } }) => {
        const file = files.get(where.id);
        return file && !file.deletedAt && (!where.status || file.status === where.status) ? file : null;
      },
      updateMany: async ({ where, data }: { where: { id: string; status: string }; data: Partial<FileRow> }) => {
        const file = files.get(where.id);
        if (!file || file.status !== where.status || file.deletedAt) return { count: 0 };
        Object.assign(file, data);
        return { count: 1 };
      },
    },
  };
  const s3 = { send: async (command: { input: { Key: string } }) => (options.s3 ?? (async () => ({ Body: Readable.from([Buffer.from('hola '), Buffer.from('mundo')]) })))(command.input.Key) };
  const sqs = {
    send: async (command: unknown) => {
      if (options.failDeadLetter && command instanceof SendMessageCommand) throw new Error('DLQ unavailable');
      sent.push(command);
      return {};
    },
  };
  process.env.SQS_DLQ_URL = 'http://sqs.test/dlq';
  const worker = new FileProcessingWorker(prisma as never, { publishFileStatus: (userId: string, fileId: string, status: string) => events.push({ userId, fileId, status }) } as never, {} as never);
  Object.assign(worker, { s3, sqs });
  const add = (id: string, status: FileRow['status'] = 'PROCESSING') => files.set(id, { id, ownerId: 'owner-1', status, checksum: null, deletedAt: null });
  const message = (id: string, receive = '1', body = JSON.stringify({ fileId: id, s3Key: `files/${id}` })): Message => ({ Body: body, ReceiptHandle: `handle-${id}`, Attributes: { ApproximateReceiveCount: receive } });
  const count = <T>(type: new (...args: never[]) => T) => sent.filter((command) => command instanceof type) as T[];
  return { worker, files, sent, events, add, message, count };
}

describe('Worker de procesamiento de archivos', () => {
  beforeEach(() => { delete process.env.FILE_PROCESSING_MAX_ATTEMPTS; });

  it('calcula el SHA-256, marca el archivo disponible, avisa al propietario y borra el mensaje', async () => {
    const h = createHarness();
    h.add('f1');
    await h.worker.processMessage(h.message('f1'));
    assert.equal(h.files.get('f1')?.status, 'AVAILABLE');
    assert.equal(h.files.get('f1')?.checksum, createHash('sha256').update('hola mundo').digest('hex'));
    assert.deepEqual(h.events, [{ userId: 'owner-1', fileId: 'f1', status: 'AVAILABLE' }]);
    assert.equal(h.count(DeleteMessageCommand).length, 1);
  });

  it('es idempotente: una entrega repetida no relee S3 ni vuelve a notificar', async () => {
    let reads = 0;
    const h = createHarness({ s3: async () => { reads += 1; return { Body: Readable.from([Buffer.from('x')]) }; } });
    h.add('f1', 'AVAILABLE');
    await h.worker.processMessage(h.message('f1', '2'));
    assert.equal(reads, 0);
    assert.equal(h.events.length, 0);
    assert.equal(h.count(DeleteMessageCommand).length, 1);
  });

  it('un fallo transitorio reprograma el mensaje con espera y deja el archivo en procesamiento', async () => {
    const h = createHarness({ s3: async () => { throw new Error('S3 timeout'); } });
    h.add('f1');
    await h.worker.processMessage(h.message('f1', '2'));
    const [change] = h.count(ChangeMessageVisibilityCommand);
    assert.equal(change?.input.VisibilityTimeout, 60);
    assert.equal(h.count(DeleteMessageCommand).length, 0);
    assert.equal(h.files.get('f1')?.status, 'PROCESSING');
    assert.equal(h.events.length, 0);
  });

  it('al agotar los intentos marca FAILED, avisa, copia el mensaje a la cola de errores y lo borra', async () => {
    const h = createHarness({ s3: async () => { throw new Error('S3 timeout'); } });
    h.add('f1');
    await h.worker.processMessage(h.message('f1', '5'));
    assert.equal(h.files.get('f1')?.status, 'FAILED');
    assert.deepEqual(h.events, [{ userId: 'owner-1', fileId: 'f1', status: 'FAILED' }]);
    const [copy] = h.count(SendMessageCommand);
    assert.equal(copy?.input.QueueUrl, 'http://sqs.test/dlq');
    assert.equal(copy?.input.MessageAttributes?.FailureReason?.StringValue, 'attempts-exhausted');
    assert.equal(h.count(DeleteMessageCommand).length, 1);
  });

  it('respeta FILE_PROCESSING_MAX_ATTEMPTS', async () => {
    process.env.FILE_PROCESSING_MAX_ATTEMPTS = '2';
    const h = createHarness({ s3: async () => { throw new Error('S3 timeout'); } });
    h.add('f1');
    await h.worker.processMessage(h.message('f1', '2'));
    assert.equal(h.files.get('f1')?.status, 'FAILED');
  });

  it('un objeto inexistente falla de inmediato sin esperar más intentos', async () => {
    const h = createHarness({ s3: async () => { throw Object.assign(new Error('missing'), { name: 'NoSuchKey' }); } });
    h.add('f1');
    await h.worker.processMessage(h.message('f1', '1'));
    assert.equal(h.files.get('f1')?.status, 'FAILED');
    assert.equal(h.count(SendMessageCommand)[0]?.input.MessageAttributes?.FailureReason?.StringValue, 'permanent');
  });

  it('un mensaje ilegible va a la cola de errores y se elimina', async () => {
    const h = createHarness();
    await h.worker.processMessage(h.message('x', '1', '{"fileId":42}'));
    await h.worker.processMessage(h.message('y', '1', 'no es json'));
    assert.equal(h.count(SendMessageCommand).length, 2);
    assert.equal(h.count(SendMessageCommand)[0]?.input.MessageAttributes?.FailureReason?.StringValue, 'invalid-message');
    assert.equal(h.count(DeleteMessageCommand).length, 2, 'ambos se eliminan de inmediato: reintentarlos nunca los arreglaría');
  });

  it('si la cola de errores no responde conserva el mensaje y no pierde el estado', async () => {
    const h = createHarness({ s3: async () => { throw new Error('S3 timeout'); }, failDeadLetter: true });
    h.add('f1');
    await h.worker.processMessage(h.message('f1', '5'));
    assert.equal(h.count(DeleteMessageCommand).length, 0, 'el mensaje se mantiene para que SQS lo reentregue');
    assert.equal(h.files.get('f1')?.status, 'PROCESSING', 'sólo se marca FAILED tras copiar el diagnóstico');
  });

  it('ignora mensajes sin cuerpo o sin recibo', async () => {
    const h = createHarness();
    await h.worker.processMessage({});
    await h.worker.processMessage({ Body: '{}' });
    assert.equal(h.sent.length, 0);
  });
});
