import type { MediaKind, MediaPurpose } from './media.model';

const MB = 1024 * 1024;

export const MIME_KINDS: Record<string, MediaKind> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'image/heic': 'image',
  'image/heif': 'image',
  'video/mp4': 'video',
  'video/quicktime': 'video',
  'video/webm': 'video',
  'audio/mpeg': 'audio',
  'audio/mp4': 'audio',
  'audio/m4a': 'audio',
  'audio/x-m4a': 'audio',
  'audio/aac': 'audio',
  'audio/wav': 'audio',
  'audio/webm': 'audio',
  'audio/ogg': 'audio',
  'application/pdf': 'document',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
};

export const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/webm': 'weba',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};

interface PurposeRule {
  /** Max bytes per kind; a kind missing here is not allowed for the purpose. */
  maxSize: Partial<Record<MediaKind, number>>;
  /** Restrict to specific mime types (otherwise any mime of an allowed kind). */
  mimeTypes?: string[];
  isPrivate: boolean;
}

export const PURPOSE_RULES: Record<MediaPurpose, PurposeRule> = {
  // Screen: "Supported formats: PNG, JPG · Maximum size: 2 MB"
  avatar: { maxSize: { image: 2 * MB }, mimeTypes: ['image/jpeg', 'image/png', 'image/webp'], isPrivate: false },
  request_attachment: {
    maxSize: { image: 15 * MB, video: 100 * MB, document: 20 * MB },
    isPrivate: false,
  },
  chat: {
    maxSize: { image: 15 * MB, video: 100 * MB, audio: 15 * MB, document: 20 * MB },
    isPrivate: false,
  },
  // Screen: "Supported formats: PDF, DOCX · Maximum size: 10 MB" (photos of licences also accepted)
  verification_document: { maxSize: { document: 10 * MB, image: 10 * MB }, isPrivate: true },
  // Screen: "PDF, JPG, or PNG up to 10 MB"
  certification: { maxSize: { document: 10 * MB, image: 10 * MB }, isPrivate: true },
  refund_evidence: { maxSize: { image: 15 * MB, video: 100 * MB, document: 20 * MB }, isPrivate: true },
  feedback: { maxSize: { image: 10 * MB }, isPrivate: true },
};
