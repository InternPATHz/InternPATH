import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { publicReadRoute } from '../routing/routing';

type Limit = { count: number; resetAt: number };
type Rule = { name: string; max: number; windowMs: number };

export class RateLimiter {
  private readonly limits = new Map<string, Limit>();

  rule(method: string, path: string): Rule | undefined {
    // README §5.7 fixes categories; these conservative defaults can be tuned by env later.
    if (method === 'POST' && path === '/auth/login') return { name: 'login', max: 10, windowMs: 60_000 };
    if (method === 'POST' && path === '/advisor-links/students')
      return { name: 'advisor-create-student', max: 30, windowMs: 3_600_000 };
    // Many students/companies may sit behind one campus IP; the per-account cap (5) still stops spam.
    // Attempts Identity rejects as invalid (400) are refunded — see refundAccount/refundIp.
    if (method === 'POST' && path.startsWith('/auth/register/')) return { name: 'register', max: 20, windowMs: 3_600_000 };
    if (method === 'POST' && ['/auth/password/forgot', '/auth/password/reset', '/auth/resend-verification',
      '/auth/login/unlock/request'].includes(path))
      return { name: 'account-recovery', max: 5, windowMs: 3_600_000 };
    if (method === 'GET' && /^\/public\/certificates\/[^/]+(?:\/verify-hash)?$/.test(path))
      return { name: 'certificate', max: 30, windowMs: 60_000 };
    const publicRead = publicReadRoute(method, path);
    if (publicRead) return { name: publicRead, max: 60, windowMs: 60_000 };
    return undefined;
  }

  checkIp(rule: Rule, clientIp: string): number {
    return this.limit(`${rule.name}:ip:${clientIp}`, rule.max, rule.windowMs);
  }

  checkActor(rule: Rule, userId: string): number {
    return this.limit(`${rule.name}:actor:${userId}`, rule.max, rule.windowMs);
  }

  checkAdvisorCreateIp(clientIp: string): number {
    // A university may have several advisors behind one IP; retain a broader network cap.
    return this.limit(`advisor-create-student:ip:${clientIp}`, 120, 3_600_000);
  }

  checkAccount(rule: Rule, path: string, body: Buffer): number {
    const account = this.accountKey(path, body);
    return account ? this.limit(`${rule.name}:account:${account}`, this.accountMax(rule), rule.windowMs) : 0;
  }

  /** Give back an attempt that never reached business logic (Identity answered 400: nothing created, no email sent). */
  refund(rule: Rule, clientIp: string, path: string, body?: Buffer): void {
    this.release(`${rule.name}:ip:${clientIp}`);
    const account = body ? this.accountKey(path, body) : undefined;
    if (account) this.release(`${rule.name}:account:${account}`);
  }

  private accountMax(rule: Rule): number {
    return rule.name === 'register' ? 5 : rule.max;
  }

  private release(key: string): void {
    const entry = this.limits.get(key);
    if (entry && entry.count > 0 && Date.now() < entry.resetAt) entry.count--;
  }

  async readAuthBody(req: Request): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > 64 * 1024) throw new Error('Auth body too large');
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, size);
  }

  private accountKey(path: string, body: Buffer): string | undefined {
    let value: unknown;
    try { value = JSON.parse(body.toString('utf8')); }
    catch { return undefined; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const fields = value as { email?: unknown; token?: unknown; unlock_token?: unknown; user?: { email?: unknown } };
    // A one-time email token is checked by Identity before password hashing. It lets the owner
    // pass an account bucket that someone else has exhausted.
    if (path === '/auth/login' && typeof fields.unlock_token === 'string' && fields.unlock_token.length > 0)
      return undefined;
    if (path === '/auth/login/unlock/request') return undefined;
    const isReset = path === '/auth/password/reset';
    const subject = isReset ? fields.token : path === '/auth/register/company' ? fields.user?.email : fields.email;
    if (typeof subject !== 'string') return undefined;
    const normalized = isReset ? subject.trim() : subject.trim().toLowerCase();
    if (!normalized || normalized.length > 320) return undefined;
    return createHash('sha256').update(`${isReset ? 'token' : 'email'}:${normalized}`).digest('hex');
  }

  private limit(key: string, max: number, windowMs: number): number {
    const now = Date.now();
    const previous = this.limits.get(key);
    if (previous && now < previous.resetAt) {
      // Map insertion order tracks recent use, including rejected attempts.
      this.limits.delete(key);
      this.limits.set(key, previous);
      if (previous.count >= max) return Math.ceil((previous.resetAt - now) / 1000);
      previous.count++;
      return 0;
    }

    if (previous) this.limits.delete(key);
    if (this.limits.size >= 10_000) {
      const oldestKey = this.limits.keys().next().value;
      if (oldestKey !== undefined) this.limits.delete(oldestKey);
    }
    this.limits.set(key, { count: 1, resetAt: now + windowMs });
    return 0;
  }
}
