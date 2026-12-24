import { randomInt } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  borrowerGroups, borrowers, businesses, farms, groupMembers, kycChecks, newId, phoneVerifications, withTenant, type Db, type Tx,
} from '@lendgrid/db';
import { money, parse, toDecimalString } from '@lendgrid/money';
import type {
  BorrowerCreatedDto, BorrowerCreateRequest, BorrowerDto, BorrowerPatchRequest, BorrowerSearchQuery, BorrowerSummaryDto, BusinessProfile,
  ConsentCaptureRequest, DuplicateMatchDto, FarmProfile, GroupMemberRequest, KycCheckRequest, PulledBorrowerDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DB } from '../../common/database.js';
import { RateLimiter } from '../../common/rate-limiter.js';
import { SMS_SENDER, type SmsSender } from '../../common/sms.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { fileDto, FilesService } from '../files/index.js';
import { hasPermission, userNames, type Principal } from '../identity/index.js';
import { ConsentsService } from './consents.service.js';
import { canonicalNationalId, compareDates, compareNames, type FieldResult } from './document-compare.js';
import { formatNationalId, maskNationalId, maskPhone, nameKey } from './pii.js';

type Row = typeof borrowers.$inferSelect;

const OTP_TTL_MS = 10 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const notFound = () => new AppError(404, 'NOT_FOUND', 'Borrower not found');
const idAad = (tenantId: string, borrowerId: string) => `${tenantId}|borrowers.national_id|${borrowerId}`;
const dec = (minor: bigint | null, currency: string | null) => (minor === null || !currency ? null : toDecimalString(money(minor, currency)));

