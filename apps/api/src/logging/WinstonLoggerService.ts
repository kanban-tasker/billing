import { injectable } from 'inversify';
import winston from 'winston';
import type { LoggerService } from './LoggerService.js';
import { configService } from '../config.js';
import { sanitizeLogMessage, sanitizeLogMetadata } from '../telemetry/SafeTelemetry.js';

@injectable()
export class WinstonLoggerService implements LoggerService {
  private readonly logger: winston.Logger;

  constructor() {
    const isProduction = configService.getString('nodeEnv') === 'production';
    this.logger = winston.createLogger({
      level: configService.getString('logging.level'),
      defaultMeta: { service: configService.getString('telemetry.serviceName') },
      format: isProduction
        ? winston.format.json()
        : winston.format.combine(
            winston.format.colorize(),
            winston.format.timestamp(),
            winston.format.printf(({ timestamp, level, message, ...meta }) => {
              const metaText = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
              return `${timestamp} ${level}: ${message}${metaText}`;
            })
          ),
      transports: [new winston.transports.Console()]
    });
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.logger.debug(sanitizeLogMessage(message), sanitizeLogMetadata(meta));
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.logger.info(sanitizeLogMessage(message), sanitizeLogMetadata(meta));
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.logger.warn(sanitizeLogMessage(message), sanitizeLogMetadata(meta));
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.logger.error(sanitizeLogMessage(message), sanitizeLogMetadata(meta));
  }
}
