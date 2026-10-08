import { CollectionActionRequest, PromiseToPayRequest, type CaseSummaryDto } from './collections.js';
import { z } from 'zod';
import { ApplicationCreateRequest } from './applications.js';
import { BorrowerCreateRequest, BusinessProfile, ConsentCaptureRequest, FarmProfile, type BorrowerSummaryDto } from './borrowers.js';
import type { ProductDto } from './products.js';

/** Client-generated ids are UUIDv7 (time-ordered), so the server never remaps ids (docs/03 §7). */
export const ClientId = z.uuid({ version: 'v7', error: 'Expected a client-generated UUIDv7' });

export const DeviceRegisterRequest = z.object({
  device_id: ClientId,
  platform: z.enum(['android', 'ios', 'web']),
  app_version: z.string().trim().min(1).max(32),
  name: z.string().trim().max(80).nullable().default(null),
});
export type DeviceRegisterRequest = z.infer<typeof DeviceRegisterRequest>;

export interface DeviceDto {
  id: string;
  user: { id: string; name: string };
  platform: string | null;
  app_version: string | null;
  name: string | null;
  last_sync_at: string | null;
  wipe_requested: boolean;
  revoked_at: string | null;
  created_at: string;
}

/**
 * Offline mutation payloads. Every create carries its own client id, which makes re-applying a
 * mutation harmless even if the server crashed between applying it and recording it.
 */
export const MutationPayloads = {
  'borrower.create': z.intersection(z.object({ id: ClientId }), BorrowerCreateRequest),
  'business.upsert': z.object({ borrower_id: z.uuid(), business: BusinessProfile }),
  'farm.upsert': z.object({ borrower_id: z.uuid(), farm: FarmProfile }),
  'consent.capture': z.object({ id: ClientId, borrower_id: z.uuid(), consent: ConsentCaptureRequest }),
  'application.create': z.intersection(z.object({ id: ClientId }), ApplicationCreateRequest),
  'application.submit': z.object({ application_id: z.uuid() }),
  // Collections in the field (S10). Not money operations: payments are never taken offline.
  'collection_action.create': z.object({ id: ClientId, case_id: z.uuid(), action: CollectionActionRequest }),
  'ptp.create': z.object({ id: ClientId, case_id: z.uuid(), promise: PromiseToPayRequest }),
} as const;
export type MutationType = keyof typeof MutationPayloads;
export const MUTATION_TYPES = Object.keys(MutationPayloads) as MutationType[];

export const SyncMutation = z.object({
  mutation_id: ClientId,
  type: z.string().min(1).max(60),
  payload: z.unknown(),
  client_ts: z.iso.datetime(),
});
export type SyncMutation = z.infer<typeof SyncMutation>;

export const SyncPushRequest = z.object({
  device_id: z.uuid(),
  batch_id: ClientId,
  /** Applied in order; a mutation that depends on a rejected one is rejected too. */
  mutations: z.array(SyncMutation).min(1).max(100),
});
export type SyncPushRequest = z.infer<typeof SyncPushRequest>;

export interface SyncResult {
  mutation_id: string;
  /**
   * applied: done now. duplicate: done by an earlier push (same result returned).
   * rejected: will never apply; show the officer the error. retry: transient, push again later.
   */
  status: 'applied' | 'duplicate' | 'rejected' | 'retry';
  error?: { code: string; message: string; errors?: { path: string; message: string }[] };
  server_ids?: Record<string, string>;
}

export interface SyncPushResponse {
  results: SyncResult[];
}

export const SyncPullQuery = z.object({
  device_id: z.uuid(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type SyncPullQuery = z.infer<typeof SyncPullQuery>;

export interface PulledBorrowerDto extends BorrowerSummaryDto {
  change_seq: string;
}

export interface SyncPullResponse {
  changes: {
    /** Full list of live products when it changed since the cursor; null when unchanged. */
    products: ProductDto[] | null;
    /** Borrowers assigned to this officer, changed since the cursor (masked, like every list). */
    borrowers: PulledBorrowerDto[];
    /** This officer's open collection cases, in priority order (the whole list each pull; it is short). */
    worklist?: CaseSummaryDto[]; // optional: absent from servers before S10
  };
  next_cursor: string;
  /** More borrower changes are waiting: pull again with next_cursor. */
  has_more: boolean;
  /** The device must erase its local data and sign out, then call POST /devices/{id}/wipe-confirm. */
  wipe: boolean;
}
