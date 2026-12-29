import { mergeConfig } from './merge.js';
import { isObject } from './utils.js';

function parseEnvValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Path encoding for *_CONFIG_:
 * - "_"  => "."
 * - "__" => literal "_"
 * - "___" => literal "-"  (so foundry-local becomes foundry___local)
 *
 * Example:
 *   BILLING_CONFIG_http_port=4001
 *   BILLING_CONFIG_database_postgres_ssl_rejectUnauthorized=false
 */
function decodeSuffixToPath(suffix: string): string {
  const DASH = '\u0000';
  const UND = '\u0001';

  return suffix
    .replace(/___/g, DASH)
    .replace(/__/g, UND)
    .replace(/_/g, '.')
    .replaceAll(DASH, '-')
    .replaceAll(UND, '_');
}

function setAtPath(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split('.').filter(Boolean);
  if (!parts.length) return;

  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length; i++) {
    const key = parts[i]!;
    const last = i === parts.length - 1;

    if (last) {
      cur[key] = value;
      return;
    }

    if (!isObject(cur[key])) cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
}

export function readConfigObjectEnv(
  varName = 'CONFIG',
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> | undefined {
  const raw = env[varName];
  if (!raw) return undefined;

  try {
    const obj = JSON.parse(raw);
    if (!isObject(obj)) {
      throw new Error(`${varName} must be a JSON object`);
    }
    return obj as Record<string, unknown>;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${varName} must be valid JSON object: ${message}`, { cause: error });
  }
}

export function readConfigKeyOverrides(
  prefix = 'CONFIG_',
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith(prefix)) continue;
    if (v === undefined) continue;

    const suffix = k.slice(prefix.length);
    if (!suffix) continue;

    const path = decodeSuffixToPath(suffix);
    setAtPath(out, path, parseEnvValue(v));
  }

  return out;
}

export interface EnvOverrideOptions {
  objectEnvVar?: string;
  keyPrefix?: string;
  env?: NodeJS.ProcessEnv;
}

export function applyEnvOverrides<TConfig>(
  config: TConfig,
  options: EnvOverrideOptions | NodeJS.ProcessEnv = {}
): TConfig {
  const looksLikeProcessEnv = !('objectEnvVar' in options) && !('keyPrefix' in options) && !('env' in options);
  const env = looksLikeProcessEnv ? (options as NodeJS.ProcessEnv) : ((options as EnvOverrideOptions).env ?? process.env);
  const objectEnvVar = looksLikeProcessEnv ? 'CONFIG' : ((options as EnvOverrideOptions).objectEnvVar ?? 'CONFIG');
  const keyPrefix = looksLikeProcessEnv ? 'CONFIG_' : ((options as EnvOverrideOptions).keyPrefix ?? 'CONFIG_');

  const obj = readConfigObjectEnv(objectEnvVar, env);
  const keyOverrides = readConfigKeyOverrides(keyPrefix, env);

  let out = config;
  if (obj) out = mergeConfig(out, obj) as TConfig;
  out = mergeConfig(out, keyOverrides) as TConfig;
  return out;
}
