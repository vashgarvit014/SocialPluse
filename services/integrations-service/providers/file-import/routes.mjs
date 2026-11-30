import { createOAuthStateStore } from '../../packages/oauth-state/index.mjs';
import { parseCookies } from '../../packages/cookies/index.mjs';
import { startReturn, finishReturn, clearReturnCookie, RETURN_COOKIE } from '../../src/oauth-return.mjs';
import {
  buildAuthorizationUrl, exchangeCode, providerConfigMissing,
  refreshToken, tokenCredentials, tokenNeedsRefresh,
} from '../../packages/file-providers/index.mjs';
import { importProviderFile, providerFor } from '../../packages/drive-import/index.mjs';
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from '../../packages/media-validation/index.mjs';
import { createFileProviderVault } from './vault.mjs';

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
function redirect(res, location) { res.writeHead(302, { location }); res.end(); }
function requireActor(req) {
  const userId = req.headers['x-actor-user-id'];
  return typeof userId === 'string' && userId ? userId : null;
}
async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { return {}; }
}

// Identity lookup differs per provider; both return a stable account id.
async function fetchAccount(config, accessToken, fetchImpl) {
  if (config.provider === 'googledrive') {
    const res = await fetchImpl('https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink)', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw Object.assign(new Error('Could not read the Google account.'), { status: res.status });
    const data = await res.json().catch(() => ({}));
    const user = data.user || {};
    return { id: user.emailAddress || '', name: user.displayName || 'Google Drive', email: user.emailAddress || '', picture: user.photoLink || '' };
  }
  const res = await fetchImpl('https://graph.microsoft.com/v1.0/me', { headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw Object.assign(new Error('Could not read the Microsoft account.'), { status: res.status });
  const data = await res.json().catch(() => ({}));
  return {
    id: data.id || '', name: data.displayName || 'OneDrive',
    email: data.mail || data.userPrincipalName || '', picture: '',
  };
}

export function createFileImportRouter(pool, config, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const log = deps.log || null;
  const mediaBaseUrl = deps.mediaBaseUrl || process.env.MEDIA_SERVICE_URL || 'http://media-service:4004';
  const internalHeaders = deps.internalHeaders || {};
  const oauthState = createOAuthStateStore(pool);
  const vault = createFileProviderVault(pool, config.provider);
  const appOrigin = config.redirectUri ? new URL(config.redirectUri).origin : 'http://localhost:3000';
  const base = `/${config.provider}`;

  async function activeCredentials(userId, connection) {
    let credentials = connection.credentials || {};
    if (tokenNeedsRefresh(credentials)) {
      if (!credentials.refreshToken) return null;
      const refreshed = await refreshToken(config, credentials.refreshToken, fetchImpl);
      credentials = tokenCredentials(refreshed, credentials);
      await vault.updateCredentials(userId, credentials);
    }
    return credentials;
  }

  return async function handleFileImportRoute(pathname, req, res, { isHttps }) {
    const url = new URL(req.url, 'http://internal');
    const cookies = parseCookies(req.headers.cookie || '');

    if (pathname === '/auth' && req.method === 'GET') {
      const userId = requireActor(req);
      if (!userId) return json(res, 401, { code: 'UNAUTHORIZED', message: 'Sign in required.' });
      // Refusals redirect so the browser lands back in the app rather than on
      // a raw JSON document.
      const fail = (code) => {
        let returnState;
        try { returnState = JSON.parse(cookies[RETURN_COOKIE] || 'null')?.state; } catch { /* no return hint */ }
        const target = finishReturn(req.headers.cookie || '', returnState, new URL(`/dashboard?error=${encodeURIComponent(code)}`, appOrigin));
        clearReturnCookie(res, isHttps);
        return redirect(res, target.toString());
      };
      if (!config.enabled) return fail(`${config.provider}_disabled`);
      if (providerConfigMissing(config).length) return fail(`${config.provider}_not_configured`);
      const state = await oauthState.saveOAuthState(config.provider, userId);
      startReturn(cookies, res, state, isHttps);
      return redirect(res, buildAuthorizationUrl(config, state));
    }

    if (pathname === '/callback' && req.method === 'GET') {
      const requestState = url.searchParams.get('state');
      const fail = (code) => {
        const target = finishReturn(req.headers.cookie || '', requestState, new URL(`/dashboard?error=${encodeURIComponent(code)}`, appOrigin));
        clearReturnCookie(res, isHttps);
        return redirect(res, target.toString());
      };
      const state = await oauthState.consumeOAuthState(config.provider, requestState);
      if (!state) return fail('state_mismatch');
      if (url.searchParams.get('error')) return fail(url.searchParams.get('error'));
      const code = url.searchParams.get('code');
      if (!code) return fail('no_code');

      let stage = 'token_exchange';
      try {
        const previous = await vault.getConnection(state.userId);
        const token = await exchangeCode(config, code, fetchImpl);
        const credentials = tokenCredentials(token, previous?.credentials || {});
        stage = 'account_fetch';
        const account = await fetchAccount(config, credentials.accessToken, fetchImpl);
        if (!account.id) return fail(`${config.provider}_account_not_found`);
        stage = 'store';
        const stored = await vault.storeConnection(state.userId, account, credentials);
        if (!stored.ok) return fail(stored.reason === 'already_connected_elsewhere' ? 'account_already_connected' : `${config.provider}_store_failed`);
        const params = new URLSearchParams({ platform: config.provider, connected: 'true', name: account.name });
        const target = finishReturn(req.headers.cookie || '', requestState, new URL(`/dashboard?${params}`, appOrigin));
        clearReturnCookie(res, isHttps);
        return redirect(res, target.toString());
      } catch (error) {
        log?.error?.({
          event: `${config.provider}_callback_failed`, stage,
          status: error?.status ?? null, providerCode: error?.providerCode ?? null,
          message: error instanceof Error ? error.message : 'unknown',
        });
        return fail(`${config.provider}_callback_failed`);
      }
    }

    if (pathname === '/status' && req.method === 'GET') {
      const userId = requireActor(req);
      if (!userId) return json(res, 401, { code: 'UNAUTHORIZED', message: 'Sign in required.' });
      const missing = providerConfigMissing(config);
      if (!config.enabled || missing.length) {
        return json(res, 200, { available: false, connected: false, reason: !config.enabled ? 'feature_disabled' : 'not_configured' });
      }
      const connection = await vault.getConnection(userId);
      if (!connection) return json(res, 200, { available: true, connected: false });
      try {
        const credentials = await activeCredentials(userId, connection);
        if (!credentials) return json(res, 200, { available: true, connected: false, reconnectRequired: true });
        return json(res, 200, {
          available: true, connected: true,
          name: connection.display_name, email: connection.email || null,
          // Google Picker runs in the browser and needs both of these; the
          // client secret never leaves the server.
          ...(config.provider === 'googledrive' ? { apiKey: config.apiKey, clientId: config.clientId, accessToken: credentials.accessToken } : {}),
        });
      } catch (error) {
        return json(res, 200, { available: true, connected: false, reconnectRequired: error?.status === 400 || error?.status === 401 });
      }
    }

    // OneDrive has no hosted picker in this phase: the browser asks the server
    // to list a folder, so no Graph token is ever exposed to the client.
    if (pathname === '/files' && req.method === 'GET' && config.provider === 'onedrive') {
      const userId = requireActor(req);
      if (!userId) return json(res, 401, { code: 'UNAUTHORIZED', message: 'Sign in required.' });
      const connection = await vault.getConnection(userId);
      if (!connection) return json(res, 200, { connected: false, items: [] });
      try {
        const credentials = await activeCredentials(userId, connection);
        if (!credentials) return json(res, 200, { connected: false, items: [], reconnectRequired: true });
        const folderId = url.searchParams.get('folderId') || '';
        // Folder ids come from Graph's own responses; anything else is refused
        // before it can shape a URL.
        if (folderId && !providerFor('onedrive').idPattern.test(folderId)) {
          return json(res, 400, { code: 'INVALID_FOLDER', message: 'That folder identifier is not valid.' });
        }
        const path = folderId
          ? `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}/children`
          : 'https://graph.microsoft.com/v1.0/me/drive/root/children';
        const listed = await fetchImpl(`${path}?$top=100&$select=id,name,size,file,folder`, {
          headers: { authorization: `Bearer ${credentials.accessToken}` },
        });
        if (!listed.ok) return json(res, 502, { code: 'ONEDRIVE_LIST_FAILED', message: 'Could not list your OneDrive files.' });
        const data = await listed.json().catch(() => ({}));
        const items = (Array.isArray(data.value) ? data.value : []).map((item) => ({
          id: item.id, name: item.name, size: item.size || 0,
          isFolder: !!item.folder, mime: item.file?.mimeType || null,
        }));
        return json(res, 200, { connected: true, items });
      } catch {
        return json(res, 502, { code: 'ONEDRIVE_LIST_FAILED', message: 'Could not list your OneDrive files.' });
      }
    }

    if (pathname === '/import' && req.method === 'POST') {
      const userId = requireActor(req);
      if (!userId) return json(res, 401, { code: 'UNAUTHORIZED', message: 'Sign in required.' });
      if (!config.enabled) return json(res, 503, { code: 'PROVIDER_DISABLED', message: 'This import source is turned off.' });
      const connection = await vault.getConnection(userId);
      if (!connection) return json(res, 401, { code: 'NOT_CONNECTED', message: 'Reconnect this import source.' });
      const body = await readJson(req);
      const filename = String(body.filename || '').slice(0, 180);
      const mime = String(body.mime || '').toLowerCase();
      const maxBytes = mime.startsWith('video/') ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
      try {
        const credentials = await activeCredentials(userId, connection);
        if (!credentials) return json(res, 401, { code: 'NOT_CONNECTED', message: 'Reconnect this import source.' });
        const result = await importProviderFile({
          provider: config.provider, fileId: body.fileId, filename, mime,
          accessToken: credentials.accessToken, userId, mediaBaseUrl, internalHeaders,
          maxBytes, exportMimeType: body.exportMimeType,
        }, fetchImpl);
        return json(res, 200, { success: true, asset: result.asset, type: result.type });
      } catch (error) {
        const code = error?.code || 'IMPORT_FAILED';
        log?.error?.({
          event: `${config.provider}_import_failed`, code,
          status: error?.status ?? null,
          message: error instanceof Error ? error.message : 'unknown',
        });
        return json(res, code === 'UNSUPPORTED_FILE' || code === 'FILE_TOO_LARGE' ? 400 : 502, {
          success: false, code, message: error instanceof Error ? error.message : 'Could not import that file.',
        });
      }
    }

    if (pathname === '/disconnect' && req.method === 'POST') {
      const userId = requireActor(req);
      if (!userId) return json(res, 401, { code: 'UNAUTHORIZED', message: 'Sign in required.' });
      const disconnected = await vault.disconnect(userId);
      return json(res, 200, { success: true, disconnected });
    }

    return null;
  };
}
