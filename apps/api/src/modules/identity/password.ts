import { hash, verify } from '@node-rs/argon2';

/** argon2id with OWASP's recommended minimum (19 MiB, 2 iterations, 1 lane). */
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

export class PasswordHasher {
  private dummy: Promise<string> | undefined;

  hash(password: string): Promise<string> {
    return hash(password, OPTIONS);
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /**
   * Burns the same time as a real verification. Used when the organisation or user does not exist,
   * so response timing does not reveal which emails are registered.
   */
  async verifyDummy(password: string): Promise<false> {
    this.dummy ??= hash('lendgrid-timing-equaliser', OPTIONS);
    await this.verify(await this.dummy, password);
    return false;
  }
}
