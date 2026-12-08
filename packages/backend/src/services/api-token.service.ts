import crypto from "node:crypto";
import { getDb } from "../database/connection";

export const API_TOKEN_PREFIX = "inv_";

export interface ApiTokenSummary {
  id: string;
  name: string;
  token_prefix: string;
  last_used_at: string | null;
  created_at: string;
}

export interface ApiTokenOwner {
  token_id: string;
  user_id: string;
  username: string;
  is_admin: boolean;
}

// A 256-bit random token needs no slow KDF; SHA-256 makes the lookup indexable.
function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function isApiToken(token: string): boolean {
  return token.startsWith(API_TOKEN_PREFIX);
}

export function createApiToken(
  userId: string,
  name: string,
): { token: string; summary: ApiTokenSummary } {
  const token = `${API_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
  const prefix = token.slice(0, API_TOKEN_PREFIX.length + 6);
  const db = getDb();
  const row = db
    .query(
      `INSERT INTO api_tokens (user_id, name, token_hash, token_prefix)
       VALUES (?, ?, ?, ?)
       RETURNING id, name, token_prefix, last_used_at, created_at`,
    )
    .get(userId, name, hashToken(token), prefix) as ApiTokenSummary;
  return { token, summary: row };
}

export function listApiTokens(userId: string): ApiTokenSummary[] {
  return getDb()
    .query(
      `SELECT id, name, token_prefix, last_used_at, created_at FROM api_tokens
       WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`,
    )
    .all(userId) as ApiTokenSummary[];
}

export function revokeApiToken(userId: string, id: string): boolean {
  const result = getDb()
    .query(
      `UPDATE api_tokens SET revoked_at = datetime('now')
       WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    )
    .run(id, userId);
  return result.changes > 0;
}

export function resolveApiToken(token: string): ApiTokenOwner | null {
  const db = getDb();
  const row = db
    .query(
      `SELECT t.id AS token_id, u.id AS user_id, u.username, u.is_admin
       FROM api_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? AND t.revoked_at IS NULL AND u.is_active = 1`,
    )
    .get(hashToken(token)) as {
    token_id: string;
    user_id: string;
    username: string;
    is_admin: number;
  } | null;
  if (!row) return null;
  db.query(
    `UPDATE api_tokens SET last_used_at = datetime('now')
     WHERE id = ? AND (last_used_at IS NULL OR last_used_at < datetime('now', '-1 minute'))`,
  ).run(row.token_id);
  return { ...row, is_admin: row.is_admin === 1 };
}
