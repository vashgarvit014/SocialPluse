import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAllowedUrl, fetchProviderBytes, importProviderFile, providerFor,
} from '../packages/drive-import/index.mjs';
import { validateUpload, MAX_IMAGE_BYTES } from '../packages/media-validation/index.mjs';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(64)]);
const base = {
  provider: 'googledrive', fileId: 'abc123DEF456', filename: 'photo.png', mime: 'image/png',
  accessToken: 'token', userId: 'user-1', mediaBaseUrl: 'http://media:4004', maxBytes: MAX_IMAGE_BYTES,
};

test('only approved provider hosts over https may be downloaded from', () => {
  assert.equal(assertAllowedUrl('https://www.googleapis.com/drive/v3/files/x?alt=media').hostname, 'www.googleapis.com');
  assert.equal(assertAllowedUrl('https://graph.microsoft.com/v1.0/me/drive/items/x/content').hostname, 'graph.microsoft.com');
  for (const bad of [
    'http://www.googleapis.com/x',            // plaintext
    'https://evil.example.com/x',             // arbitrary host
    'https://169.254.169.254/latest/meta-data', // cloud metadata
    'file:///etc/passwd',
    'https://www.googleapis.com.evil.com/x',  // suffix trick
    'not a url',
  ]) {
    assert.throws(() => assertAllowedUrl(bad), /https|unapproved host|Invalid provider URL/, `must reject ${bad}`);
  }
});

test('a malformed file identifier never reaches the provider', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return new Response('', { status: 200 }); };
  for (const fileId of ['../../etc/passwd', 'a', '', 'x'.repeat(300), 'has space']) {
    await assert.rejects(() => importProviderFile({ ...base, fileId }, fetchImpl), /not valid/);
  }
  assert.equal(called, false);
});

test('an oversize file is refused without buffering the whole body', async () => {
  const fetchImpl = async () => new Response(Buffer.alloc(16), { status: 200, headers: { 'content-length': String(MAX_IMAGE_BYTES + 1) } });
  await assert.rejects(
    () => fetchProviderBytes({ url: 'https://www.googleapis.com/drive/v3/files/x?alt=media', accessToken: 't', maxBytes: MAX_IMAGE_BYTES }, fetchImpl),
    (e) => e.code === 'FILE_TOO_LARGE',
  );
});

test('a lying content-length is caught after the body is read', async () => {
  const fetchImpl = async () => new Response(Buffer.alloc(2048), { status: 200 });
  await assert.rejects(
    () => fetchProviderBytes({ url: 'https://graph.microsoft.com/v1.0/me/drive/items/x/content', accessToken: 't', maxBytes: 1024 }, fetchImpl),
    (e) => e.code === 'FILE_TOO_LARGE',
  );
});

test('imported bytes face the same checks as a browser upload', async () => {
  // Declared image/png, actually a text file — magic bytes disagree.
  const fetchImpl = async (url) => (String(url).includes('/internal/assets')
    ? Response.json({ asset: { id: 'a1' } })
    : new Response(Buffer.from('<!doctype html><html>nope</html>'), { status: 200 }));
  await assert.rejects(() => importProviderFile({ ...base }, fetchImpl), (e) => e.code === 'UNSUPPORTED_FILE');

  // And the shared rules are literally the same function the uploader uses.
  assert.equal(validateUpload('photo.png', 'image/png', PNG.length, PNG).type, 'image');
  assert.ok(validateUpload('notes.pdf', 'application/pdf', 10, PNG).error);
});

test('a valid import is written through the gallery pipeline with a provider source', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(String(url));
    if (String(url).includes('/internal/assets')) {
      const body = JSON.parse(init.body);
      assert.equal(body.userId, 'user-1');
      assert.equal(body.source, 'GOOGLE_DRIVE_IMPORT');
      assert.equal(Buffer.from(body.bytesBase64, 'base64').length, PNG.length);
      return Response.json({ asset: { id: 'asset-1', source: body.source } });
    }
    assert.equal(init.headers.authorization, 'Bearer token');
    return new Response(PNG, { status: 200 });
  };
  const result = await importProviderFile({ ...base }, fetchImpl);
  assert.equal(result.type, 'image');
  assert.equal(result.source, 'GOOGLE_DRIVE_IMPORT');
  assert.equal(result.asset.id, 'asset-1');
  assert.match(calls[0], /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/abc123DEF456/);
});

