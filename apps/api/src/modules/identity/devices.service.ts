import { Body, Controller, Get, HttpCode, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { devices, sessions, withTenant, type Db, type Tx } from '@lendgrid/db';
import { DeviceRegisterRequest, type DeviceDto } from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { DB } from '../../common/database.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { CurrentPrincipal, ReqMeta, RequirePermission } from './decorators.js';
import type { Principal } from './principal.js';
import { userNames } from './user-names.js';

type Row = typeof devices.$inferSelect;

/**
 * Field-app devices (docs/03-ARCHITECTURE.md §7). A device is bound to one user and to the session that
 * registered it. Revoking a device revokes its sessions, so its tokens stop working on the next request.
 * A wipe request lets the device keep pulling (to receive the wipe) but blocks pushes.
 */
@Injectable()
export class DevicesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async register(p: Principal, body: DeviceRegisterRequest, meta: RequestMeta): Promise<DeviceDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const [existing] = await tx.select().from(devices).where(eq(devices.id, body.device_id));
      if (existing && existing.userId !== p.userId) throw new AppError(409, 'DEVICE_IN_USE', 'This device is registered to another user', 'Ask an administrator to release it.');
      if (existing?.revokedAt) throw new AppError(403, 'DEVICE_REVOKED', 'This device has been revoked', 'Reinstall the app to register it again.');
      const values = { platform: body.platform, appVersion: body.app_version, name: body.name };
      if (existing) await tx.update(devices).set(values).where(eq(devices.id, existing.id));
      else await tx.insert(devices).values({ id: body.device_id, tenantId: p.tenantId, userId: p.userId, ...values });
      await tx.update(sessions).set({ deviceId: body.device_id }).where(eq(sessions.id, p.sessionId));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: existing ? 'device.update' : 'device.register',
        entityType: 'device', entityId: body.device_id, after: { platform: body.platform, app_version: body.app_version }, meta,
      });
      return (await this.dtos(tx, [await this.load(tx, body.device_id)]))[0]!;
    });
  }

  /**
   * In the caller's transaction: the device belongs to this user and is not revoked.
   * `forPush` also refuses a device with a pending wipe.
   */
  async assertUsable(tx: Tx, p: Principal, deviceId: string, forPush: boolean): Promise<{ wipeRequested: boolean }> {
    const [d] = await tx.select().from(devices).where(eq(devices.id, deviceId));
    if (!d || d.userId !== p.userId) throw new AppError(403, 'DEVICE_NOT_REGISTERED', 'Register this device first');
    if (d.revokedAt || (forPush && d.wipeRequested)) throw new AppError(403, 'DEVICE_REVOKED', 'This device can no longer sync', 'Its data must be wiped.');
    return { wipeRequested: d.wipeRequested };
  }

  async touch(tx: Tx, deviceId: string): Promise<void> {
    await tx.update(devices).set({ lastSyncAt: new Date() }).where(eq(devices.id, deviceId));
  }

  async list(p: Principal): Promise<DeviceDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => this.dtos(tx, await tx.select().from(devices).orderBy(desc(devices.createdAt))));
  }

  async requestWipe(p: Principal, id: string, meta: RequestMeta): Promise<DeviceDto> {
    return this.change(p, id, meta, 'device.wipe_request', { wipeRequested: true });
  }

  /** Immediate: revokes the device and every session on it. */
  async revoke(p: Principal, id: string, meta: RequestMeta): Promise<DeviceDto> {
    return this.change(p, id, meta, 'device.revoke', { revokedAt: new Date() }, true);
  }

  /** Called by the device itself once it has erased local data. */
  async confirmWipe(p: Principal, id: string, meta: RequestMeta): Promise<void> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const d = await this.load(tx, id);
      if (d.userId !== p.userId) throw new AppError(403, 'DEVICE_NOT_REGISTERED', 'Not your device');
      if (!d.wipeRequested) throw new AppError(409, 'VALIDATION_FAILED', 'No wipe was requested for this device');
      const now = new Date();
      await tx.update(devices).set({ wipeConfirmedAt: now, revokedAt: d.revokedAt ?? now }).where(eq(devices.id, id));
      await this.revokeSessions(tx, id);
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'device.wipe_confirmed', entityType: 'device', entityId: id, meta });
    });
  }

  private async change(p: Principal, id: string, meta: RequestMeta, action: string, set: Partial<Row>, revokeSessions = false): Promise<DeviceDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      await this.load(tx, id);
      await tx.update(devices).set(set).where(eq(devices.id, id));
      if (revokeSessions) await this.revokeSessions(tx, id);
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action, entityType: 'device', entityId: id, meta });
      return (await this.dtos(tx, [await this.load(tx, id)]))[0]!;
    });
  }

  private async revokeSessions(tx: Tx, deviceId: string): Promise<void> {
    await tx.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.deviceId, deviceId), isNull(sessions.revokedAt)));
  }

  private async load(tx: Tx, id: string): Promise<Row> {
    const [d] = await tx.select().from(devices).where(eq(devices.id, id));
    if (!d) throw new AppError(404, 'NOT_FOUND', 'Device not found');
    return d;
  }

  private async dtos(tx: Tx, rows: Row[]): Promise<DeviceDto[]> {
    const names = await userNames(tx, rows.map((r) => r.userId));
    return rows.map((d) => ({
      id: d.id, user: { id: d.userId, name: names.get(d.userId) ?? '' }, platform: d.platform, app_version: d.appVersion, name: d.name,
      last_sync_at: d.lastSyncAt?.toISOString() ?? null, wipe_requested: d.wipeRequested, revoked_at: d.revokedAt?.toISOString() ?? null,
      created_at: d.createdAt.toISOString(),
    }));
  }
}

@Controller('devices')
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Post('register')
  @HttpCode(200)
  register(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(DeviceRegisterRequest)) body: DeviceRegisterRequest, @ReqMeta() meta: RequestMeta): Promise<DeviceDto> {
    return this.devices.register(p, body, meta);
  }

  @RequirePermission('device.manage')
  @Get()
  async list(@CurrentPrincipal() p: Principal): Promise<{ data: DeviceDto[] }> {
    return { data: await this.devices.list(p) };
  }

  @RequirePermission('device.manage')
  @Post(':id/wipe')
  @HttpCode(200)
  wipe(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<DeviceDto> {
    return this.devices.requestWipe(p, id, meta);
  }

  @RequirePermission('device.manage')
  @Post(':id/revoke')
  @HttpCode(200)
  revoke(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<DeviceDto> {
    return this.devices.revoke(p, id, meta);
  }

  @Post(':id/wipe-confirm')
  @HttpCode(204)
  async confirm(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ReqMeta() meta: RequestMeta): Promise<void> {
    await this.devices.confirmWipe(p, id, meta);
  }
}
