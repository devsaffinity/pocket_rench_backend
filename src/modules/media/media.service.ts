import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { Types } from 'mongoose';
import { logger } from '../../config/logger';
import { enqueue, registerJobHandler } from '../../jobs/queue';
import { mediaUrl, storage } from '../../services/storage';
import { ApiError } from '../../utils/errors';
import { Media, type IMedia, type MediaKind, type MediaPurpose } from './media.model';
import { EXTENSIONS, MIME_KINDS, PURPOSE_RULES } from './media.rules';

export async function createUpload(
  ownerId: string,
  input: { purpose: MediaPurpose; mimeType: string; size: number; fileName?: string; durationSec?: number },
) {
  const mimeType = input.mimeType.toLowerCase();
  const rule = PURPOSE_RULES[input.purpose];
  const kind = MIME_KINDS[mimeType];
  if (!kind || (rule.mimeTypes && !rule.mimeTypes.includes(mimeType)))
    throw ApiError.unprocessable(`File type ${mimeType} is not allowed here`, 'FILE_TYPE_NOT_ALLOWED');
  const max = rule.maxSize[kind];
  if (!max) throw ApiError.unprocessable(`${kind} files are not allowed here`, 'FILE_TYPE_NOT_ALLOWED');
  if (input.size > max)
    throw ApiError.unprocessable(`File is too large (max ${Math.round(max / 1024 / 1024)} MB)`, 'FILE_TOO_LARGE');

  const prefix = rule.isPrivate ? 'private' : 'public';
  const key = `${prefix}/${input.purpose}/${ownerId}/${randomUUID()}.${EXTENSIONS[mimeType]}`;
  const media = await Media.create({
    ownerId,
    purpose: input.purpose,
    kind,
    key,
    isPrivate: rule.isPrivate,
    mimeType,
    size: input.size,
    originalName: input.fileName?.slice(0, 200),
    durationSec: input.durationSec,
  });
  const upload = await storage.createUploadUrl(key, mimeType, input.size);
  return { mediaId: String(media._id), method: 'PUT' as const, uploadUrl: upload.url, headers: upload.headers };
}

export async function completeUpload(ownerId: string, mediaId: string) {
  const media = await Media.findOne({ _id: mediaId, ownerId });
  if (!media) throw ApiError.notFound('File not found');
  if (media.status === 'uploaded') return serializeMediaAsync(media);

  const head = await storage.head(media.key);
  if (!head) throw ApiError.unprocessable('The file has not been uploaded yet', 'UPLOAD_MISSING');
  const max = PURPOSE_RULES[media.purpose].maxSize[media.kind] ?? 0;
  if (head.size > max) {
    await storage.remove(media.key);
    await media.deleteOne();
    throw ApiError.unprocessable('File is too large', 'FILE_TOO_LARGE');
  }
  media.size = head.size;
  media.status = 'uploaded';
  await media.save();
  if (media.kind === 'image') await enqueue('thumbnail', { mediaId: String(media._id) });
  return serializeMediaAsync(media);
}

/**
 * Validates media the user wants to attach (owned by them, uploaded, right purpose and kind),
 * and marks it as attached. Returns the media docs in the given order.
 */
export async function consumeMedia(
  ownerId: string,
  mediaIds: string[],
  purpose: MediaPurpose,
  opts: { kinds?: MediaKind[]; attachTo?: { type: string; id: Types.ObjectId | string } } = {},
): Promise<IMedia[]> {
  const ids = [...new Set(mediaIds)];
  if (!ids.length) return [];
  const docs = await Media.find({ _id: { $in: ids }, ownerId }).lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const result: IMedia[] = [];
  for (const id of ids) {
    const doc = byId.get(id);
    if (!doc) throw ApiError.unprocessable('Attachment not found', 'MEDIA_NOT_FOUND');
    if (doc.purpose !== purpose) throw ApiError.unprocessable('Attachment was uploaded for another purpose', 'MEDIA_WRONG_PURPOSE');
    if (doc.status !== 'uploaded') throw ApiError.unprocessable('Attachment upload is not complete', 'MEDIA_NOT_UPLOADED');
    if (opts.kinds && !opts.kinds.includes(doc.kind))
      throw ApiError.unprocessable(`Attachment must be: ${opts.kinds.join(', ')}`, 'MEDIA_WRONG_KIND');
    result.push(doc);
  }
  if (opts.attachTo) {
    await Media.updateMany(
      { _id: { $in: ids } },
      { attachedTo: { type: opts.attachTo.type, id: new Types.ObjectId(String(opts.attachTo.id)) } },
    );
  }
  return result;
}

