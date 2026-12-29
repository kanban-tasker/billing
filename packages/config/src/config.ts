import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { ConfigLoader } from './loader/ConfigLoader.js';
import { mergeAll } from './merge.js';
import { applyEnvOverrides } from './envOverrides.js';
import { ConfigReader } from './reader/ConfigReader.js';
import { ConfigService } from './services/ConfigService.js';
import type { BackendConfigYaml } from './types.js';

const configServiceCache = new Map<string, ConfigService>();

export interface LoadConfigOptions<TConfig = unknown> {
  basePath?: string;
  envName?: string;
  argv?: string[];
  configDirEnvVar?: string;
  envNameEnvVar?: string;
  fileBaseName?: string;
  schema?: z.ZodType<TConfig>;
  env?: NodeJS.ProcessEnv;
  envOverrideObjectVar?: string;
  envOverridePrefix?: string;
}

interface ResolvedLoadConfigInputs {
  basePath: string;
  envName: string;
  argv: string[];
  files: string[];
  loadedFiles: string[];
  fileBaseName: string;
}

function loadIfExists(filePath: string, env?: NodeJS.ProcessEnv): BackendConfigYaml {
  if (!fs.existsSync(filePath)) return {};
  try {
    return new ConfigLoader(env ? { env } : {}).loadYamlConfig(filePath);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load config file ${filePath}: ${message}`, { cause: error });
  }
}

function formatZodError(error: unknown): string {
  const issues = (error as { issues?: Array<{ path?: Array<string | number>; message: string }> })?.issues ?? [];
  return issues.map((issue) => `${issue.path?.join('.') || '<root>'}: ${issue.message}`).join('\n');
}

function validateConfig<TConfig>(raw: unknown, schema?: z.ZodType<TConfig>): TConfig | unknown {
  if (!schema) return raw;
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid configuration:\n${formatZodError(result.error)}`);
  }
  return result.data;
}

function listConfigFiles(basePath: string, envName: string, fileBaseName: string): string[] {
  return [
    path.resolve(basePath, `${fileBaseName}.yaml`),
    path.resolve(basePath, `${fileBaseName}.${envName}.yaml`),
    path.resolve(basePath, `${fileBaseName}.local.yaml`),
    path.resolve(basePath, `${fileBaseName}.${envName}.local.yaml`)
  ];
}

function getConfigFlags(basePath: string, argv: string[]): string[] {
  const configFiles: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) {
      configFiles.push(path.resolve(basePath, argv[i + 1]!));
      i += 1;
    }
  }
  return configFiles;
}

function resolveLoadConfigInputs(options: LoadConfigOptions = {}): ResolvedLoadConfigInputs {
  const configDirEnvVar = options.configDirEnvVar ?? 'BILLING_CONFIG_DIR';
  const envNameEnvVar = options.envNameEnvVar ?? 'BILLING_ENV';
  const env = options.env ?? process.env;
  const basePath = options.basePath
    ? path.resolve(options.basePath)
    : env[configDirEnvVar]
      ? path.resolve(env[configDirEnvVar])
      : process.cwd();
  const envName = (options.envName ?? env[envNameEnvVar] ?? env.NODE_ENV ?? 'development').trim();
  const argv = options.argv ?? process.argv.slice(2);
  const fileBaseName = options.fileBaseName ?? 'config';
  const configFlagFiles = getConfigFlags(basePath, argv);
  const files = configFlagFiles.length > 0 ? configFlagFiles : listConfigFiles(basePath, envName, fileBaseName);
  const loadedFiles = files.filter((filePath) => fs.existsSync(filePath));
  return { basePath, envName, argv, files, loadedFiles, fileBaseName };
}

function getConfigServiceCacheKey(inputs: ResolvedLoadConfigInputs): string {
  return JSON.stringify({
    basePath: inputs.basePath,
    envName: inputs.envName,
    loadedFiles: inputs.loadedFiles,
    argv: inputs.argv,
    fileBaseName: inputs.fileBaseName
  });
}

export function createConfig<TConfig = unknown>(yamlConfig: unknown, schema?: z.ZodType<TConfig>): ConfigReader {
  return new ConfigReader(validateConfig(yamlConfig, schema) as Record<string, unknown>);
}

export function createConfigService<TConfig = unknown>(
  configOrReader: ConfigReader | unknown,
  schema?: z.ZodType<TConfig>
): ConfigService {
  const reader = configOrReader instanceof ConfigReader ? configOrReader : createConfig(configOrReader, schema);
  return new ConfigService(reader);
}

export function loadConfigObjectFromFiles<TConfig = unknown>(options: LoadConfigOptions<TConfig> = {}): TConfig {
  const { loadedFiles } = resolveLoadConfigInputs(options);
  const loaded = loadedFiles.map((filePath) => loadIfExists(filePath, options.env));
  const overrideOptions = {
    objectEnvVar: options.envOverrideObjectVar ?? 'BILLING_CONFIG',
    keyPrefix: options.envOverridePrefix ?? 'BILLING_CONFIG_'
  } as { objectEnvVar: string; keyPrefix: string; env?: NodeJS.ProcessEnv };
  if (options.env) overrideOptions.env = options.env;
  const merged = applyEnvOverrides(mergeAll(loaded), overrideOptions);
  return validateConfig(merged, options.schema) as TConfig;
}

export function createConfigFromFiles<TConfig = unknown>(options: LoadConfigOptions<TConfig> = {}): ConfigReader {
  return createConfig(loadConfigObjectFromFiles(options));
}

export function createConfigServiceFromFiles<TConfig = unknown>(
  options: LoadConfigOptions<TConfig> = {}
): ConfigService {
  const resolvedInputs = resolveLoadConfigInputs(options);
  const cacheKey = getConfigServiceCacheKey(resolvedInputs);
  const cached = configServiceCache.get(cacheKey);
  if (cached) return cached;
  const service = createConfigService(loadConfigObjectFromFiles(options));
  configServiceCache.set(cacheKey, service);
  return service;
}