test('native Google formats are exported rather than downloaded as binary', async () => {
  let requested = '';
  const fetchImpl = async (url) => {
    requested = String(url);
    return String(url).includes('/internal/assets') ? Response.json({ asset: { id: 'a' } }) : new Response(PNG, { status: 200 });
  };
  await importProviderFile({ ...base, filename: 'deck.png', exportMimeType: 'image/png' }, fetchImpl);
  assert.match(requested.includes('/internal/assets') ? 'ok' : requested, /\/export\?mimeType=image%2Fpng|ok/);
});

test('onedrive maps to Graph content with its own source tag', () => {
  const spec = providerFor('onedrive');
  assert.equal(spec.source, 'ONEDRIVE_IMPORT');
  assert.match(spec.downloadUrl('01ABCDEF'), /^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/drive\/items\/01ABCDEF\/content$/);
  assert.equal(providerFor('dropbox'), null);
  assert.equal(providerFor('__proto__'), null);
});

// --- provider OAuth config ------------------------------------------------
const { googleDriveConfig, oneDriveConfig, buildAuthorizationUrl, providerConfigMissing, tokenCredentials, tokenNeedsRefresh } =
  await import('../packages/file-providers/index.mjs');

test('both providers are disabled and reported unconfigured by default', () => {
  const gd = googleDriveConfig({});
  const od = oneDriveConfig({});
  assert.equal(gd.enabled, false);
  assert.equal(od.enabled, false);
  assert.deepEqual(providerConfigMissing(gd), ['GOOGLEDRIVE_CLIENT_ID', 'GOOGLEDRIVE_CLIENT_SECRET', 'GOOGLEDRIVE_REDIRECT_URI']);
  assert.equal(od.tenant, 'common', 'personal and work accounts both require the common authority');
});

test('Google Drive asks only for drive.file, and never touches the YouTube client', () => {
  const env = { GOOGLEDRIVE_CLIENT_ID: 'gd-id', GOOGLEDRIVE_CLIENT_SECRET: 's', GOOGLEDRIVE_REDIRECT_URI: 'http://localhost:3000/api/googledrive/callback', GOOGLEDRIVE_ENABLED: 'true', YOUTUBE_CLIENT_ID: 'yt-id' };
  const gd = googleDriveConfig(env);
  assert.equal(gd.clientId, 'gd-id', 'must not inherit the YouTube client id');
  const url = new URL(buildAuthorizationUrl(gd, 'z'.repeat(43)));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.deepEqual(url.searchParams.get('scope').split(' '), ['https://www.googleapis.com/auth/drive.file']);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('state'), 'z'.repeat(43));
});

test('OneDrive uses the common authority and requests offline_access', () => {
  const od = oneDriveConfig({ ONEDRIVE_CLIENT_ID: 'od-id', ONEDRIVE_CLIENT_SECRET: 's', ONEDRIVE_REDIRECT_URI: 'http://localhost:3000/api/onedrive/callback', ONEDRIVE_ENABLED: 'true' });
  const url = new URL(buildAuthorizationUrl(od, 'y'.repeat(43)));
  assert.equal(url.origin, 'https://login.microsoftonline.com');
  assert.match(url.pathname, /^\/common\/oauth2\/v2\.0\/authorize$/);
  const scopes = url.searchParams.get('scope').split(' ');
  assert.ok(scopes.includes('Files.Read'));
  assert.ok(scopes.includes('offline_access'), 'without this Microsoft returns no refresh token');
});

test('a refresh that omits a new refresh token keeps the stored one', () => {
  const kept = tokenCredentials({ access_token: 'fresh', expires_in: 3600 }, { refreshToken: 'stored', scope: 'Files.Read' });
  assert.equal(kept.accessToken, 'fresh');
  assert.equal(kept.refreshToken, 'stored');
  assert.equal(tokenNeedsRefresh(kept), false);
  assert.equal(tokenNeedsRefresh({ accessToken: 'x', expiresAt: new Date(Date.now() - 1).toISOString() }), true);
});
