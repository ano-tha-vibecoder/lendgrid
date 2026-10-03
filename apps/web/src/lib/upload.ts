import type { FileDto, PresignResponse } from '@lendgrid/schemas';
import { ApiError } from './api';

type Call = <T>(path: string, options?: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown }) => Promise<T>;

const MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;

/**
 * Uploads one file for a borrower: SHA-256 in the browser → presign → PUT straight to storage → complete,
 * where the server re-checks the bytes and scans them. Resolves with the final file record.
 */
export async function uploadBorrowerFile(call: Call, borrowerId: string, kind: string, file: File): Promise<FileDto> {
  if (!(MIMES as readonly string[]).includes(file.type)) {
    throw new ApiError({ type: 'about:blank', title: 'Use a JPEG, PNG, WebP photo or a PDF', status: 0, code: 'VALIDATION_FAILED' }, null);
  }
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const pre = await call<PresignResponse>('/files/presign', {
    method: 'POST',
    body: { owner_type: 'borrower', owner_id: borrowerId, kind, mime: file.type, size: file.size, sha256, captured_at: new Date(file.lastModified).toISOString() },
  });
  const put = await fetch(pre.upload_url, { method: 'PUT', headers: pre.headers, body: file });
  if (!put.ok) {
    throw new ApiError({ type: 'about:blank', title: 'Upload failed', status: put.status, code: 'UPLOAD_FAILED', detail: 'Check your connection and try again.' }, null);
  }
  return call<FileDto>(`/files/${pre.file_id}/complete`, { method: 'POST' });
}
