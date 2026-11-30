import { randomUUID } from 'node:crypto';

// Per-user credential storage for Google Drive / OneDrive, using the same
// platform_connections table and ownership rules as the other providers.
export function createFileProviderVault(pool, platform) {
  return {
    async getConnection(userId) {
      const { rows } = await pool.query(
        `SELECT id, user_id, provider_user_id, display_name, credentials, meta
           FROM platform_connections
          WHERE user_id = $1 AND platform = $2 AND disconnected_at IS NULL
          ORDER BY updated_at DESC LIMIT 1`,
        [userId, platform],
      );
      return rows[0] || null;
    },

    async storeConnection(userId, account, credentials) {
      if (!userId || !account?.id || !credentials?.accessToken) return { ok: false, reason: 'missing' };
      const now = new Date().toISOString();
      // The partial unique index refuses a second live row for the same
      // provider account, and the WHERE clause stops one user taking over
      // another user's connection.
      const { rows } = await pool.query(
        `INSERT INTO platform_connections
           (id, user_id, platform, provider_user_id, display_name, email, credentials, meta, created_at, updated_at, disconnected_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, NULL)
         ON CONFLICT (platform, provider_user_id) WHERE disconnected_at IS NULL
           DO UPDATE SET user_id = EXCLUDED.user_id, display_name = EXCLUDED.display_name,
                         email = EXCLUDED.email, credentials = EXCLUDED.credentials,
                         meta = EXCLUDED.meta, updated_at = EXCLUDED.updated_at, disconnected_at = NULL
           WHERE platform_connections.user_id = EXCLUDED.user_id
         RETURNING id`,
        [randomUUID(), userId, platform, account.id, account.name || platform, account.email || null,
         JSON.stringify(credentials), JSON.stringify({ picture: account.picture || '' }), now],
      );
      return rows.length ? { ok: true, id: rows[0].id } : { ok: false, reason: 'already_connected_elsewhere' };
    },

    async updateCredentials(userId, credentials) {
      const { rows } = await pool.query(
        `UPDATE platform_connections SET credentials = $3, updated_at = $4
          WHERE user_id = $1 AND platform = $2 AND disconnected_at IS NULL RETURNING id`,
        [userId, platform, JSON.stringify(credentials), new Date().toISOString()],
      );
      return rows.length > 0;
    },

    async disconnect(userId) {
      const { rows } = await pool.query(
        `UPDATE platform_connections SET disconnected_at = $3, updated_at = $3, credentials = '{}'::jsonb
          WHERE user_id = $1 AND platform = $2 AND disconnected_at IS NULL RETURNING id`,
        [userId, platform, new Date().toISOString()],
      );
      return rows.length > 0;
    },
  };
}