export interface MediaRef {
  mediaId: Types.ObjectId;
  key: string;
  kind: MediaKind;
  mimeType: string;
  size: number;
  name?: string;
  thumbKey?: string;
  durationSec?: number;
  isPrivate?: boolean;
}

export const toMediaRef = (m: IMedia): MediaRef => ({
  mediaId: m._id,
  key: m.key,
  kind: m.kind,
  mimeType: m.mimeType,
  size: m.size,
  name: m.originalName,
  thumbKey: m.thumbKey,
  durationSec: m.durationSec,
  isPrivate: m.isPrivate,
});

/** Public media (request photos, chat, avatars) → CDN URL. Thumbnails are generated a few seconds after upload. */
export function serializeMediaRef(ref: MediaRef) {
  return {
    id: String(ref.mediaId),
    kind: ref.kind,
    mimeType: ref.mimeType,
    size: ref.size,
    name: ref.name ?? null,
    durationSec: ref.durationSec ?? null,
    url: ref.isPrivate ? null : mediaUrl(ref.key),
    thumbnailUrl: ref.isPrivate ? null : mediaUrl(ref.thumbKey ?? (ref.kind === 'image' ? `${ref.key}.thumb.webp` : null)),
  };
}

export async function serializeMediaRefSigned(ref: MediaRef) {
  const base = serializeMediaRef(ref);
  if (!ref.isPrivate) return base;
  return { ...base, url: await storage.signedUrl(ref.key, 3600) };
}

export async function serializeMediaAsync(media: IMedia) {
  return { ...(await serializeMediaRefSigned(toMediaRef(media))), status: media.status, purpose: media.purpose };
}

export async function getMediaForOwner(ownerId: string, mediaId: string) {
  const media = await Media.findOne({ _id: mediaId, ownerId }).lean();
  if (!media) throw ApiError.notFound('File not found');
  return serializeMediaAsync(media);
}

export async function deleteMedia(ownerId: string, mediaId: string) {
  const media = await Media.findOne({ _id: mediaId, ownerId });
  if (!media) throw ApiError.notFound('File not found');
  if (media.attachedTo?.id) throw ApiError.conflict('This file is attached and cannot be deleted', 'MEDIA_ATTACHED');
  await storage.remove(media.key).catch(() => undefined);
  if (media.thumbKey) await storage.remove(media.thumbKey).catch(() => undefined);
  await media.deleteOne();
}

registerJobHandler('thumbnail', async ({ mediaId }) => {
  const media = await Media.findById(mediaId);
  if (!media || media.kind !== 'image' || media.thumbKey) return;
  try {
    const input = await storage.getBuffer(media.key);
    const image = sharp(input, { failOn: 'none' }).rotate();
    const meta = await image.metadata();
    const thumb = await image.resize({ width: 640, withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
    const thumbKey = `${media.key}.thumb.webp`;
    await storage.putBuffer(thumbKey, thumb, 'image/webp');
    media.thumbKey = thumbKey;
    media.width = meta.width;
    media.height = meta.height;
    await media.save();
  } catch (err) {
    // HEIC and corrupt images can fail. The full image still works, only without a thumbnail.
    logger.warn({ err, mediaId }, 'Thumbnail generation failed');
  }
});
