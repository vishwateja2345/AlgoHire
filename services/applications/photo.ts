export interface DetectedImage {
  ext: 'png' | 'jpg';
  contentType: 'image/png' | 'image/jpeg';
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The type of an uploaded photo is decided by its leading bytes, never by the client-supplied Content-Type or file name.
 * (Only the signature is checked, as specified: photos are not decoded here, so a consumer must tolerate an undecodable image.)
 */
export function detectImage(bytes: Buffer): DetectedImage | null {
  if (bytes.length >= PNG_MAGIC.length && bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return { ext: 'png', contentType: 'image/png' };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: 'jpg', contentType: 'image/jpeg' };
  return null;
}

export const MAX_PHOTO_BYTES = 1_048_576;

/** Object key inside the `photos` bucket. Versioned: a version is written once and never overwritten after it is referenced. */
export const photoKey = (examId: string, candidateId: string, version: number, ext: string): string => `${examId}/${encodeURIComponent(candidateId)}/v${version}.${ext}`;

export const PHOTO_BUCKET = 'photos';
