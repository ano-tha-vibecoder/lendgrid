import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  LoginRequest,
  MfaEnableRequest,
  MfaVerifyRequest,
  type LoginResponse,
  type MeResponse,
  type MfaSetupResponse,
  type TokenResponse,
} from '@lendgrid/schemas';
import { APP_CONFIG, type AppConfig } from '../../config.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import type { RequestMeta } from '../audit/index.js';
import { AuthService, type IssuedTokens } from './auth.service.js';
import { AllowMfaPending, CurrentPrincipal, Public, ReqMeta } from './decorators.js';
import type { Principal } from './principal.js';

export const REFRESH_COOKIE = 'lg_rt';
const REFRESH_COOKIE_PATH = '/v1/auth';
const REFRESH_COOKIE_MAX_AGE_MS = 30 * 86_400_000;

/**
 * Web clients get the refresh token as an httpOnly, SameSite=Strict cookie scoped to /v1/auth.
 * Native clients (the field app) send `X-Client: field` and receive it in the body for secure storage.
 */
const isNativeClient = (req: Request) => req.get('x-client') === 'field';

@Controller()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Public()
  @Post('auth/login')
  @HttpCode(200)
  async login(
    @Body(new ZodPipe(LoginRequest)) body: LoginRequest,
    @ReqMeta() meta: RequestMeta,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LoginResponse> {
    const result = await this.auth.login(body, meta);
    if (result.kind === 'mfa') return { status: 'mfa_required', mfa_token: result.mfaToken, expires_in: result.expiresIn };
    return this.respond(req, res, result.tokens);
  }

  @Public()
  @Post('auth/mfa/verify')
  @HttpCode(200)
  async verifyMfa(
    @Body(new ZodPipe(MfaVerifyRequest)) body: MfaVerifyRequest,
    @ReqMeta() meta: RequestMeta,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TokenResponse> {
    return this.respond(req, res, await this.auth.verifyMfa(body, meta));
  }

  @Public()
  @Post('auth/refresh')
  @HttpCode(200)
  async refresh(
    @ReqMeta() meta: RequestMeta,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TokenResponse> {
    try {
      return this.respond(req, res, await this.auth.refresh(this.presentedRefresh(req), meta));
    } catch (err) {
      this.clearCookie(res);
      throw err;
    }
  }

  @Public()
  @Post('auth/logout')
  @HttpCode(204)
  async logout(@ReqMeta() meta: RequestMeta, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(this.presentedRefresh(req), meta);
    this.clearCookie(res);
  }

  @AllowMfaPending()
  @Post('auth/mfa/setup')
  @HttpCode(200)
  mfaSetup(@CurrentPrincipal() principal: Principal, @ReqMeta() meta: RequestMeta): Promise<MfaSetupResponse> {
    return this.auth.mfaSetup(principal, meta);
  }

  @AllowMfaPending()
  @Post('auth/mfa/enable')
  @HttpCode(200)
  async mfaEnable(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(MfaEnableRequest)) body: MfaEnableRequest,
    @ReqMeta() meta: RequestMeta,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TokenResponse> {
    return this.respond(req, res, await this.auth.mfaEnable(principal, body.code, meta));
  }

  @AllowMfaPending()
  @Get('me')
  me(@CurrentPrincipal() principal: Principal): MeResponse {
    return this.auth.me(principal);
  }

  private presentedRefresh(req: Request): string | undefined {
    if (isNativeClient(req)) {
      const token = (req.body as { refresh_token?: unknown } | undefined)?.refresh_token;
      return typeof token === 'string' ? token : undefined;
    }
    const cookie = (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
    return typeof cookie === 'string' ? cookie : undefined;
  }

  private respond(req: Request, res: Response, tokens: IssuedTokens): TokenResponse {
    const body: TokenResponse = {
      status: 'authenticated',
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: tokens.expiresIn,
      mfa_enrollment_required: tokens.mfaEnrollmentRequired,
    };
    if (tokens.refreshToken) {
      if (isNativeClient(req)) body.refresh_token = tokens.refreshToken;
      else {
        res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
          httpOnly: true,
          secure: this.config.cookieSecure,
          sameSite: 'strict',
          path: REFRESH_COOKIE_PATH,
          maxAge: REFRESH_COOKIE_MAX_AGE_MS,
        });
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    return body;
  }

  private clearCookie(res: Response): void {
    res.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH, httpOnly: true, sameSite: 'strict', secure: this.config.cookieSecure });
  }
}
