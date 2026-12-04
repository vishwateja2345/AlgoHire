import { Client } from 'minio';
import type { Readable } from 'node:stream';
import type { KernelConfig } from './config';
import { sleep } from './ids';

/**
 * S3-compatible object storage (SeaweedFS in the compose stack). Sheet images, photos and
 * admit card PDFs live here, never in Postgres; the database keeps only the object key.
 */
export class ObjectStore {
  private readonly client: Client;
  constructor(cfg: KernelConfig['s3']) {
    this.client = new Client({ endPoint: cfg.endPoint, port: cfg.port, useSSL: cfg.useSSL, accessKey: cfg.accessKey, secretKey: cfg.secretKey, region: cfg.region, pathStyle: true });
  }

  async ensureBucket(bucket: string, maxWaitMs = 90_000): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      try {
        if (!(await this.client.bucketExists(bucket))) await this.client.makeBucket(bucket);
        return;
      } catch (e) {
        if (Date.now() - t0 > maxWaitMs) throw e;
        await sleep(1_000);
      }
    }
  }

  async put(bucket: string, key: string, data: Buffer | Readable, contentType = 'application/octet-stream'): Promise<void> {
    await this.client.putObject(bucket, key, data as Buffer, undefined, { 'Content-Type': contentType });
  }

  async get(bucket: string, key: string): Promise<Buffer> {
    const stream = await this.client.getObject(bucket, key);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  async stream(bucket: string, key: string): Promise<Readable> {
    return this.client.getObject(bucket, key);
  }

  async exists(bucket: string, key: string): Promise<boolean> {
    try {
      await this.client.statObject(bucket, key);
      return true;
    } catch {
      return false;
    }
  }

  async size(bucket: string, key: string): Promise<number | null> {
    try {
      return (await this.client.statObject(bucket, key)).size;
    } catch {
      return null;
    }
  }

  async remove(bucket: string, key: string): Promise<void> {
    await this.client.removeObject(bucket, key);
  }
}
