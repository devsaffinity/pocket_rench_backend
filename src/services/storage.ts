import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';

/**
 * Object storage. Keys under `public/` are served through CloudFront (PUBLIC_MEDIA_BASE_URL);
 * keys under `private/` (ID documents, licences, refund evidence) are only reachable via short-lived signed URLs.
 */
export interface StorageDriver {
  /** URL the app PUTs the file bytes to. */
  createUploadUrl(key: string, contentType: string, size: number): Promise<{ url: string; headers: Record<string, string> }>;
  head(key: string): Promise<{ size: number; contentType?: string } | null>;
  getBuffer(key: string): Promise<Buffer>;
  putBuffer(key: string, body: Buffer, contentType: string): Promise<void>;
  remove(key: string): Promise<void>;
  publicUrl(key: string): string;
  signedUrl(key: string, expiresInSec?: number): Promise<string>;
}

const UPLOAD_URL_TTL = 15 * 60;

class S3Driver implements StorageDriver {
  private client = new S3Client({ region: env.AWS_REGION });
  private bucket = env.S3_BUCKET!;

  async createUploadUrl(key: string, contentType: string, size: number) {
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: size }),
      { expiresIn: UPLOAD_URL_TTL },
    );
    return { url, headers: { 'Content-Type': contentType } };
  }

  async head(key: string) {
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: res.ContentLength ?? 0, contentType: res.ContentType };
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404 || status === 403) return null;
      throw err;
    }
  }

  async getBuffer(key: string) {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const bytes = await res.Body!.transformToByteArray();
    return Buffer.from(bytes);
  }

  async putBuffer(key: string, body: Buffer, contentType: string) {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  }

  async remove(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  publicUrl(key: string) {
    return `${env.PUBLIC_MEDIA_BASE_URL!.replace(/\/$/, '')}/${key}`;
  }

  async signedUrl(key: string, expiresInSec = 3600) {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: expiresInSec,
    });
  }
}

/** Development driver: files on local disk, uploaded through PUT /api/v1/media/local-upload/:token. */
class LocalDriver implements StorageDriver {
  private root = path.resolve(env.LOCAL_UPLOAD_DIR);

  private file(key: string) {
    const full = path.resolve(this.root, key);
    if (!full.startsWith(this.root)) throw new Error('Invalid key');
    return full;
  }

  async createUploadUrl(key: string, contentType: string, size: number) {
    const token = jwt.sign({ key, contentType, size }, env.JWT_ACCESS_SECRET, { expiresIn: UPLOAD_URL_TTL });
    return {
      url: `${env.API_PUBLIC_URL}/api/v1/media/local-upload/${token}`,
      headers: { 'Content-Type': contentType },
    };
  }

  verifyUploadToken(token: string): { key: string; contentType: string; size: number } | null {
    try {
      return jwt.verify(token, env.JWT_ACCESS_SECRET) as { key: string; contentType: string; size: number };
    } catch {
      return null;
    }
  }

  async head(key: string) {
    try {
      const stat = await fs.stat(this.file(key));
      return { size: stat.size };
    } catch {
      return null;
    }
  }

  getBuffer(key: string) {
    return fs.readFile(this.file(key));
  }

  async putBuffer(key: string, body: Buffer, _contentType?: string) {
    const full = this.file(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, body);
  }

  async remove(key: string) {
    await fs.rm(this.file(key), { force: true });
  }

  publicUrl(key: string) {
    return `${env.API_PUBLIC_URL}/uploads/${key}`;
  }

  async signedUrl(key: string) {
    return this.publicUrl(key);
  }
}

export const storage: StorageDriver = env.STORAGE_DRIVER === 's3' ? new S3Driver() : new LocalDriver();
export const localStorageDriver = storage instanceof LocalDriver ? storage : null;

export const mediaUrl = (key?: string | null) => (key ? storage.publicUrl(key) : null);
