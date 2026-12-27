import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { Pool } from "pg";
import type { Request } from "express";
import { AUTH_STORE, QUERY_CONFIG } from "./tokens";
import type { QueryConfig } from "./config";

export interface TenantAuthContext {
  tenantId: string;
  keyPrefix: string;
}

export interface AuthenticatedRequest extends Request {
  auth?: TenantAuthContext;
}

export interface ApiKeyStore {
  resolveTenant(apiKey: string): Promise<TenantAuthContext | null>;
}

interface CacheEntry {
  value: TenantAuthContext | null;
  expiresAt: number;
}

@Injectable()
export class PgCachedApiKeyStore implements ApiKeyStore {
  private readonly pool: Pool;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly databaseUrl: string,
    private readonly ttlMs: number,
  ) {
    this.pool = new Pool({ connectionString: this.databaseUrl, max: 5 });
  }

  async resolveTenant(apiKey: string): Promise<TenantAuthContext | null> {
    const keyHash = createHash("sha256").update(apiKey).digest("hex");
    const now = Date.now();
    const cached = this.cache.get(keyHash);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const res = await this.pool.query<{ tenant_id: string; key_prefix: string }>(
      `SELECT tenant_id, key_prefix
         FROM api_keys
        WHERE key_hash = $1
          AND revoked_at IS NULL
        LIMIT 1`,
      [keyHash],
    );

    const row = res.rows[0];
    const value = row ? { tenantId: row.tenant_id, keyPrefix: row.key_prefix } : null;
    if (this.ttlMs > 0) {
      this.cache.set(keyHash, { value, expiresAt: now + this.ttlMs });
    }
    return value;
  }
}

@Injectable()
export class TenantAuthGuard implements CanActivate {
  constructor(
    @Inject(AUTH_STORE) private readonly authStore: ApiKeyStore,
    @Inject(QUERY_CONFIG) private readonly _config: QueryConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = req.header("authorization");
    const rawKey =
      authHeader && authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : req.header("x-api-key")?.trim();

    if (!rawKey) {
      throw new UnauthorizedException("Missing API key");
    }

    const tenant = await this.authStore.resolveTenant(rawKey);
    if (!tenant) {
      throw new UnauthorizedException("Invalid or revoked API key");
    }

    req.auth = tenant;
    return true;
  }
}
