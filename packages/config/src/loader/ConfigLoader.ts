import fs from "fs";
import path from "path";
import * as yaml from "js-yaml";
import { isObject } from "../utils.js";
import type { BackendConfigYaml } from "../types.js";

export class ConfigLoader {
  private ESC_OPEN = "__GAIA_ESC_OPEN__";
  private includeCache = new Map<string, any>();

  constructor(private options?: { env?: NodeJS.ProcessEnv }) {}

  public loadYamlConfig(filePath: string): BackendConfigYaml {
    if (!fs.existsSync(filePath)) return {};

    const abs = path.resolve(filePath);
    const raw = fs.readFileSync(abs, "utf8");

    const parsed = yaml.load(raw, { schema: yaml.JSON_SCHEMA });

    if (parsed === undefined || parsed === null) return {};
    if (!isObject(parsed)) throw new Error(`Config root must be an object/mapping: ${abs}`);

    const includeStack = new Set<string>([abs]);
    const resolved = this.resolveValue(parsed, abs, includeStack);

    if (!isObject(resolved)) throw new Error(`Config root must resolve to an object: ${abs}`);
    return resolved as BackendConfigYaml;
  }

  /*
   * Normalizes fallback values like "" or '' => empty string
   */
  private normalizeFallback(fallback: string): string {
    const t = fallback.trim();

    // explicit empty fallback: ${VAR:-}
    if (t === "") return "";

    // common operator habit: ${VAR:-""} or ${VAR:-''}
    if (t === '""' || t === "''") return "";

    if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
      try {
        const parsed = JSON.parse(t);
        return typeof parsed === "string" ? parsed : String(parsed);
      } catch {
        return t.slice(1, -1);
      }
    }

