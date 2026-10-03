import { z } from 'zod';
import { BusinessDate, Decimal } from './products.js';

/**
 * Zimbabwe mobile number in any common form (0771 234 567, 263771234567, +263 77 123 4567) → E.164.
 * Mobile prefixes are 71 (NetOne), 73 (Telecel), 77/78 (Econet).
 */
export const ZimMobile = z
  .string()
  .trim()
  .transform((s) => s.replace(/[\s().-]/g, ''))
  .transform((s) => (s.startsWith('+') ? s : s.startsWith('263') ? `+${s}` : s.startsWith('0') ? `+263${s.slice(1)}` : s))
  .pipe(z.string().regex(/^\+2637[1378]\d{7}$/, 'Enter a Zimbabwe mobile number, e.g. 0771 234 567'));

/** Zimbabwe national ID, e.g. 63-123456 A 78 or 63-1234567-A-78 → canonical 631234567A78. */
export const NationalId = z
  .string()
  .trim()
  .toUpperCase()
  .transform((s) => s.replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^\d{2}\d{6,7}[A-Z]\d{2}$/, 'Enter the ID number as printed, e.g. 63-123456 A 78'));

const Name = (label: string) => z.string().trim().min(1, `Enter the ${label}`).max(80);
const Lat = z.number().min(-90).max(90);
const Lng = z.number().min(-180).max(180);

const Common = {
  branch_id: z.uuid().nullable().default(null),
  phone: ZimMobile.nullable().default(null),
  address: z.string().trim().max(200).nullable().default(null),
  ward: z.string().trim().max(60).nullable().default(null),
  district: z.string().trim().max(60).nullable().default(null),
  province: z.string().trim().max(60).nullable().default(null),
  location: z.object({ lat: Lat, lng: Lng }).nullable().default(null),
  preferred_language: z.enum(['en', 'sn', 'nd']).default('en'),
  source: z.enum(['field', 'branch', 'api', 'import']).default('branch'),
};

export const BusinessSector = z.enum([
  'retail_food', 'retail_clothing', 'retail_hardware', 'retail_general', 'services_salon', 'services_repair', 'food_vending', 'transport',
  'manufacturing_small', 'agri_trading', 'other',
]);

export const BusinessProfile = z.object({
  name: z.string().trim().max(120).nullable().default(null),
  sector: BusinessSector,
  registration_status: z.enum(['unregistered', 'council_licence', 'registered_company']).nullable().default(null),
  registration_no: z.string().trim().max(40).nullable().default(null),
  started_on: BusinessDate.nullable().default(null),
  premises: z.enum(['market_stall', 'home', 'shop_rented', 'shop_owned', 'mobile', 'other']).nullable().default(null),
  employees: z.number().int().min(0).max(10_000).nullable().default(null),
  currency: z.enum(['USD', 'ZWG']).default('USD'),
  declared_monthly_sales: Decimal.nullable().default(null),
  verified_daily_sales: Decimal.nullable().default(null),
  verified_stock_value: Decimal.nullable().default(null),
  location: z.object({ lat: Lat, lng: Lng }).nullable().default(null),
});
export type BusinessProfile = z.infer<typeof BusinessProfile>;

export const FarmProfile = z.object({
  hectares: z.string().regex(/^\d{1,6}(\.\d{1,2})?$/, 'Hectares like 1.5').nullable().default(null),
  tenure: z.enum(['communal', 'a1', 'a2', 'leased', 'other']).nullable().default(null),
  irrigation: z.boolean().nullable().default(null),
  crops: z.array(z.object({ crop: z.string().trim().min(1).max(40), ha: z.number().min(0).max(10_000), season: z.string().regex(/^\d{4}\/\d{2}$/, 'Season like 2026/27') })).max(10).default([]),
  offtaker_name: z.string().trim().max(120).nullable().default(null),
  offtaker_contract_ref: z.string().trim().max(60).nullable().default(null),
});
export type FarmProfile = z.infer<typeof FarmProfile>;

export const BorrowerCreateRequest = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('individual'),
    first_name: Name('first name'),
    last_name: Name('surname'),
    date_of_birth: BusinessDate,
    /** For fairness monitoring only; never used in scoring. */
    gender: z.enum(['female', 'male', 'other', 'undisclosed']).default('undisclosed'),
    national_id: NationalId.nullable().default(null),
    business: BusinessProfile.nullable().default(null),
    farm: FarmProfile.nullable().default(null),
    ...Common,
  }),
  z.object({
    type: z.literal('business'),
    business_name: z.string().trim().min(1, 'Enter the business name').max(160),
    business: BusinessProfile,
    ...Common,
  }),
  z.object({
    type: z.literal('group'),
    group_name: z.string().trim().min(1, 'Enter the group name').max(160),
    liability: z.enum(['joint', 'individual_with_guarantee']),
    meeting_day: z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']).nullable().default(null),
    meeting_location: z.string().trim().max(120).nullable().default(null),
    ...Common,
  }),
]);
export type BorrowerCreateRequest = z.infer<typeof BorrowerCreateRequest>;

