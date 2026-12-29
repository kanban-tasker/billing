// reader/ConfigReader.ts
import type { Config } from "./types.js";

export type ConfigValue = string | number | boolean | null | ConfigObject | ConfigValue[];

export interface ConfigObject {
  [key: string]: ConfigValue;
}

const MISSING = Symbol("MISSING");

export class ConfigReader implements Config {
  private readonly valueCache = new Map<string, any>(); // key -> value | MISSING
  private readonly partsCache = new Map<string, string[]>(); // key -> ["a","b","c"]
  private readonly allKeys: string[];

  constructor(private readonly data: Record<string, any>) {
    this.allKeys = this.buildKeysIndex(data);
  }

  private buildKeysIndex(root: any): string[] {
    const result: string[] = [];

    function walk(obj: any, prefix = "") {
      if (!obj || typeof obj !== "object") return;
      if (Array.isArray(obj)) return;

      for (const key of Object.keys(obj)) {
        const v = obj[key];
        const full = prefix ? `${prefix}.${key}` : key;
        result.push(full);

        if (v && typeof v === "object" && !Array.isArray(v)) {
          walk(v, full);
        }
      }
    }

    walk(root);
    return result;
  }

  private getParts(key: string): string[] {
    let parts = this.partsCache.get(key);
    if (!parts) {
      parts = key.split(".").filter(Boolean);
      this.partsCache.set(key, parts);
    }
    return parts;
  }

  private resolve(key: string): ConfigValue | undefined {
    const cached = this.valueCache.get(key);
    if (cached !== undefined) {
      return cached === MISSING ? undefined : (cached as ConfigValue);
    }

    const parts = this.getParts(key);
    let cur: any = this.data;

    for (const part of parts) {
      if (cur === undefined || cur === null) {
        this.valueCache.set(key, MISSING);
        return undefined;
      }

      if (Array.isArray(cur)) {
        const idx = Number(part);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
          this.valueCache.set(key, MISSING);
          return undefined;
        }
        cur = cur[idx];
        continue;
      }

      if (typeof cur === "object") {
        cur = cur[part];
        continue;
      }

      this.valueCache.set(key, MISSING);
      return undefined;
    }

    if (cur === undefined) {
      this.valueCache.set(key, MISSING);
      return undefined;
    }

    this.valueCache.set(key, cur);
    return cur as ConfigValue;
  }

  has(key: string): boolean {
    const v = this.resolve(key);
    return v !== undefined && v !== null;
  }

  keys(): string[] {
    return [...this.allKeys];
  }

  get<T = ConfigValue>(key: string): T {
    const value = this.resolve(key);
    if (value === undefined || value === null) {
      throw new Error(`Missing config key: ${key}`);
    }
    return value as T;
  }

  getOptional<T = ConfigValue>(key: string): T | undefined {
    const value = this.resolve(key);
    return value === null ? undefined : (value as T | undefined);
  }

  getString(key: string): string {
    const value = this.get(key);
    if (typeof value !== "string") throw new Error(`Config key '${key}' must be a string`);
    return value;
  }

  getOptionalString(key: string): string | undefined {
    const value = this.getOptional(key);
    return typeof value === "string" ? value : undefined;
  }

  getNumber(key: string): number {
    const value = this.get(key);
    if (typeof value === "number") return value;
    const parsed = Number(value);
    if (Number.isNaN(parsed)) throw new Error(`Config key '${key}' must be a number`);
    return parsed;
  }

  getOptionalNumber(key: string): number | undefined {
    const value = this.getOptional(key);
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }

  getBoolean(key: string): boolean {
    const value = this.get(key);
    if (typeof value === "boolean") return value;

    if (typeof value === "string") {
      if (/^(true|1|yes|on)$/i.test(value)) return true;
      if (/^(false|0|no|off)$/i.test(value)) return false;
    }

    throw new Error(`Config key '${key}' must be a boolean`);
  }

  getOptionalBoolean(key: string): boolean | undefined {
    const value = this.getOptional(key);
    if (value === undefined) return undefined;
    try {
      return this.getBoolean(key);
    } catch {
      return undefined;
    }
  }

  getStringArray(key: string): string[] {
    const value = this.get(key);
    if (!Array.isArray(value) || !value.every(v => typeof v === "string")) {
      throw new Error(`Config key '${key}' must be a string[]`);
    }
    return value;
  }

  getOptionalStringArray(key: string): string[] | undefined {
    const value = this.getOptional(key);
    return Array.isArray(value) && value.every(v => typeof v === "string") ? value : undefined;
  }
}
