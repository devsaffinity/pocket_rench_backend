import express from 'express';
import { z } from 'zod';
import { createRouter } from '../../core/router';
import { localStorageDriver } from '../../services/storage';
import { ApiError } from '../../utils/errors';
import { idParams } from '../../utils/validation';
import { MEDIA_PURPOSES } from './media.model';
import { completeUpload, createUpload, deleteMedia, getMediaForOwner } from './media.service';

const r = createRouter('/media', 'Media');

r.post('/upload-url', {
  summary: 'Step 1 of an upload: get a URL to PUT the file bytes to',
  description:
    'PUT the raw file to `uploadUrl` with the returned headers, then call POST /media/{id}/complete. ' +
    'Use the returned mediaId when creating requests, sending chat messages, uploading documents, etc.',
  auth: true,
  status: 201,
  body: z.object({
    purpose: z.enum(MEDIA_PURPOSES),
    mimeType: z.string().min(3).max(120),
    size: z.number().int().positive(),
    fileName: z.string().max(200).optional(),
    durationSec: z.number().min(0).max(3600).optional().describe('Voice notes / videos'),
  }),
  handler: ({ user, body }) => createUpload(user.id, body),
});

r.post('/:id/complete', {
  summary: 'Step 2 of an upload: confirm the file was uploaded',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => completeUpload(user.id, params.id),
});

r.get('/:id', {
  summary: 'Get one of my files (private files return a short-lived signed URL)',
  auth: true,
  params: idParams,
  handler: ({ user, params }) => getMediaForOwner(user.id, params.id),
});

r.delete('/:id', {
  summary: 'Delete an uploaded file that is not attached to anything yet',
  auth: true,
  params: idParams,
  handler: async ({ user, params }) => {
    await deleteMedia(user.id, params.id);
    return { deleted: true };
  },
});

if (localStorageDriver) {
  const driver = localStorageDriver;
  r.put('/local-upload/:token', {
    summary: '[dev only] Upload target used when STORAGE_DRIVER=local',
    middlewares: [express.raw({ type: () => true, limit: '200mb' })],
    params: z.object({ token: z.string() }),
    handler: async ({ params, req }) => {
      const claims = driver.verifyUploadToken(params.token);
      if (!claims) throw ApiError.unauthorized('Upload link is invalid or expired');
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) throw ApiError.badRequest('Empty upload');
      if (body.length > claims.size) throw ApiError.unprocessable('File is larger than declared', 'FILE_TOO_LARGE');
      await driver.putBuffer(claims.key, body, claims.contentType);
      return { uploaded: true };
    },
  });
}

export default r;