/** Contact and address changes. Identity fields (name, DOB, ID number) change through a KYC correction, not here. */
export const BorrowerPatchRequest = z
  .object({
    phone: ZimMobile.nullable(),
    address: z.string().trim().max(200).nullable(),
    ward: z.string().trim().max(60).nullable(),
    district: z.string().trim().max(60).nullable(),
    province: z.string().trim().max(60).nullable(),
    preferred_language: z.enum(['en', 'sn', 'nd']),
    assigned_officer_id: z.uuid().nullable(),
    branch_id: z.uuid().nullable(),
  })
  .partial()
  .strict()
  .refine((p) => Object.keys(p).length > 0, 'Nothing to change');
export type BorrowerPatchRequest = z.infer<typeof BorrowerPatchRequest>;

export const BorrowerSearchQuery = z.object({
  q: z.string().trim().min(2).max(80).optional(),
  phone: ZimMobile.optional(),
  national_id: NationalId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type BorrowerSearchQuery = z.infer<typeof BorrowerSearchQuery>;

export const ConsentPurpose = z.enum(['data_processing', 'credit_bureau_check', 'statement_analysis', 'marketing', 'credit_bureau_reporting']);
export type ConsentPurpose = z.infer<typeof ConsentPurpose>;

export const ConsentCaptureRequest = z.object({
  purpose: ConsentPurpose,
  granted: z.boolean(),
  text_version: z.string().trim().min(1).max(64),
  language: z.enum(['en', 'sn', 'nd']),
  channel: z.enum(['field_app', 'branch', 'ussd', 'whatsapp', 'web']),
  /** Signature image or recording of the read-out consent text (a file uploaded for this borrower). */
  evidence_file_id: z.uuid().nullable().default(null),
});
export type ConsentCaptureRequest = z.infer<typeof ConsentCaptureRequest>;

export const PhoneVerifyConfirmRequest = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') });

export const KycCheckRequest = z.object({
  check_type: z.enum(['document', 'liveness', 'face_match', 'sanctions_pep']),
  result: z.enum(['pass', 'fail', 'review']),
  notes: z.string().trim().max(1000).default(''),
});
export type KycCheckRequest = z.infer<typeof KycCheckRequest>;

export const GroupMemberRequest = z.object({
  member_borrower_id: z.uuid(),
  role: z.enum(['chair', 'secretary', 'treasurer', 'member']).default('member'),
  joined_on: BusinessDate,
});
export type GroupMemberRequest = z.infer<typeof GroupMemberRequest>;

export interface DuplicateMatchDto {
  borrower_id: string;
  display_name: string;
  /** What matched; national_id matches block creation, the others are warnings. */
  matched_on: ('national_id' | 'phone' | 'name_and_dob')[];
}

export interface ConsentDto {
  id: string;
  purpose: ConsentPurpose;
  granted: boolean;
  text_version: string;
  language: 'en' | 'sn' | 'nd';
  channel: string;
  evidence_file_id: string | null;
  captured_by: string;
  captured_at: string;
  revoked_at: string | null;
  /** True when this is the latest record for its purpose, it grants, and it is not revoked. */
  active: boolean;
}

export interface FileSummaryDto {
  id: string;
  kind: string;
  mime: string;
  size_bytes: number;
  status: 'pending_upload' | 'uploaded' | 'rejected';
  scan_status: 'pending' | 'clean' | 'infected' | 'error' | 'not_scanned';
  created_at: string;
}

export interface BorrowerSummaryDto {
  id: string;
  type: 'individual' | 'business' | 'group';
  display_name: string;
  /** Masked unless the caller has borrower.view_pii, e.g. "+263 77 *** **67". */
  phone: string | null;
  phone_verified: boolean;
  kyc_status: 'pending' | 'verified' | 'failed' | 'manual_review';
  risk_flags: string[];
  district: string | null;
  created_at: string;
}

export interface BorrowerDto extends BorrowerSummaryDto {
  first_name: string | null;
  last_name: string | null;
  date_of_birth: string | null;
  gender: string | null;
  /** Masked ("63-******-A-78" shape) unless the caller has borrower.view_pii; every full read is audit-logged. */
  national_id: string | null;
  pii_visible: boolean;
  branch_id: string | null;
  address: string | null;
  ward: string | null;
  province: string | null;
  location: { lat: number; lng: number } | null;
  preferred_language: 'en' | 'sn' | 'nd';
  assigned_officer: { id: string; name: string } | null;
  source: string;
  status: string;
  business: (Omit<BusinessProfile, 'declared_monthly_sales' | 'verified_daily_sales' | 'verified_stock_value'> & {
    declared_monthly_sales: string | null;
    verified_daily_sales: string | null;
    verified_stock_value: string | null;
  }) | null;
  farm: FarmProfile | null;
  group: { liability: string; meeting_day: string | null; meeting_location: string | null; members: { borrower_id: string; display_name: string; role: string; joined_on: string }[] } | null;
  consents: ConsentDto[];
  files: FileSummaryDto[];
  kyc_checks: { id: string; check_type: string; result: string; provider: string; notes: string; performed_by: string | null; performed_at: string }[];
  updated_at: string;
}

export interface BorrowerCreatedDto {
  borrower: BorrowerDto;
  /** Phone or name+DOB matches that did not block creation; the borrower is flagged `possible_duplicate`. */
  possible_duplicates: DuplicateMatchDto[];
}
