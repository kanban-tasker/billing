import { inject, injectable } from 'inversify';
import type { Request, Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { OAuthService } from '../../application/OAuthService.js';
import { tokenRequestSchema } from './oauth.schema.js';
import { stageTimingDiagnostics } from '../../../../telemetry/StageTimingDiagnostics.js';

@injectable()
export class OAuthController {
  constructor(@inject(TYPES.OAuthService) private readonly oauth: OAuthService) {}

  token = async (req: Request, res: Response): Promise<void> => {
    const parsed = tokenRequestSchema.safeParse(req.body);
    if (!parsed.success) badRequest('Invalid OAuth token request.');
    res.json(await stageTimingDiagnostics.measure('service-auth', () => this.oauth.issueToken(parsed.data)));
  };
}
