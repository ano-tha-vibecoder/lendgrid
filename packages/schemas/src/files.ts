import { z } from 'zod';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export const FileKind = z.enum([
  'id_front', 'id_back', 'selfie', 'proof_of_residence', 'stall_photo', 'farm_photo', 'statement', 'contract', 'signature', 'consent_recording', 'other', 'payslip',
]);
export const FileMime = z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'audio/mpeg', 'audio/mp4']);

export const PresignRequest = z.object({
  owner_type: z.enum(['borrower']),
  owner_id: z.uuid(),
  kind: FileKind,
  mime: FileMime,
  size: z.number().int().min(1).max(MAX_FILE_BYTES, 'Files can be up to 20 MB'),
  /** Hex SHA-256 of the exact bytes to be uploaded; storage refuses anything else. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters'),
  gps: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).nullable().default(null),
  captured_at: z.iso.datetime().nullable().default(null),
});
export type PresignRequest = z.infer<typeof PresignRequest>;

export interface PresignResponse {
  file_id: string;
  /** PUT the bytes here with exactly these headers. Valid for 5 minutes. */
  upload_url: string;
  headers: Record<string, string>;
  expires_at: string;
}

export interface FileDto {
  id: string;
  owner_type: string;
  owner_id: string;
  kind: string;
  mime: string;
  size_bytes: number;
  status: 'pending_upload' | 'uploaded' | 'rejected';
  scan_status: 'pending' | 'clean' | 'infected' | 'error' | 'not_scanned';
  reject_reason: string | null;
  created_at: string;
  uploaded_at: string | null;
}

export interface FileUrlResponse {
  url: string;
  expires_at: string;
}
