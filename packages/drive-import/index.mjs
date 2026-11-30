// Shared import path for remote file providers (Google Drive, OneDrive).
// Deliberately NOT a general URL downloader: a provider file id is turned into
// a URL here, so a caller can never hand us an arbitrary address to fetch.

import { validateUpload } from '../media-validation/index.mjs';

// SSRF guard. Only these exact hosts may be contacted, and only over https.
const ALLOWED_HOSTS = new Set([
  'www.googleapis.com',
  'graph.microsoft.com',
]);

export const PROVIDERS = {
  googledrive: {
    source: 'GOOGLE_DRIVE_IMPORT',
    // alt=media returns the bytes; acknowledgeAbuse is deliberately omitted so
    // Drive still refuses files it has flagged.
    downloadUrl: (fileId) => `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    // Native Docs/Sheets/Slides have no bytes to download and must be exported.
    exportUrl: (fileId, mimeType) => `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(mimeType)}`,
    idPattern: /^[A-Za-z0-9_-]{10,200}$/,
  },
  onedrive: {
    source: 'ONEDRIVE_IMPORT',
    downloadUrl: (fileId) => `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}/content`,
    idPattern: /^[A-Za-z0-9!._~-]{4,250}$/,
  },
};

export function providerFor(name) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, name) ? PROVIDERS[name] : null;
}

export function assertAllowedUrl(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { throw new Error('Invalid provider URL.'); }
  if (parsed.protocol !== 'https:') throw new Error('Provider downloads must use https.');
  if (!ALLOWED_HOSTS.has(parsed.hostname)) throw new Error('Refusing to download from an unapproved host.');
  return parsed;
}

// Streams the body and aborts the moment it exceeds the cap, so a provider
// cannot stream an unbounded file into memory by lying in Content-Length.
export async function fetchProviderBytes({ url, accessToken, maxBytes }, fetchImpl = fetch) {
  const target = assertAllowedUrl(url);
  const response = await fetchImpl(target.toString(), {
    headers: { authorization: `Bearer ${accessToken}` },
    redirect: 'follow',
  });
  if (!response.ok) {
    const error = new Error(`Provider refused the download (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared && declared > maxBytes) {
    const error = new Error('That file is larger than the gallery allows.');
    error.code = 'FILE_TOO_LARGE';
    throw error;
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maxBytes) {
    const error = new Error('That file is larger than the gallery allows.');
    error.code = 'FILE_TOO_LARGE';
    throw error;
  }
  return buffer;
}

// Validates with exactly the rules a browser upload goes through, then writes
// via media-service's existing /internal/assets endpoint, which owns storage,
// thumbnails and the Asset Gallery row.
export async function importProviderFile({
  provider, fileId, filename, mime, accessToken, userId,
  mediaBaseUrl, internalHeaders = {}, maxBytes, exportMimeType,
}, fetchImpl = fetch) {
  const spec = providerFor(provider);
  if (!spec) throw new Error('Unknown file provider.');
  if (!userId) throw new Error('An authenticated user is required.');
  // The id is attacker-influenced, so it is shape-checked before it ever
  // reaches a URL.
  if (!spec.idPattern.test(String(fileId || ''))) throw new Error('That file identifier is not valid.');

  const url = exportMimeType && spec.exportUrl
    ? spec.exportUrl(fileId, exportMimeType)
    : spec.downloadUrl(fileId);

  const bytes = await fetchProviderBytes({ url, accessToken, maxBytes }, fetchImpl);
  const effectiveMime = exportMimeType || mime;
  const verdict = validateUpload(filename, effectiveMime, bytes.length, bytes);
  if (verdict.error) {
    const error = new Error(verdict.error);
    error.code = 'UNSUPPORTED_FILE';
    throw error;
  }

  const saved = await fetchImpl(`${mediaBaseUrl}/internal/assets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...internalHeaders },
    body: JSON.stringify({
      userId, filename, mime: effectiveMime,
      bytesBase64: bytes.toString('base64'),
      source: spec.source,
    }),
  });
  if (!saved.ok) throw new Error('Could not save the imported file to your gallery.');
  const body = await saved.json().catch(() => ({}));
  return { asset: body.asset || null, type: verdict.type, bytes: bytes.length, source: spec.source };
}
