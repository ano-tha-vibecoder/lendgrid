/**
 * Drizzle mapping of migrations/0005_borrowers_kyc.sql (the SQL is the source of truth: RLS, grants,
 * the change_seq trigger, the unique national-ID blind index).
 */
import { bigint, boolean, char, date, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { bytea } from './identity.js';

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const BORROWER_TYPES = ['individual', 'business', 'group'] as const;
export const CONSENT_PURPOSES = ['data_processing', 'credit_bureau_check', 'statement_analysis', 'marketing', 'credit_bureau_reporting'] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];
/** `legacy_import`: consent the lender held on paper, carried over by the loan-book import (never from a client). */
export const CONSENT_CHANNELS = ['field_app', 'branch', 'ussd', 'whatsapp', 'web', 'legacy_import'] as const;
export type ConsentChannel = (typeof CONSENT_CHANNELS)[number];
export const FILE_KINDS = [
  'id_front', 'id_back', 'selfie', 'proof_of_residence', 'stall_photo', 'farm_photo', 'statement', 'contract', 'signature', 'consent_recording', 'other', 'export', 'payslip',
] as const;
export const FILE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'audio/mpeg', 'audio/mp4', 'text/csv'] as const;
export const FILE_OWNER_TYPES = ['borrower', 'application', 'loan', 'kyc', 'statement', 'consent', 'export'] as const;

export const borrowers = pgTable('borrowers', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  branchId: uuid('branch_id'),
  type: text('type', { enum: BORROWER_TYPES }).notNull(),
  displayName: text('display_name').notNull(),
  firstName: text('first_name'),
  lastName: text('last_name'),
  dateOfBirth: date('date_of_birth', { mode: 'string' }),
  gender: text('gender', { enum: ['female', 'male', 'other', 'undisclosed'] }),
  nationalIdEnc: bytea('national_id_enc'),
  nationalIdBidx: bytea('national_id_bidx'),
  nameKey: text('name_key'),
  phoneE164: text('phone_e164'),
  phoneBidx: bytea('phone_bidx'),
  phoneVerifiedAt: ts('phone_verified_at'),
  address: text('address'),
  ward: text('ward'),
  district: text('district'),
  province: text('province'),
  locationLat: numeric('location_lat', { precision: 9, scale: 6 }),
  locationLng: numeric('location_lng', { precision: 9, scale: 6 }),
  preferredLanguage: text('preferred_language', { enum: ['en', 'sn', 'nd'] }).notNull().default('en'),
  kycStatus: text('kyc_status', { enum: ['pending', 'verified', 'failed', 'manual_review'] }).notNull().default('pending'),
  riskFlags: text('risk_flags').array().notNull().default([]),
  assignedOfficerId: uuid('assigned_officer_id'),
  source: text('source', { enum: ['field', 'branch', 'api', 'import'] }).notNull().default('branch'),
  status: text('status', { enum: ['active', 'blacklisted_internal', 'deceased', 'erased'] }).notNull().default('active'),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  changeSeq: bigint('change_seq', { mode: 'bigint' }),
});

