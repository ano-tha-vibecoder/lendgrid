import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import {
  ChangePasswordRequest,
  InviteUserRequest,
  LinkInspectRequest,
  SetPasswordRequest,
  UpdateUserRolesRequest,
  type LinkInfoResponse,
  type UserDto,
  type UserLinkResponse,
  type UsersResponse,
} from '@lendgrid/schemas';
import { ZodPipe } from '../../common/zod.pipe.js';
import type { RequestMeta } from '../audit/index.js';
import { CurrentPrincipal, Public, ReqMeta, RequirePermission } from './decorators.js';
import type { Principal } from './principal.js';
import { UsersService } from './users.service.js';

/** Staff accounts (Admin: `user.manage`), plus redeeming invite/reset links and changing one's own password. */
@Controller()
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @RequirePermission('user.manage')
  @Get('users')
  list(@CurrentPrincipal() p: Principal): Promise<UsersResponse> {
    return this.users.list(p);
  }

  @RequirePermission('user.manage')
  @Post('users')
  invite(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(InviteUserRequest)) body: InviteUserRequest, @ReqMeta() meta: RequestMeta): Promise<UserLinkResponse> {
    return this.users.invite(p, body, meta);
  }

  @RequirePermission('user.manage')
  @Put('users/:id/roles')
  setRoles(
    @CurrentPrincipal() p: Principal, @Param('id') id: string, @Body(new ZodPipe(UpdateUserRolesRequest)) body: UpdateUserRolesRequest, @ReqMeta() meta: RequestMeta,
  ): Promise<UserDto> {
    return this.users.setRoles(p, id, body.roles, meta);
  }

  @RequirePermission('user.manage')
  @Post('users/:id/disable')
  @HttpCode(200)
  disable(@CurrentPrincipal() p: Principal, @Param('id') id: string, @ReqMeta() meta: RequestMeta): Promise<UserDto> {
    return this.users.disable(p, id, meta);
  }

  @RequirePermission('user.manage')
  @Post('users/:id/enable')
  @HttpCode(200)
  enable(@CurrentPrincipal() p: Principal, @Param('id') id: string, @ReqMeta() meta: RequestMeta): Promise<UserDto> {
    return this.users.enable(p, id, meta);
  }

  @RequirePermission('user.manage')
  @Post('users/:id/unlock')
  @HttpCode(200)
  unlock(@CurrentPrincipal() p: Principal, @Param('id') id: string, @ReqMeta() meta: RequestMeta): Promise<UserDto> {
    return this.users.unlock(p, id, meta);
  }

  @RequirePermission('user.manage')
  @Post('users/:id/link')
  @HttpCode(200)
  link(@CurrentPrincipal() p: Principal, @Param('id') id: string, @ReqMeta() meta: RequestMeta): Promise<UserLinkResponse> {
    return this.users.newLink(p, id, meta);
  }

  @RequirePermission('user.manage')
  @Post('users/:id/mfa-reset')
  @HttpCode(200)
  resetMfa(@CurrentPrincipal() p: Principal, @Param('id') id: string, @ReqMeta() meta: RequestMeta): Promise<UserDto> {
    return this.users.resetMfa(p, id, meta);
  }

  @Public()
  @Post('auth/link/inspect')
  @HttpCode(200)
  inspect(@Body(new ZodPipe(LinkInspectRequest)) body: LinkInspectRequest, @ReqMeta() meta: RequestMeta): Promise<LinkInfoResponse> {
    return this.users.inspectLink(body.token, meta);
  }

  @Public()
  @Post('auth/link/set-password')
  @HttpCode(200)
  setPassword(@Body(new ZodPipe(SetPasswordRequest)) body: SetPasswordRequest, @ReqMeta() meta: RequestMeta): Promise<{ organisation_slug: string | null; email: string }> {
    return this.users.setPassword(body.token, body.password, meta);
  }

  @Post('auth/password')
  @HttpCode(204)
  async changePassword(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(ChangePasswordRequest)) body: ChangePasswordRequest, @ReqMeta() meta: RequestMeta): Promise<void> {
    await this.users.changePassword(p, body.current_password, body.new_password, meta);
  }
}
