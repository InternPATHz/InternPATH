import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { configureApp, OutboxWriter } from '@internpath/common';
import type { Role } from '@internpath/contracts';
import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { expect } from 'chai';
import request from 'supertest';
import { AdminJobsModule } from '../../src/modules/admin/admin-jobs.module';
import { createTestDatabase, dbReachableOrSkip, type TestDatabase } from '../support/db';
import { seedJob } from '../support/job-events';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const adminId = randomUUID();
function authorization(role: Role, sub = adminId): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const data = [
    encode({ alg: 'RS256', typ: 'JWT' }),
    encode({ sub, jti: randomUUID(), role, iat: now, exp: now + 3600 }),
  ].join('.');
  return `Bearer ${data}.${createSign('RSA-SHA256').update(data).sign(privateKey).toString('base64url')}`;
}

@Global()
@Module({ providers: [OutboxWriter], exports: [OutboxWriter] })
class TestOutboxModule {}

/** Admin ลบประกาศโดยตรง — trust model หลังตัดการระงับบริษัท (ผู้ใช้สั่ง 2026-12-11) */
describe('Admin removes a Job (HTTP and PostgreSQL)', function () {
  this.timeout(60_000);
  let db: TestDatabase;
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  const remove = (id: string, body: object = { reason: 'ประกาศหลอกลวง เรียกเก็บค่ามัดจำ' }, role: Role = 'PLATFORM_ADMIN') =>
    http().post(`/v1/admin/jobs/${id}/actions/remove`).set('Authorization', authorization(role)).send(body);

  before(async function () {
    await dbReachableOrSkip(this);
    db = await createTestDatabase();
    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), TestOutboxModule, AdminJobsModule],
    })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService({ JOB_DATABASE_URL: db.url, JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }) }))
      .compile();
    app = module.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
  });

  after(async () => {
    try { await app?.close(); } finally { await db?.drop(); }
  });

  it('PUBLISHED ⇒ 204 REMOVED + เหตุผลให้ HR + status_history ผู้กระทำ Admin + E03 CANCEL_PRE_APPROVAL', async () => {
    const job = await seedJob(db.prisma, 'PUBLISHED', { publishedAt: new Date() });
    await remove(job.id).expect(204);
    const after = await db.prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(after.status).to.equal('REMOVED');
    expect(after.adminReason).to.equal('ประกาศหลอกลวง เรียกเก็บค่ามัดจำ');
    const history = await db.prisma.statusHistory.findFirstOrThrow({ where: { entityId: job.id, toStatus: 'REMOVED' } });
    expect(history).to.include({ fromStatus: 'PUBLISHED', actorId: adminId, actorRole: 'PLATFORM_ADMIN', reason: 'ADMIN_REMOVED' });
    const events = await db.prisma.outboxEvent.findMany({ where: { type: 'JobStatusChanged' } });
    const payload = events.map((event) => event.payload as Record<string, unknown>).find((p) => p.job_id === job.id);
    expect(payload).to.include({ from_status: 'PUBLISHED', to_status: 'REMOVED', reason_code: 'ADMIN_REMOVED', application_effect: 'CANCEL_PRE_APPROVAL' });
  });

  it('PENDING_REVIEW และ CLOSED ลบได้; DRAFT/REMOVED ⇒ 409 JOB_NOT_REMOVABLE; ไม่พบ ⇒ 404', async () => {
    for (const status of ['PENDING_REVIEW', 'CLOSED'] as const) {
      const job = await seedJob(db.prisma, status);
      await remove(job.id).expect(204);
    }
    for (const status of ['DRAFT', 'REMOVED', 'ADMIN_REJECTED'] as const) {
      const job = await seedJob(db.prisma, status);
      const { body } = await remove(job.id).expect(409);
      expect(body.error.details[0].issue).to.equal('JOB_NOT_REMOVABLE');
      expect((await db.prisma.job.findUniqueOrThrow({ where: { id: job.id } })).status).to.equal(status);
    }
    await remove(randomUUID()).expect(404);
  });

  it('ประกาศที่มีรอบรายงานค้าง ⇒ 409 REPORT_ROUND_ACTIVE (ต้องตัดสินในคิวตรวจ)', async () => {
    const job = await seedJob(db.prisma, 'PUBLISHED', { publishedAt: new Date() });
    await db.prisma.reportRound.create({
      data: { jobId: job.id, queueItemId: randomUUID(), status: 'ACTIVE', reachedAt: new Date(), suspendedFromStatus: 'PUBLISHED' },
    });
    const { body } = await remove(job.id).expect(409);
    expect(body.error.details[0].issue).to.equal('REPORT_ROUND_ACTIVE');
  });

  it('เหตุผลว่าง/ช่องว่างล้วน ⇒ 400; Role อื่น ⇒ 403; ไม่ล็อกอิน ⇒ 401', async () => {
    const job = await seedJob(db.prisma, 'PUBLISHED', { publishedAt: new Date() });
    await remove(job.id, {}).expect(400);
    await remove(job.id, { reason: '   ' }).expect(400);
    for (const role of ['COMPANY_HR', 'STUDENT', 'ADVISOR'] as const) await remove(job.id, undefined, role).expect(403);
    await http().post(`/v1/admin/jobs/${job.id}/actions/remove`).send({ reason: 'x' }).expect(401);
    expect((await db.prisma.job.findUniqueOrThrow({ where: { id: job.id } })).status).to.equal('PUBLISHED');
  });
});
