// Shared media rules. Extracted from media-service/src/media-assets.mjs so
// remote importers (Google Drive, OneDrive) enforce exactly the same limits as
// a browser upload instead of re-stating them and drifting.

export const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp'];
export const VIDEO_MIMES = ['video/mp4', 'video/quicktime'];
export const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp'];
export const VIDEO_EXTS = ['mp4', 'mov'];
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

// Magic-byte sniffing: the declared mime is a claim, the leading bytes are
// evidence. A provider can report image/png for anything.
export function sniffKind(buf, mime) {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image';
  if (buf.toString('ascii', 4, 8) === 'ftyp') return mime === 'video/quicktime' || mime === 'video/mp4' ? 'video' : null;
  return null;
}

export function validateUpload(filename, mime, size, bytes) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  const isImage = IMAGE_MIMES.includes(mime) && IMAGE_EXTS.includes(ext);
  const isVideo = VIDEO_MIMES.includes(mime) && VIDEO_EXTS.includes(ext);
  if (!isImage && !isVideo) return { error: `Unsupported file type (${ext || 'unknown'}). Images: JPG, JPEG, PNG, WEBP. Videos: MP4, MOV.` };
  const type = isVideo ? 'video' : 'image';
  const cap = type === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (size > cap || bytes.length > cap) return { error: `${filename}: ${type} too large. Max ${type === 'video' ? '50MB' : '10MB'}.` };
  const sniffed = sniffKind(bytes, mime);
  if (sniffed !== type) return { error: `${filename}: file content does not match its type. Please re-export and try again.` };
  return { type };
}

export function sanitizeFilename(raw) {
  const base = String(raw || 'unnamed').split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
  return base || 'unnamed';
}
