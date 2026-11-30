// OAuth config and token handling for the file-import providers (Google Drive,
// OneDrive). Deliberately separate from the YouTube client: YouTube has its own
// credentials and scopes, and widening those would force every connected
// YouTube user through consent again.

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const MS_AUTH = (tenant) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`;
const MS_TOKEN = (tenant) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;

// drive.file is the least-privilege scope that still permits import: it grants
// access only to files the user picks, never the whole Drive.
export const GOOGLEDRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.file'];
// offline_access is required or Microsoft returns no refresh token and the
// connection dies after roughly an hour.
export const ONEDRIVE_SCOPES = ['Files.Read', 'User.Read', 'offline_access'];

export function googleDriveConfig(env = process.env) {
  return {
    provider: 'googledrive',
    clientId: env.GOOGLEDRIVE_CLIENT_ID || '',
    clientSecret: env.GOOGLEDRIVE_CLIENT_SECRET || '',
    redirectUri: env.GOOGLEDRIVE_REDIRECT_URI || '',
    apiKey: env.GOOGLEDRIVE_API_KEY || '',
    enabled: String(env.GOOGLEDRIVE_ENABLED || '').toLowerCase() === 'true',
    scopes: GOOGLEDRIVE_SCOPES,
  };
}

export function oneDriveConfig(env = process.env) {
  return {
    provider: 'onedrive',
    clientId: env.ONEDRIVE_CLIENT_ID || '',
    clientSecret: env.ONEDRIVE_CLIENT_SECRET || '',
    redirectUri: env.ONEDRIVE_REDIRECT_URI || '',
    tenant: env.ONEDRIVE_TENANT?.trim() || 'common',
    enabled: String(env.ONEDRIVE_ENABLED || '').toLowerCase() === 'true',
    scopes: ONEDRIVE_SCOPES,
  };
}

export function providerConfigMissing(config) {
  return [
    !config.clientId && `${config.provider.toUpperCase()}_CLIENT_ID`,
    !config.clientSecret && `${config.provider.toUpperCase()}_CLIENT_SECRET`,
    !config.redirectUri && `${config.provider.toUpperCase()}_REDIRECT_URI`,
  ].filter(Boolean);
}

export function buildAuthorizationUrl(config, state) {
  if (config.provider === 'googledrive') {
    const url = new URL(GOOGLE_AUTH);
    url.search = new URLSearchParams({
      client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
      scope: config.scopes.join(' '), state,
      access_type: 'offline', include_granted_scopes: 'true', prompt: 'consent select_account',
    }).toString();
    return url.toString();
  }
  const url = new URL(MS_AUTH(config.tenant));
  url.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri, response_type: 'code',
    scope: config.scopes.join(' '), state, response_mode: 'query', prompt: 'select_account',
  }).toString();
  return url.toString();
}

async function tokenRequest(url, body, fetchImpl) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error_description || data.error || `Token request failed (${response.status}).`);
    error.status = response.status;
    error.providerCode = data.error || 'TOKEN_REQUEST_FAILED';
    throw error;
  }
  return data;
}

export function exchangeCode(config, code, fetchImpl = fetch) {
  const url = config.provider === 'googledrive' ? GOOGLE_TOKEN : MS_TOKEN(config.tenant);
  return tokenRequest(url, {
    client_id: config.clientId, client_secret: config.clientSecret, code,
    grant_type: 'authorization_code', redirect_uri: config.redirectUri,
    ...(config.provider === 'onedrive' ? { scope: config.scopes.join(' ') } : {}),
  }, fetchImpl);
}

export function refreshToken(config, token, fetchImpl = fetch) {
  const url = config.provider === 'googledrive' ? GOOGLE_TOKEN : MS_TOKEN(config.tenant);
  return tokenRequest(url, {
    client_id: config.clientId, client_secret: config.clientSecret,
    refresh_token: token, grant_type: 'refresh_token',
    ...(config.provider === 'onedrive' ? { scope: config.scopes.join(' ') } : {}),
  }, fetchImpl);
}

// Keeps the stored refresh token when the provider omits a replacement, which
// both Google and Microsoft do on most refreshes.
export function tokenCredentials(token, previous = {}) {
  const now = Date.now();
  return {
    accessToken: token.access_token || previous.accessToken || '',
    refreshToken: token.refresh_token || previous.refreshToken || '',
    expiresAt: token.expires_in ? new Date(now + Number(token.expires_in) * 1000).toISOString() : previous.expiresAt || null,
    scope: token.scope || previous.scope || '',
  };
}

export function tokenNeedsRefresh(credentials, now = Date.now()) {
  const expiry = Date.parse(credentials?.expiresAt || '');
  return !credentials?.accessToken || (Number.isFinite(expiry) && expiry <= now + 60_000);
}
