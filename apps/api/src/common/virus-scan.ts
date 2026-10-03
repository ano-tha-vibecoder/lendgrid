import { connect } from 'node:net';

export const VIRUS_SCANNER = Symbol('VIRUS_SCANNER');

export type ScanResult = 'clean' | 'infected' | 'error' | 'not_scanned';

export interface VirusScanner {
  scan(data: Buffer): Promise<ScanResult>;
}

/** No scanner configured: development only (config refuses this in production). */
export class NoopScanner implements VirusScanner {
  async scan(): Promise<ScanResult> {
    return 'not_scanned';
  }
}

/** clamd INSTREAM protocol over TCP: `zINSTREAM\0`, length-prefixed chunks, a zero-length chunk, then read the verdict. */
export class ClamdScanner implements VirusScanner {
  constructor(
    private readonly host: string,
    private readonly port = 3310,
    private readonly timeoutMs = 30_000,
  ) {}

  scan(data: Buffer): Promise<ScanResult> {
    return new Promise((resolve) => {
      const socket = connect({ host: this.host, port: this.port });
      let reply = '';
      const done = (r: ScanResult) => {
        socket.destroy();
        resolve(r);
      };
      socket.setTimeout(this.timeoutMs, () => done('error'));
      socket.on('error', () => done('error'));
      socket.on('data', (d) => (reply += d.toString('utf8')));
      socket.on('end', () => done(/: OK\0?$/.test(reply.trim()) ? 'clean' : /FOUND/.test(reply) ? 'infected' : 'error'));
      socket.on('connect', () => {
        socket.write('zINSTREAM\0');
        for (let i = 0; i < data.length; i += 64 * 1024) {
          const chunk = data.subarray(i, i + 64 * 1024);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          socket.write(len);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4));
      });
    });
  }
}

/** Checks the first bytes against the declared type, so a renamed executable is not stored as a "photo". */
export function sniffMatches(mime: string, head: Buffer): boolean {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  switch (mime) {
    case 'image/jpeg':
      return starts(0xff, 0xd8, 0xff);
    case 'image/png':
      return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'image/webp':
      return head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
    case 'application/pdf':
      return head.subarray(0, 5).toString('latin1') === '%PDF-';
    case 'audio/mpeg':
      return head.subarray(0, 3).toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0);
    case 'audio/mp4':
      return head.subarray(4, 8).toString('latin1') === 'ftyp';
    default:
      return false;
  }
}
