import { injectable } from "inversify";
import { ConfigReader, ConfigValue } from "../reader/ConfigReader.js";

@injectable()
export class ConfigService {
  constructor(private readonly config: ConfigReader) {}

  has(key: string): boolean {
    return this.config.has(key);
  }

  keys(): string[] {
    return this.config.keys();
  }

  get<T = ConfigValue>(key: string): T {
    return this.config.get<T>(key);
  }

  getOptional<T = ConfigValue>(key: string): T | undefined {
    return this.config.getOptional<T>(key);
  }

  getString(key: string): string {
    return this.config.getString(key);
  }

  getOptionalString(key: string): string | undefined {
    return this.config.getOptionalString(key);
  }

  getNumber(key: string): number {
    return this.config.getNumber(key);
  }

  getOptionalNumber(key: string): number | undefined {
    return this.config.getOptionalNumber(key);
  }

  getBoolean(key: string): boolean {
    return this.config.getBoolean(key);
  }

  getOptionalBoolean(key: string): boolean | undefined {
    return this.config.getOptionalBoolean(key);
  }

  getStringArray(key: string): string[] {
    return this.config.getStringArray(key);
  }

  getOptionalStringArray(key: string): string[] | undefined {
    return this.config.getOptionalStringArray(key);
  }
}
