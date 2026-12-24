/// <reference path="../worker-configuration.d.ts" />
import type {
  AiProvider,
  AuthUser as SharedAuthUser,
  Company,
  CompanyFinancing,
  CompanyKind,
  UserRole,
} from "../../../src/lib/types";

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: {
    changes?: number;
    last_row_id?: number;
    duration?: number;
    rows_read?: number;
    rows_written?: number;
  };
}

export interface D1ExecResult {
  count: number;
  duration: number;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec?(query: string): Promise<D1ExecResult>;
}

export interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export type GeneratedCloudflareEnv = Omit<Cloudflare.Env, "DB" | "ASSETS" | "DATA_BACKEND">;

export interface Env extends GeneratedCloudflareEnv {
  DB: D1Database;
  ASSETS: Fetcher;
  DATA_BACKEND?: Cloudflare.Env["DATA_BACKEND"] | (string & {});
  HEXA_MASTER_ENCRYPTION_KEY?: string;
  OPENAI_OAUTH_ENCRYPTION_KEY?: string;
  STRIPE_ENCRYPTION_KEY?: string;
  MASTER_ENCRYPTION_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  OPENAI_VISION_MODEL?: string;
  OPENAI_OAUTH_CLIENT_ID?: string;
  OPENAI_OAUTH_CLIENT_SECRET?: string;
  OPENAI_OAUTH_PUBLIC_ENABLED?: string;
  GOOGLE_DRIVE_CLIENT_ID?: string;
  GOOGLE_DRIVE_CLIENT_SECRET?: string;
  GOOGLE_DRIVE_REDIRECT_URI?: string;
  GOWA_BASE_URL?: string;
  GOWA_USERNAME?: string;
  GOWA_PASSWORD?: string;
  GOWA_DEVICE_ID?: string;
  GOWA_WEBHOOK_SECRET?: string;
  HEXA_PUBLIC_APP_URL?: string;
  HEXA_TRANSCRIPTION_URL?: string;
  HEXA_TRANSCRIPTION_MODEL?: string;
  HEXA_TRANSCRIPTION_API_KEY?: string;
  ALLOW_DEMO_RESET?: string;
}

export type UserRow = {
  id: number;
  username: string;
  display_name: string;
  role: UserRole;
  pin_hash?: string;
  active: number;
  must_change_password: number;
  temp_password_issued_at: string | null;
  phone?: string;
  avatar_data_url?: string;
  is_master?: number;
  created_at: string;
};

export type SessionUserRow = UserRow & {
  active_company_id: number | null;
};

export type AuthUser = SharedAuthUser & {
  company_ids?: number[];
};

export type AuthenticatedSession = {
  user: AuthUser;
  rawUser: SessionUserRow;
  token: string;
  active_company_id: number | null;
};

export type CompanySummary = Pick<Company, "id" | "code" | "legal_name" | "trade_name" | "nif" | "kind" | "active"> & {
  logo_data_url?: string;
};

export type CompanyRow = {
  id: number;
  code: string;
  legal_name: string;
  trade_name: string;
  nif: string;
  kind: CompanyKind;
  entity_type?: string;
  address?: string;
  postal_code?: string;
  city?: string;
  province?: string;
  country?: string;
  email?: string;
  phone?: string;
  logo_data_url?: string;
  active: number;
  created_at: string;
};

export type CentralOperator = {
  id: number;
  username: string;
  display_name: string;
  role: UserRole;
  must_change_password: number;
  temp_password_issued_at: string | null;
  company_id: number;
  tenant_code: string;
};

export type WorkerSettings = {
  shop_name: string;
  ollama_model: string;
  ollama_url: string;
  ai_provider: AiProvider;
  openai_model: string;
  openai_base_url: string;
  openai_oauth_client_id: string;
  default_vat: number;
  idle_timeout_minutes: number;
  last_backup_at: string | null;
  monthly_economic_goals: Record<string, number>;
  company_financing: CompanyFinancing;
  [key: string]: unknown;
};

export type LoadedUserOAuth = {
  connected: boolean;
  access_token: string;
  refresh_token: string;
  account_email: string;
  has_direct_plan_scope: boolean;
  expires_at: number | null;
  client_id: string;
  ext_agent_host_id: string;
  error: string;
};

export type RpcContext = {
  request: Request;
  env: Env;
  cmd: string;
  args: Record<string, unknown>;
  token: string | null;
  session: AuthenticatedSession | null;
  companyId: number | null;
};