export const businesses = pgTable('businesses', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  name: text('name'),
  sector: text('sector', {
    enum: ['retail_food', 'retail_clothing', 'retail_hardware', 'retail_general', 'services_salon', 'services_repair', 'food_vending', 'transport', 'manufacturing_small', 'agri_trading', 'other'],
  }).notNull(),
  registrationStatus: text('registration_status', { enum: ['unregistered', 'council_licence', 'registered_company'] }),
  registrationNo: text('registration_no'),
  startedOn: date('started_on', { mode: 'string' }),
  premises: text('premises', { enum: ['market_stall', 'home', 'shop_rented', 'shop_owned', 'mobile', 'other'] }),
  employees: integer('employees'),
  declaredMonthlySalesMinor: bigint('declared_monthly_sales_minor', { mode: 'bigint' }),
  verifiedDailySalesMinor: bigint('verified_daily_sales_minor', { mode: 'bigint' }),
  verifiedStockValueMinor: bigint('verified_stock_value_minor', { mode: 'bigint' }),
  currency: char('currency', { length: 3 }),
  locationLat: numeric('location_lat', { precision: 9, scale: 6 }),
  locationLng: numeric('location_lng', { precision: 9, scale: 6 }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export interface FarmCrop {
  crop: string;
  ha: number;
  season: string;
}
export interface FarmSeason {
  season: string;
  crop: string;
  yield_kg: number;
  sold_value_minor: string;
  currency: string;
}

export const farms = pgTable('farms', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  hectares: numeric('hectares', { precision: 8, scale: 2 }),
  tenure: text('tenure', { enum: ['communal', 'a1', 'a2', 'leased', 'other'] }),
  irrigation: boolean('irrigation'),
  crops: jsonb('crops').$type<FarmCrop[]>().notNull().default([]),
  offtakerName: text('offtaker_name'),
  offtakerContractRef: text('offtaker_contract_ref'),
  history: jsonb('history').$type<FarmSeason[]>().notNull().default([]),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const borrowerGroups = pgTable('borrower_groups', {
  borrowerId: uuid('borrower_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  meetingDay: text('meeting_day', { enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] }),
  meetingLocation: text('meeting_location'),
  liability: text('liability', { enum: ['joint', 'individual_with_guarantee'] }).notNull(),
});

export const groupMembers = pgTable(
  'group_members',
  {
    tenantId: uuid('tenant_id').notNull(),
    groupBorrowerId: uuid('group_borrower_id').notNull(),
    memberBorrowerId: uuid('member_borrower_id').notNull(),
    role: text('role', { enum: ['chair', 'secretary', 'treasurer', 'member'] }).notNull().default('member'),
    joinedOn: date('joined_on', { mode: 'string' }).notNull(),
    leftOn: date('left_on', { mode: 'string' }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.groupBorrowerId, t.memberBorrowerId] })],
);

export const consents = pgTable('consents', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  purpose: text('purpose', { enum: CONSENT_PURPOSES }).notNull(),
  granted: boolean('granted').notNull(),
  textVersion: text('text_version').notNull(),
  language: text('language', { enum: ['en', 'sn', 'nd'] }).notNull(),
  channel: text('channel', { enum: CONSENT_CHANNELS }).notNull(),
  evidenceFileId: uuid('evidence_file_id'),
  capturedBy: uuid('captured_by').notNull(),
  capturedAt: ts('captured_at').notNull().defaultNow(),
  revokedAt: ts('revoked_at'),
  revokedBy: uuid('revoked_by'),
});

export const files = pgTable('files', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  ownerType: text('owner_type', { enum: FILE_OWNER_TYPES }).notNull(),
  ownerId: uuid('owner_id').notNull(),
  kind: text('kind', { enum: FILE_KINDS }).notNull(),
  storageKey: text('storage_key').notNull(),
  mime: text('mime', { enum: FILE_MIMES }).notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: bytea('sha256').notNull(),
  status: text('status', { enum: ['pending_upload', 'uploaded', 'rejected'] }).notNull().default('pending_upload'),
  scanStatus: text('scan_status', { enum: ['pending', 'clean', 'infected', 'error', 'not_scanned'] }).notNull().default('pending'),
  rejectReason: text('reject_reason'),
  gpsLat: numeric('gps_lat', { precision: 9, scale: 6 }),
  gpsLng: numeric('gps_lng', { precision: 9, scale: 6 }),
  capturedAt: ts('captured_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  uploadedAt: ts('uploaded_at'),
});

export const phoneVerifications = pgTable('phone_verifications', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  phoneBidx: bytea('phone_bidx').notNull(),
  codeHash: bytea('code_hash').notNull(),
  attempts: integer('attempts').notNull().default(0),
  expiresAt: ts('expires_at').notNull(),
  verifiedAt: ts('verified_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const kycChecks = pgTable('kyc_checks', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  provider: text('provider', { enum: ['manual', 'smileid'] }).notNull(),
  checkType: text('check_type', { enum: ['document', 'liveness', 'face_match', 'phone_otp', 'sanctions_pep'] }).notNull(),
  result: text('result', { enum: ['pass', 'fail', 'review', 'error'] }).notNull(),
  score: numeric('score'),
  providerRef: text('provider_ref'),
  notes: text('notes').notNull().default(''),
  rawResponseFileId: uuid('raw_response_file_id'),
  performedBy: uuid('performed_by'),
  performedAt: ts('performed_at').notNull().defaultNow(),
});
