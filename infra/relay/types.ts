import type { D1Database } from "@cloudflare/workers-types";

export type { D1Database } from "@cloudflare/workers-types";

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  readonly DB: D1Database;
  readonly RELAY_URL: string;
  readonly RELAY_MASTER_KEY: string;
  readonly RELAY_PRIVATE_KEY: string;
  readonly CF_API_TOKEN: string;
  readonly CF_ACCOUNT_ID: string;
  readonly CF_ZONE_ID: string;
  readonly TUNNEL_DOMAIN: string;
  readonly FCM_SERVICE_ACCOUNT?: string;
  readonly ALLOWED_ORIGINS?: string;
}