@Injectable()
export class BorrowersService implements OnModuleInit {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly consents: ConsentsService,
    private readonly limiter: RateLimiter,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
  ) {}

  onModuleInit(): void {
    this.files.registerOwner('borrower', async (tx, id) => (await tx.select({ id: borrowers.id }).from(borrowers).where(eq(borrowers.id, id))).length === 1);
  }

  /**
   * `opts.id`: a client-generated id (field app). Re-sending the same create returns the borrower already
   * created under that id (`replayed`), so an offline mutation can be pushed any number of times.
   */
  async create(p: Principal, body: BorrowerCreateRequest, meta: RequestMeta, opts: { id?: string } = {}): Promise<BorrowerCreatedDto & { replayed?: boolean }> {
    const id = opts.id ?? newId();
    const phoneBidx = body.phone ? this.crypto.blindIndex(p.tenantId, 'phone', body.phone) : null;
    const individual = body.type === 'individual' ? body : null;
    const nationalId = individual?.national_id ?? null;
    const idBidx = nationalId ? this.crypto.blindIndex(p.tenantId, 'national_id', nationalId) : null;
    const key = individual ? nameKey(individual.first_name, individual.last_name) : null;
    const displayName =
      body.type === 'individual' ? `${body.first_name} ${body.last_name}` : body.type === 'business' ? body.business_name : body.group_name;

    const possible = await withTenant(this.db, p.tenantId, async (tx) => {
      if (opts.id) {
        const [existing] = await tx.select({ createdBy: borrowers.createdBy }).from(borrowers).where(eq(borrowers.id, opts.id));
        if (existing && existing.createdBy === p.userId) return 'replayed' as const;
        if (existing) throw new AppError(409, 'VALIDATION_FAILED', 'This id is already used by another record');
      }
      const matches = await this.findDuplicates(tx, { idBidx, phoneBidx, nameKey: key, dob: individual?.date_of_birth ?? null });
      const blocking = matches.filter((m) => m.matched_on.includes('national_id'));
      if (blocking.length) {
        throw new AppError(409, 'DUPLICATE_BORROWER', 'A borrower with this ID number already exists', `Open ${blocking[0]!.display_name} instead.`, [
          { path: 'national_id', message: blocking[0]!.borrower_id },
        ]);
      }
      await tx.insert(borrowers).values({
        id, tenantId: p.tenantId, branchId: body.branch_id, type: body.type, displayName, firstName: individual?.first_name ?? null,
        lastName: individual?.last_name ?? null, dateOfBirth: individual?.date_of_birth ?? null, gender: individual?.gender ?? null,
        nationalIdEnc: nationalId ? this.crypto.encrypt(new TextEncoder().encode(nationalId), idAad(p.tenantId, id)) : null,
        nationalIdBidx: idBidx, nameKey: key, phoneE164: body.phone, phoneBidx, address: body.address, ward: body.ward, district: body.district,
        province: body.province, locationLat: body.location ? String(body.location.lat) : null, locationLng: body.location ? String(body.location.lng) : null,
        preferredLanguage: body.preferred_language, source: body.source, riskFlags: matches.length ? ['possible_duplicate'] : [],
        assignedOfficerId: p.userId, createdBy: p.userId,
      });
      if (body.type === 'business' || (body.type === 'individual' && body.business)) await this.upsertBusiness(tx, p, id, body.business!);
      if (body.type === 'individual' && body.farm) await this.upsertFarm(tx, p, id, body.farm);
      if (body.type === 'group') {
        await tx.insert(borrowerGroups).values({ borrowerId: id, tenantId: p.tenantId, liability: body.liability, meetingDay: body.meeting_day, meetingLocation: body.meeting_location });
      }
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'borrower.create', entityType: 'borrower', entityId: id,
        after: { type: body.type, source: body.source, has_national_id: !!nationalId, has_phone: !!body.phone, possible_duplicates: matches.length }, meta,
      });
      return matches;
    }).catch((err: unknown) => {
      // Two officers registering the same ID at once: the unique blind index catches the second.
      if ((err as { cause?: { code?: string } }).cause?.code === '23505') {
        throw new AppError(409, 'DUPLICATE_BORROWER', 'A borrower with this ID number already exists');
      }
      throw err;
    });
    if (possible === 'replayed') return { borrower: await this.get(p, id, false, meta), possible_duplicates: [], replayed: true };
    return { borrower: await this.get(p, id, false, meta), possible_duplicates: possible };
  }

  /**
   * Loan-book import, in the caller's transaction: the borrower with this national ID (blind index), or a new individual
   * borrower (source `import`). An existing borrower is never changed. `phoneVerifiedOn`: the lender's old system had
   * verified the number. `consent`: the lender holds the borrower's signed data-processing consent on paper; recorded
   * with channel `legacy_import` for new borrowers only.
   */
  /** The borrower with this (normalised) national ID, by blind index; never decrypts. */
  async byNationalIdIn(tx: Tx, p: Principal, nationalId: string): Promise<{ id: string; displayName: string } | null> {
    const [row] = await tx.select({ id: borrowers.id, displayName: borrowers.displayName }).from(borrowers)
      .where(and(eq(borrowers.nationalIdBidx, this.crypto.blindIndex(p.tenantId, 'national_id', nationalId)), ne(borrowers.status, 'erased')));
    return row ?? null;
  }

  async importIndividualIn(tx: Tx, p: Principal, b: {
    nationalId: string; firstName: string; lastName: string; dateOfBirth: string | null; gender: 'female' | 'male' | 'other' | 'undisclosed';
    phone: string | null; phoneVerifiedOn: string | null; language: 'en' | 'sn' | 'nd'; branchId: string | null; officerId: string; consent: boolean;
  }, meta: RequestMeta): Promise<{ id: string; created: boolean; displayName: string; nationalIdMasked: string }> {
    const idBidx = this.crypto.blindIndex(p.tenantId, 'national_id', b.nationalId);
    const masked = maskNationalId(b.nationalId)!;
    const [existing] = await tx.select({ id: borrowers.id, name: borrowers.displayName }).from(borrowers)
      .where(and(eq(borrowers.nationalIdBidx, idBidx), ne(borrowers.status, 'erased')));
    if (existing) return { id: existing.id, created: false, displayName: existing.name, nationalIdMasked: masked };

    const id = newId();
    const phoneBidx = b.phone ? this.crypto.blindIndex(p.tenantId, 'phone', b.phone) : null;
    const key = nameKey(b.firstName, b.lastName);
    const displayName = `${b.firstName} ${b.lastName}`;
    const matches = await this.findDuplicates(tx, { idBidx: null, phoneBidx, nameKey: key, dob: b.dateOfBirth });
    await tx.insert(borrowers).values({
      id, tenantId: p.tenantId, branchId: b.branchId, type: 'individual', displayName, firstName: b.firstName, lastName: b.lastName, dateOfBirth: b.dateOfBirth,
      gender: b.gender, nationalIdEnc: this.crypto.encrypt(new TextEncoder().encode(b.nationalId), idAad(p.tenantId, id)), nationalIdBidx: idBidx, nameKey: key,
      phoneE164: b.phone, phoneBidx, phoneVerifiedAt: b.phone && b.phoneVerifiedOn ? new Date(`${b.phoneVerifiedOn}T12:00:00+02:00`) : null,
      preferredLanguage: b.language, source: 'import', riskFlags: matches.length ? ['possible_duplicate'] : [], assignedOfficerId: b.officerId, createdBy: p.userId,
    });
    await this.audit.record(tx, {
      tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'borrower.create', entityType: 'borrower', entityId: id,
      after: { type: 'individual', source: 'import', has_national_id: true, has_phone: !!b.phone, phone_verified_by_legacy: !!(b.phone && b.phoneVerifiedOn), possible_duplicates: matches.length }, meta,
    });
    if (b.consent) {
      await this.consents.capture(tx, p, id, { purpose: 'data_processing', granted: true, text_version: 'legacy-paper', language: b.language, channel: 'legacy_import', evidence_file_id: null }, meta);
    }
    return { id, created: true, displayName, nationalIdMasked: masked };
  }

  /** Non-PII facts other modules need about a borrower (applications). Throws 404 if missing or erased. */
  async snapshot(p: Principal, id: string): Promise<{
    id: string; displayName: string; district: string | null; kycStatus: Row['kycStatus']; branchId: string | null; status: Row['status'];
    dateOfBirth: string | null; riskFlags: string[]; phoneSharedCount: number;
  }> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const r = await this.load(tx, id);
      // How many borrowers in this tenant share this phone (by blind index, never decrypting), including this one.
      const shared = r.phoneBidx
        ? (await tx.select({ id: borrowers.id }).from(borrowers).where(and(eq(borrowers.phoneBidx, Buffer.from(r.phoneBidx)), ne(borrowers.status, 'erased')))).length
        : 0;
      return {
        id: r.id, displayName: r.displayName, district: r.district, kycStatus: r.kycStatus, branchId: r.branchId, status: r.status,
        dateOfBirth: r.dateOfBirth, riskFlags: r.riskFlags, phoneSharedCount: shared,
      };
    });
  }

  /**
   * Fraud-check signals (applications module), inside the caller's transaction. Ids only, never PII: phone matches use the
   * blind index, and the location box is about ±`nearbyDegrees` around the borrower's GPS point, captured in the last 30 days.
   */
  async fraudSignalsIn(tx: Tx, id: string, nearbyDegrees: number): Promise<{
    possibleDuplicate: boolean; phoneSharedBorrowerIds: string[]; nearbyBorrowerIds30d: string[] | null;
  }> {
    const r = await this.load(tx, id);
    const phoneSharedBorrowerIds = r.phoneBidx
      ? (await tx
          .select({ id: borrowers.id })
          .from(borrowers)
          .where(and(eq(borrowers.phoneBidx, Buffer.from(r.phoneBidx)), ne(borrowers.status, 'erased'), ne(borrowers.id, id)))).map((x) => x.id)
      : [];
    let nearbyBorrowerIds30d: string[] | null = null;
    if (r.locationLat !== null && r.locationLng !== null) {
      const lat = Number(r.locationLat);
      const lng = Number(r.locationLng);
      nearbyBorrowerIds30d = (
        await tx
          .select({ id: borrowers.id })
          .from(borrowers)
          .where(and(
            ne(borrowers.id, id), ne(borrowers.status, 'erased'), gt(borrowers.createdAt, new Date(Date.now() - 30 * 86_400_000)),
            sql`${borrowers.locationLat} BETWEEN ${String(lat - nearbyDegrees)}::numeric AND ${String(lat + nearbyDegrees)}::numeric`,
            sql`${borrowers.locationLng} BETWEEN ${String(lng - nearbyDegrees)}::numeric AND ${String(lng + nearbyDegrees)}::numeric`,
          ))
      ).map((x) => x.id);
    }
    return { possibleDuplicate: r.riskFlags.includes('possible_duplicate'), phoneSharedBorrowerIds, nearbyBorrowerIds30d };
  }

  /**
   * Compares fields read from a document with this borrower (applications module, docs/11 §3), inside the caller's
   * transaction. The stored national ID is never decrypted: the number read is compared by blind index, which also finds
   * other borrowers already registered with it. Returns results and ids only, never the values.
   */
  async documentMatchIn(tx: Tx, tenantId: string, id: string, read: { fullName: string | null; nationalId: string | null; dateOfBirth: string | null }): Promise<{
    name: FieldResult; nationalId: FieldResult; dateOfBirth: FieldResult; nationalIdOtherBorrowerIds: string[];
  }> {
    const r = await this.load(tx, id);
    const canonical = canonicalNationalId(read.nationalId);
    let nationalId: FieldResult = 'not_found';
    let nationalIdOtherBorrowerIds: string[] = [];
    if (canonical) {
      const bidx = this.crypto.blindIndex(tenantId, 'national_id', canonical);
      nationalId = r.nationalIdBidx ? (Buffer.from(r.nationalIdBidx).equals(Buffer.from(bidx)) ? 'match' : 'mismatch') : 'not_compared';
      nationalIdOtherBorrowerIds = (
        await tx.select({ id: borrowers.id }).from(borrowers).where(and(eq(borrowers.nationalIdBidx, Buffer.from(bidx)), ne(borrowers.status, 'erased'), ne(borrowers.id, id)))
      ).map((x) => x.id);
    }
    return {
      name: r.type === 'individual' ? compareNames({ firstName: r.firstName, lastName: r.lastName }, read.fullName) : 'not_compared',
      nationalId,
      dateOfBirth: compareDates(r.dateOfBirth, read.dateOfBirth),
      nationalIdOtherBorrowerIds,
    };
  }

  /** Data subject counts for the record of processing (privacy module): erased borrowers are not counted. */
  async countsIn(tx: Tx): Promise<{ total: number; active: number }> {
    const [r] = await tx
      .select({ total: sql<number>`count(*)::int`, active: sql<number>`count(*) FILTER (WHERE ${borrowers.status} = 'active')::int` })
      .from(borrowers)
      .where(ne(borrowers.status, 'erased'));
    return { total: r?.total ?? 0, active: r?.active ?? 0 };
  }

  /** Where to send the borrower an SMS (offers, OTP): the number and whether it has been verified by OTP. */
  async smsTarget(p: Principal, id: string): Promise<{ phoneE164: string | null; verified: boolean; displayName: string }> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const r = await this.load(tx, id);
      return { phoneE164: r.phoneE164, verified: r.phoneVerifiedAt !== null, displayName: r.displayName };
    });
  }

  /** The same, inside the caller's transaction: receipts sent from a gateway notification have no principal. */
  async smsContact(tx: Tx, id: string): Promise<{ phoneE164: string | null; verified: boolean; displayName: string; firstName: string; language: 'en' | 'sn' | 'nd' }> {
    const r = await this.load(tx, id);
    return {
      phoneE164: r.phoneE164, verified: r.phoneVerifiedAt !== null, displayName: r.displayName, firstName: r.firstName ?? r.displayName.split(/\s+/)[0] ?? '',
      language: r.preferredLanguage,
    };
  }

  /**
   * The borrower as a contract party, inside the caller's transaction. Reads the full national ID, so it records
   * the PII access in the same transaction (CLAUDE.md rule 7).
   */
  async contractParty(tx: Tx, p: Principal, id: string, meta?: RequestMeta): Promise<{ name: string; nationalId: string | null; address: string | null; phone: string | null }> {
    const r = await this.load(tx, id);
    const nationalId = r.nationalIdEnc ? formatNationalId(this.crypto.decrypt(r.nationalIdEnc, idAad(r.tenantId, r.id)).toString('utf8')) : null;
    await this.audit.logPiiAccess(tx, { tenantId: p.tenantId, actorId: p.userId, entityType: 'borrower', entityId: id, fields: ['national_id', 'phone', 'address'], ...(meta ? { meta } : {}) });
    return { name: r.displayName, nationalId, address: r.address, phone: r.phoneE164 };
  }

  /** Gender per borrower, for portfolio monitoring (female share) only. Never a scoring input (CLAUDE.md rule 9). */
  async gendersIn(tx: Tx, ids: string[]): Promise<Map<string, string | null>> {
    if (!ids.length) return new Map();
    const rows = await tx.select({ id: borrowers.id, gender: borrowers.gender }).from(borrowers).where(inArray(borrowers.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r.gender]));
  }

  /** The same inside the caller's transaction. */
  async namesIn(tx: Tx, ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await tx.select({ id: borrowers.id, name: borrowers.displayName }).from(borrowers).where(inArray(borrowers.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /** Display names for borrower ids (read models in other modules). */
  async names(p: Principal, ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await withTenant(this.db, p.tenantId, (tx) => tx.select({ id: borrowers.id, name: borrowers.displayName }).from(borrowers).where(inArray(borrowers.id, [...new Set(ids)])));
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /** Field-app pull: borrowers assigned to this officer with change_seq after the cursor, oldest change first. */
  async pullAssigned(p: Principal, afterSeq: bigint, limit: number): Promise<PulledBorrowerDto[]> {
    const rows = await withTenant(this.db, p.tenantId, (tx) =>
      tx
        .select()
        .from(borrowers)
        .where(and(eq(borrowers.assignedOfficerId, p.userId), gt(borrowers.changeSeq, afterSeq)))
        .orderBy(asc(borrowers.changeSeq))
        .limit(limit),
    );
    return rows.map((r) => ({ ...this.summary(r, false), change_seq: String(r.changeSeq) }));
  }

  async search(p: Principal, q: BorrowerSearchQuery): Promise<BorrowerSummaryDto[]> {
    const rows = await withTenant(this.db, p.tenantId, (tx) => {
      const filters = [ne(borrowers.status, 'erased')];
      if (q.national_id) filters.push(eq(borrowers.nationalIdBidx, this.crypto.blindIndex(p.tenantId, 'national_id', q.national_id)));
      if (q.phone) filters.push(eq(borrowers.phoneBidx, this.crypto.blindIndex(p.tenantId, 'phone', q.phone)));
      if (q.q) filters.push(sql`lower(${borrowers.displayName}) LIKE ${`%${q.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`}`);
      return tx.select().from(borrowers).where(and(...filters)).orderBy(desc(borrowers.updatedAt)).limit(q.limit);
    });
    // Lists are always masked, whatever the caller's permissions: full PII only via the audited `reveal` read.
    return rows.map((r) => this.summary(r, false));
  }

  /** `reveal` returns unmasked ID number, phone and date of birth; it needs borrower.view_pii and is audit-logged. */
  async get(p: Principal, id: string, reveal: boolean, meta: RequestMeta): Promise<BorrowerDto> {
    if (reveal && !hasPermission(p, 'borrower.view_pii')) throw new AppError(403, 'PERMISSION_DENIED', 'Permission denied', 'Viewing full ID numbers needs borrower.view_pii.');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (reveal) {
        await this.audit.logPiiAccess(tx, {
          tenantId: p.tenantId, actorId: p.userId, entityType: 'borrower', entityId: id, fields: ['national_id', 'phone', 'date_of_birth'], meta,
        });
      }
      return this.assemble(tx, row, reveal);
    });
  }

  async patch(p: Principal, id: string, body: BorrowerPatchRequest, meta: RequestMeta): Promise<BorrowerDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      const set: Partial<typeof borrowers.$inferInsert> = {};
      if (body.phone !== undefined && body.phone !== row.phoneE164) {
        // A new number is unverified until the borrower confirms an OTP on it.
        set.phoneE164 = body.phone;
        set.phoneBidx = body.phone ? this.crypto.blindIndex(p.tenantId, 'phone', body.phone) : null;
        set.phoneVerifiedAt = null;
      }
      for (const k of ['address', 'ward', 'district', 'province'] as const) if (body[k] !== undefined) set[k] = body[k];
      if (body.preferred_language) set.preferredLanguage = body.preferred_language;
      if (body.assigned_officer_id !== undefined) set.assignedOfficerId = body.assigned_officer_id;
      if (body.branch_id !== undefined) set.branchId = body.branch_id;
      if (Object.keys(set).length) await tx.update(borrowers).set(set).where(eq(borrowers.id, row.id));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'borrower.update', entityType: 'borrower', entityId: id,
        after: { fields: Object.keys(body), phone_reset: 'phoneE164' in set }, meta,
      });
    });
    return this.get(p, id, false, meta);
  }

  async setBusiness(p: Principal, id: string, body: BusinessProfile, meta: RequestMeta): Promise<BorrowerDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (row.type === 'group') throw new AppError(422, 'VALIDATION_FAILED', 'A group has no business profile');
      await this.upsertBusiness(tx, p, id, body);
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'borrower.business.update', entityType: 'borrower', entityId: id, meta });
    });
    return this.get(p, id, false, meta);
  }

  async setFarm(p: Principal, id: string, body: FarmProfile, meta: RequestMeta): Promise<BorrowerDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (row.type !== 'individual') throw new AppError(422, 'VALIDATION_FAILED', 'Farm profiles are for individual borrowers');
      await this.upsertFarm(tx, p, id, body);
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'borrower.farm.update', entityType: 'borrower', entityId: id, meta });
    });
    return this.get(p, id, false, meta);
  }

  async addGroupMember(p: Principal, groupId: string, body: GroupMemberRequest, meta: RequestMeta): Promise<BorrowerDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const group = await this.load(tx, groupId);
      if (group.type !== 'group') throw new AppError(422, 'VALIDATION_FAILED', 'Members can only be added to a group borrower');
      const member = await this.load(tx, body.member_borrower_id);
      if (member.type !== 'individual') throw new AppError(422, 'VALIDATION_FAILED', 'Group members must be individual borrowers');
      const [existing] = await tx
        .select()
        .from(groupMembers)
        .where(and(eq(groupMembers.groupBorrowerId, groupId), eq(groupMembers.memberBorrowerId, member.id)));
      if (existing) throw new AppError(409, 'VALIDATION_FAILED', `${member.displayName} is already a member`);
      await tx.insert(groupMembers).values({ tenantId: p.tenantId, groupBorrowerId: groupId, memberBorrowerId: member.id, role: body.role, joinedOn: body.joined_on });
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'group.member.add', entityType: 'borrower', entityId: groupId,
        after: { member_borrower_id: member.id, role: body.role }, meta,
      });
    });
    return this.get(p, groupId, false, meta);
  }

  async captureConsent(p: Principal, id: string, body: ConsentCaptureRequest, meta: RequestMeta, consentId?: string): Promise<BorrowerDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      await this.load(tx, id);
      await this.consents.capture(tx, p, id, body, meta, consentId);
    });
    return this.get(p, id, false, meta);
  }

  async revokeConsent(p: Principal, id: string, consentId: string, meta: RequestMeta): Promise<BorrowerDto> {
    await this.consents.revoke(p, id, consentId, meta);
    return this.get(p, id, false, meta);
  }

  /** Sends a 6-digit code to the borrower's phone. Only the code's HMAC is stored. */
  async startPhoneVerification(p: Principal, id: string, meta: RequestMeta): Promise<{ expires_at: string }> {
    const { phone, code } = await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (!row.phoneE164 || !row.phoneBidx) throw new AppError(422, 'PHONE_MISSING', 'Add a phone number first');
      if (row.phoneVerifiedAt) throw new AppError(409, 'VALIDATION_FAILED', 'This phone number is already verified');
      // docs/07 §1: OTP endpoints 5 per 15 minutes per phone. Checked before anything is stored.
      const wait = await this.limiter.hit(`otp:phone:${Buffer.from(row.phoneBidx).toString('hex')}`, 5, 15 * 60_000);
      if (wait > 0) throw new AppError(429, 'RATE_LIMITED', 'Too many codes sent to this number', `Try again in ${Math.ceil(wait / 60)} minute(s).`, undefined, { 'Retry-After': String(wait) });
      const vid = newId();
      const c = String(randomInt(0, 1_000_000)).padStart(6, '0');
      await tx.insert(phoneVerifications).values({
        id: vid, tenantId: p.tenantId, borrowerId: id, phoneBidx: row.phoneBidx, codeHash: this.otpHash(p.tenantId, vid, c),
        expiresAt: new Date(Date.now() + OTP_TTL_MS), createdBy: p.userId,
      });
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'phone.verify.start', entityType: 'borrower', entityId: id, meta });
      return { phone: row.phoneE164, code: c };
    });
    // TODO(i18n): Shona and Ndebele texts, chosen by preferred_language.
    await this.sms.send(phone, `LendGrid: your verification code is ${code}. It expires in 10 minutes. Do not share it.`);
    return { expires_at: new Date(Date.now() + OTP_TTL_MS).toISOString() };
  }

  async confirmPhoneVerification(p: Principal, id: string, code: string, meta: RequestMeta): Promise<BorrowerDto> {
    const outcome = await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (!row.phoneBidx) throw new AppError(422, 'PHONE_MISSING', 'Add a phone number first');
      const [v] = await tx
        .select()
        .from(phoneVerifications)
        .where(and(eq(phoneVerifications.borrowerId, id), isNull(phoneVerifications.verifiedAt), gt(phoneVerifications.expiresAt, new Date())))
        .orderBy(desc(phoneVerifications.createdAt))
        .limit(1)
        .for('update');
      // A code sent to an earlier number does not verify the current one.
      if (!v || !CryptoService.equal(v.phoneBidx, row.phoneBidx)) return 'expired' as const;
      if (v.attempts >= OTP_MAX_ATTEMPTS) return 'expired' as const;
      if (!CryptoService.equal(v.codeHash, this.otpHash(p.tenantId, v.id, code))) {
        await tx.update(phoneVerifications).set({ attempts: v.attempts + 1 }).where(eq(phoneVerifications.id, v.id));
        return 'invalid' as const;
      }
      const now = new Date();
      await tx.update(phoneVerifications).set({ verifiedAt: now }).where(eq(phoneVerifications.id, v.id));
      await tx.update(borrowers).set({ phoneVerifiedAt: now }).where(eq(borrowers.id, id));
      await tx.insert(kycChecks).values({ id: newId(), tenantId: p.tenantId, borrowerId: id, provider: 'manual', checkType: 'phone_otp', result: 'pass', performedBy: p.userId });
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'phone.verify.confirm', entityType: 'borrower', entityId: id, meta });
      return 'ok' as const;
    });
    if (outcome === 'expired') throw new AppError(410, 'OTP_EXPIRED', 'This code has expired or was used up', 'Send a new code.');
    if (outcome === 'invalid') throw new AppError(422, 'OTP_INVALID', 'Incorrect code', 'Check the code the borrower received and try again.');
    return this.get(p, id, false, meta);
  }

  /**
   * Records a manual KYC check and updates kyc_status. Maker ≠ checker (CLAUDE.md rule 7): whoever onboarded the
   * borrower cannot pass their own ID document check.
   */
  async recordKyc(p: Principal, id: string, body: KycCheckRequest, meta: RequestMeta): Promise<BorrowerDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (body.check_type === 'document' && body.result === 'pass' && row.createdBy === p.userId) {
        throw new AppError(403, 'MAKER_CHECKER', 'You onboarded this borrower', 'Another staff member must verify their ID document.');
      }
      await tx.insert(kycChecks).values({
        id: newId(), tenantId: p.tenantId, borrowerId: id, provider: 'manual', checkType: body.check_type, result: body.result, notes: body.notes, performedBy: p.userId,
      });
      const kycStatus = body.result === 'fail' ? 'failed' : body.result === 'review' ? 'manual_review' : body.check_type === 'document' ? 'verified' : row.kycStatus;
      if (kycStatus !== row.kycStatus) await tx.update(borrowers).set({ kycStatus }).where(eq(borrowers.id, id));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'kyc.check', entityType: 'borrower', entityId: id,
        after: { check_type: body.check_type, result: body.result, kyc_status: kycStatus }, meta,
      });
    });
    return this.get(p, id, false, meta);
  }

  /** Exact ID-number and phone matches via blind index, plus same name key and date of birth. */
  private async findDuplicates(
    tx: Tx,
    k: { idBidx: Buffer | null; phoneBidx: Buffer | null; nameKey: string | null; dob: string | null },
  ): Promise<DuplicateMatchDto[]> {
    const ors = [
      k.idBidx ? eq(borrowers.nationalIdBidx, k.idBidx) : undefined,
      k.phoneBidx ? eq(borrowers.phoneBidx, k.phoneBidx) : undefined,
      k.nameKey && k.dob ? and(eq(borrowers.nameKey, k.nameKey), eq(borrowers.dateOfBirth, k.dob)) : undefined,
    ].filter((x) => x !== undefined);
    if (!ors.length) return [];
    const rows = await tx
      .select({ id: borrowers.id, name: borrowers.displayName, idBidx: borrowers.nationalIdBidx, phoneBidx: borrowers.phoneBidx, nameKey: borrowers.nameKey, dob: borrowers.dateOfBirth })
      .from(borrowers)
      .where(and(ne(borrowers.status, 'erased'), or(...ors)))
      .limit(10);
    const same = (a: Uint8Array | null, b: Buffer | null) => !!a && !!b && CryptoService.equal(a, b);
    return rows.map((r) => ({
      borrower_id: r.id,
      display_name: r.name,
      matched_on: [
        ...(same(r.idBidx, k.idBidx) ? (['national_id'] as const) : []),
        ...(same(r.phoneBidx, k.phoneBidx) ? (['phone'] as const) : []),
        ...(k.nameKey && r.nameKey === k.nameKey && r.dob === k.dob ? (['name_and_dob'] as const) : []),
      ],
    }));
  }

  private async upsertBusiness(tx: Tx, p: Principal, borrowerId: string, b: BusinessProfile): Promise<void> {
    const minor = (d: string | null) => (d === null ? null : parse(d, b.currency).amountMinor);
    const values = {
      name: b.name, sector: b.sector, registrationStatus: b.registration_status, registrationNo: b.registration_no, startedOn: b.started_on,
      premises: b.premises, employees: b.employees, currency: b.currency, declaredMonthlySalesMinor: minor(b.declared_monthly_sales),
      verifiedDailySalesMinor: minor(b.verified_daily_sales), verifiedStockValueMinor: minor(b.verified_stock_value),
      locationLat: b.location ? String(b.location.lat) : null, locationLng: b.location ? String(b.location.lng) : null, updatedAt: new Date(),
    };
    await tx
      .insert(businesses)
      .values({ id: newId(), tenantId: p.tenantId, borrowerId, ...values })
      .onConflictDoUpdate({ target: [businesses.tenantId, businesses.borrowerId], set: values });
  }

  private async upsertFarm(tx: Tx, p: Principal, borrowerId: string, f: FarmProfile): Promise<void> {
    const values = {
      hectares: f.hectares, tenure: f.tenure, irrigation: f.irrigation, crops: f.crops, offtakerName: f.offtaker_name,
      offtakerContractRef: f.offtaker_contract_ref, updatedAt: new Date(),
    };
    await tx
      .insert(farms)
      .values({ id: newId(), tenantId: p.tenantId, borrowerId, ...values })
      .onConflictDoUpdate({ target: [farms.tenantId, farms.borrowerId], set: values });
  }

  private otpHash(tenantId: string, verificationId: string, code: string): Buffer {
    return this.crypto.blindIndex(tenantId, 'otp', `${verificationId}:${code}`);
  }

  private async load(tx: Tx, id: string): Promise<Row> {
    const [row] = await tx.select().from(borrowers).where(eq(borrowers.id, id));
    if (!row || row.status === 'erased') throw notFound();
    return row;
  }

  private summary(r: Row, showPii: boolean): BorrowerSummaryDto {
    return {
      id: r.id, type: r.type, display_name: r.displayName, phone: showPii ? r.phoneE164 : maskPhone(r.phoneE164), phone_verified: r.phoneVerifiedAt !== null,
      kyc_status: r.kycStatus, risk_flags: r.riskFlags, district: r.district, created_at: r.createdAt.toISOString(),
    };
  }

  private async assemble(tx: Tx, r: Row, reveal: boolean): Promise<BorrowerDto> {
    const nationalId = r.nationalIdEnc ? this.crypto.decrypt(r.nationalIdEnc, idAad(r.tenantId, r.id)).toString('utf8') : null;
    const [biz] = await tx.select().from(businesses).where(eq(businesses.borrowerId, r.id));
    const [farm] = await tx.select().from(farms).where(eq(farms.borrowerId, r.id));
    const [group] = r.type === 'group' ? await tx.select().from(borrowerGroups).where(eq(borrowerGroups.borrowerId, r.id)) : [];
    const members = group
      ? await tx
          .select({ id: borrowers.id, name: borrowers.displayName, role: groupMembers.role, joinedOn: groupMembers.joinedOn })
          .from(groupMembers)
          .innerJoin(borrowers, eq(borrowers.id, groupMembers.memberBorrowerId))
          .where(and(eq(groupMembers.groupBorrowerId, r.id), isNull(groupMembers.leftOn)))
      : [];
    const checks = await tx.select().from(kycChecks).where(eq(kycChecks.borrowerId, r.id)).orderBy(desc(kycChecks.performedAt));
    const fileRows = await this.files.listFor(tx, 'borrower', r.id);
    const names = await userNames(tx, [r.assignedOfficerId, ...checks.map((c) => c.performedBy)]);
    return {
      ...this.summary(r, reveal),
      first_name: r.firstName,
      last_name: r.lastName,
      date_of_birth: reveal ? r.dateOfBirth : r.dateOfBirth ? `${r.dateOfBirth.slice(0, 4)}-**-**` : null,
      gender: r.gender,
      national_id: nationalId ? (reveal ? formatNationalId(nationalId) : maskNationalId(nationalId)) : null,
      pii_visible: reveal,
      branch_id: r.branchId,
      address: r.address,
      ward: r.ward,
      province: r.province,
      location: r.locationLat && r.locationLng ? { lat: Number(r.locationLat), lng: Number(r.locationLng) } : null,
      preferred_language: r.preferredLanguage,
      assigned_officer: r.assignedOfficerId ? { id: r.assignedOfficerId, name: names.get(r.assignedOfficerId) ?? '' } : null,
      source: r.source,
      status: r.status,
      business: biz
        ? {
            name: biz.name, sector: biz.sector, registration_status: biz.registrationStatus, registration_no: biz.registrationNo, started_on: biz.startedOn,
            premises: biz.premises, employees: biz.employees, currency: (biz.currency ?? 'USD') as 'USD' | 'ZWG',
            declared_monthly_sales: dec(biz.declaredMonthlySalesMinor, biz.currency), verified_daily_sales: dec(biz.verifiedDailySalesMinor, biz.currency),
            verified_stock_value: dec(biz.verifiedStockValueMinor, biz.currency),
            location: biz.locationLat && biz.locationLng ? { lat: Number(biz.locationLat), lng: Number(biz.locationLng) } : null,
          }
        : null,
      farm: farm
        ? { hectares: farm.hectares, tenure: farm.tenure, irrigation: farm.irrigation, crops: farm.crops, offtaker_name: farm.offtakerName, offtaker_contract_ref: farm.offtakerContractRef }
        : null,
      group: group
        ? {
            liability: group.liability, meeting_day: group.meetingDay, meeting_location: group.meetingLocation,
            members: members.map((m) => ({ borrower_id: m.id, display_name: m.name, role: m.role, joined_on: m.joinedOn })),
          }
        : null,
      consents: await this.consents.list(tx, r.id),
      files: fileRows.map((f) => {
        const d = fileDto(f);
        return { id: d.id, kind: d.kind, mime: d.mime, size_bytes: d.size_bytes, status: d.status, scan_status: d.scan_status, created_at: d.created_at };
      }),
      kyc_checks: checks.map((c) => ({
        id: c.id, check_type: c.checkType, result: c.result, provider: c.provider, notes: c.notes,
        performed_by: c.performedBy ? (names.get(c.performedBy) ?? null) : null, performed_at: c.performedAt.toISOString(),
      })),
      updated_at: r.updatedAt.toISOString(),
    };
  }
}