    // For single quotes, strip outer quotes
    if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
      return t.slice(1, -1);
    }

    return fallback;
  }

  /**
   * Strict boolean parsing:
   * - accepts ONLY true/false (case-insensitive)
   */
  private parseBooleanStrict(raw: string): boolean | undefined {
    const s = raw.trim().toLowerCase();
    if (s === "true") return true;
    if (s === "false") return false;
    return undefined;
  }

  private isBooleanLiteral(raw: string): boolean {
    return this.parseBooleanStrict(raw) !== undefined;
  }

  /**
   * Parse an expression like:
   *   VAR
   *   VAR:-fallback
   */
  private parseEnvExpr(exprRaw: string): { name: string; fallbackRaw?: string } {
    const expr = String(exprRaw).trim();
    const idx = expr.indexOf(":-");
    const name = (idx >= 0 ? expr.slice(0, idx) : expr).trim();
    const fallbackRaw = idx >= 0 ? expr.slice(idx + 2) : undefined;
    return fallbackRaw === undefined ? { name } : { name, fallbackRaw };
  }

  /**
   * String substitution:
   * - ${VAR} required
   * - ${VAR:-default} fallback if missing/empty
   * - $${VAR} escapes to literal ${VAR}
   *
   * NOTE: This always returns a string. We keep it for "mixed" strings.
   */
  private substituteEnvString(input: string): string {
    const escaped = input.replace(/\$\$\{/g, `${this.ESC_OPEN}{`);

    const out = escaped.replace(/\$\{([^}]+)\}/g, (_m, exprRaw) => {
      const { name, fallbackRaw } = this.parseEnvExpr(exprRaw);
      const fallback = fallbackRaw !== undefined ? this.normalizeFallback(fallbackRaw) : undefined;

      const envVal = this.options?.env?.[name] ?? process.env[name];
      const missingOrEmpty = envVal === undefined || envVal === "";

      if (missingOrEmpty) {
        if (fallback !== undefined) return fallback;
        throw new Error(`Environment variable "${name}" is referenced in config but not set.`);
      }

      return envVal;
    });

    return out.replaceAll(`${this.ESC_OPEN}{`, "${");
  }

  /**
   * Resolve a YAML scalar string.
   *
   * Behavior:
   * - If the entire value is exactly ONE placeholder: ${VAR} or ${VAR:-fallback}
   * - And the fallback is boolean-like (true/false), then coerce env/fallback to boolean.
   *
   * This prevents accidentally converting string fields like passwords that happen to be "true".
   */
  private resolveStringScalar(input: string): any {
    // Escape $${...} so it does NOT behave like a placeholder.
    const escaped = input.replace(/\$\$\{/g, `${this.ESC_OPEN}{`);

    // Detect a "pure" placeholder scalar: entire string is exactly ${...}
    const m = escaped.match(/^\s*\$\{([^}]+)\}\s*$/);
    if (!m) {
      // Mixed string or plain string => normal substitution, returns string
      return this.substituteEnvString(input);
    }

    const { name, fallbackRaw } = this.parseEnvExpr(m[1]!);
    const fallback = fallbackRaw !== undefined ? this.normalizeFallback(fallbackRaw) : undefined;

    const envVal = this.options?.env?.[name] ?? process.env[name];
    const missingOrEmpty = envVal === undefined || envVal === "";

    // Only boolean-typed if fallback exists AND is literally true/false.
    const expectsBoolean = fallback !== undefined && this.isBooleanLiteral(fallback);

    if (missingOrEmpty) {
      if (fallback === undefined) {
        throw new Error(`Environment variable "${name}" is referenced in config but not set.`);
      }

      if (expectsBoolean) {
        // fallback is boolean-like => return actual boolean
        return this.parseBooleanStrict(fallback)!;
      }

      // fallback is not boolean => return string fallback
      return fallback.replaceAll(`${this.ESC_OPEN}{`, "${");
    }

    // env var is set
    if (expectsBoolean) {
      const b = this.parseBooleanStrict(envVal);
      if (b === undefined) {
        throw new Error(
          `Environment variable "${name}" must be "true" or "false" (got "${envVal}") because the config fallback is boolean (${fallback}).`
        );
      }
      return b;
    }

    // Not boolean-typed => keep as string
    return envVal.replaceAll(`${this.ESC_OPEN}{`, "${");
  }

  private readText(filePath: string): string {
    return fs.readFileSync(filePath, "utf8");
  }

  private parseYamlOrJson(filePath: string): any {
    const raw = this.readText(filePath);
    const ext = path.extname(filePath).toLowerCase();

    if (ext === ".json") return JSON.parse(raw);

    if (ext === ".yaml" || ext === ".yml") {
      return yaml.load(raw, { schema: yaml.JSON_SCHEMA });
    }

    throw new Error(`$include only supports .yaml/.yml/.json, got: ${filePath}`);
  }

  /**
   * Resolve directives and env substitutions recursively.
   * Directive objects must be exactly one key:
   *   { $env: "NAME" }
   *   { $file: "./rel.txt" }
   *   { $include: "./file.yaml#path.to.fragment" }
   */
  private resolveValue(value: any, sourceFile: string, includeStack: Set<string>): any {
    if (value === undefined) return undefined;
    if (value === null) return null;

    if (typeof value === "string") return this.resolveStringScalar(value);

    if (Array.isArray(value)) {
      return value.map(v => this.resolveValue(v, sourceFile, includeStack));
    }

    if (isObject(value)) {
      const keys = Object.keys(value);

      // Directives
      if (keys.length === 1) {
        const k = keys[0]!;
        const v = (value)[k];

        if ((k === "$env" || k === "$file" || k === "$include") && typeof v !== "string") {
          throw new Error(`${k} directive must be a string (in ${sourceFile})`);
        }

        const baseDir = path.dirname(sourceFile);

        if (k === "$env") {
          // Env NAME may include ${...} substitutions, but must resolve to a string.
          const envName = this.substituteEnvString(v);
          const envVal = this.options?.env?.[envName] ?? process.env[envName];
          if (envVal === undefined || envVal === "") {
            throw new Error(`$env "${envName}" is required but not set (from ${sourceFile})`);
          }
          return envVal;
        }

        if (k === "$file") {
          const rel = this.substituteEnvString(v);
          const abs = path.resolve(baseDir, rel);
          if (!fs.existsSync(abs)) throw new Error(`$file not found: ${abs} (from ${sourceFile})`);
          return this.readText(abs);
        }

        if (k === "$include") {
          const spec = this.substituteEnvString(v);
          const [filePart, frag = ""] = spec.split("#", 2);

          const abs = path.resolve(baseDir, filePart ?? '');
          const absNorm = path.resolve(abs);

          if (!fs.existsSync(absNorm)) throw new Error(`$include not found: ${absNorm} (from ${sourceFile})`);
          if (includeStack.has(absNorm)) {
            throw new Error(`$include cycle detected: ${[...includeStack, absNorm].join(" -> ")}`);
          }

          let included: any;

          if (this.includeCache.has(absNorm)) {
            included = this.includeCache.get(absNorm);
          } else {
            includeStack.add(absNorm);
            try {
              const rawIncluded = this.parseYamlOrJson(absNorm);
              included = this.resolveValue(rawIncluded, absNorm, includeStack);
              this.includeCache.set(absNorm, included);
            } finally {
              includeStack.delete(absNorm);
            }
          }

          if (!frag) return included;

          // fragment dot path (supports numeric segments for arrays)
          const parts = frag.split(".").filter(Boolean);
          let cur: any = included;

          const throwFragNotFound = () => {
            throw new Error(`$include fragment not found: ${spec} (from ${sourceFile})`);
          };

          for (const part of parts) {
            if (cur === null || cur === undefined) {
              throwFragNotFound();
            }

            if (Array.isArray(cur)) {
              const idx = Number(part);
              if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
                throw new Error(`$include fragment index not found: ${spec} (from ${sourceFile})`);
              }
              cur = cur[idx];
              continue;
            }

            if (typeof cur === "object") {
              // ensures the key actually exists (prevents single-segment missing fragments from returning undefined)
              if (!Object.prototype.hasOwnProperty.call(cur, part)) {
                throwFragNotFound();
              }
              cur = (cur as any)[part];
              continue;
            }

            throwFragNotFound();
          }

          // YAML can't represent `undefined`; treat undefined as missing fragment.
          if (cur === undefined) {
            throwFragNotFound();
          }

          return cur;
        }
      }

      // Normal object: recurse
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = this.resolveValue(v, sourceFile, includeStack);
      }
      return out;
    }

    return value; // numbers/booleans (from YAML parsing)
  }
}
