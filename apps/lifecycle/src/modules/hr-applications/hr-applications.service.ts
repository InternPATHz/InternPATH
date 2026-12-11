import { randomUUID } from 'node:crypto';
import { AppException, type JwtClaims } from '@internpath/common';
import type {
  HrApplicationDetail,
  HrApplicationItem,
  HrStartResponse,
  Paginated,
  StudentProfile,
} from '@internpath/contracts';
import { Injectable, Logger } from '@nestjs/common';
import type { Application } from '../../../generated/client';
import { CategoryScopeService } from '../../common/auth/category-scope.service';
import { assertCompanyOwnership } from '../../common/auth/ownership';
import { S3StorageService } from '../../common/storage/s3-storage.service';
import { LifecycleConfigService } from '../../config/lifecycle-config.service';
import { IdentityInternalClient } from '../../internal/identity-client.service';
import { JobInternalClient } from '../../internal/job-client.service';
import { StudentNamesService } from '../../internal/student-names.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ApplicationStateMachine } from '../../state-machine/application-state-machine.service';
import type { TransitionCommand } from '../../state-machine/application-transition.service';
import { bangkokToday, daysBetween, toDateOnly } from '../../state-machine/dates';
import { applicationNotFound, validationFailed } from '../../state-machine/errors';
import { startWarning } from '../../state-machine/guards';
import type { Actor } from '../../state-machine/status-history.writer';
import { loadSlaConfig } from '../../jobs/sla-rules';
import { expiryOf, loadSnapshotNames, toHrDetail, toHrItem } from '../applications/application-view';
import { checkCertificateIssuable, effectiveMinActualDays } from '../certificates/certificate-rules';
import type { HrAcceptDto, HrApplicationsQueryDto, HrEvaluateDto, HrStartDto, HrTerminateDto } from './hr-applications.dto';

/** จำนวนนักศึกษาสูงสุดต่อคำขอ `consents/check-batch` (api-contract §9) — หน้ารายการ HR มี page_size ≤ 100 จึงปกติเรียกครั้งเดียว */
const CONSENT_BATCH_SIZE = 100;

/** action ของ HR ที่รับแค่เหตุผล — `reject` (ไม่บังคับ), `rescind-offer` (บังคับใน Guard) */
export type HrReasonAction = 'reject' | 'rescind-offer';

type HrProfile = StudentProfile & { full_name: string };

/** ชื่อ action ของ `POST /hr/applications/{id}/certificate` ใน `available_actions[]` (ไม่ใช่ `actions/{x}` แต่ใช้ชื่อ path ท้าย) */
export const CERTIFICATE_ACTION = 'certificate';

/**
 * ใบสมัครฝั่ง HR (api-contract §7.3, data-schema §8.1, README §5.2)
 * - กรองด้วย `company_id` ใน Token ที่ Service เอง (README §5.7): ใบของบริษัทอื่น ⇒ `403 NOT_OWNER_OF_RESOURCE` (UAT-29 ข้อ 2)
 * - โปรไฟล์นักศึกษาเห็นได้เฉพาะเมื่อมี Consent (README §5.11) • ไม่ส่งรายงานปัญหาระหว่างฝึกงานให้ HR
 * - การเปลี่ยนสถานะทั้งหมดผ่าน `ApplicationStateMachine` (Guard/โควตา/Transaction/status_history/E08)
 */
@Injectable()
export class HrApplicationsService {
  private readonly logger = new Logger(HrApplicationsService.name);

  constructor(
    private readonly db: PrismaService,
    // วางถัดจาก db (ไม่ต่อท้าย) — ให้ merge กับ branch อื่นที่เพิ่ม dependency ท้ายรายการได้โดยไม่ชน
    private readonly storage: S3StorageService,
    private readonly identity: IdentityInternalClient,
    private readonly stateMachine: ApplicationStateMachine,
    private readonly config: LifecycleConfigService,
    private readonly studentNames: StudentNamesService,
    private readonly scope: CategoryScopeService,
    private readonly job: JobInternalClient,
  ) {}

  // ---------- GET ----------

  async list(user: JwtClaims, query: HrApplicationsQueryDto, correlationId?: string): Promise<Paginated<HrApplicationItem>> {
    const companyId = requireCompany(user);
    const page = query.page ?? 1;
    const pageSize = query.page_size ?? 20;
    // HR Member เห็นเฉพาะประกาศในสายงานของตน (Owner = ทุกสายงาน) • `?category=` กรองเพิ่ม (Member ขอสายอื่น ⇒ รายการว่าง)
    const scopedJobIds = await this.scope.jobIdsInScope(user, companyId, correlationId, query.category);
    const where = {
      companyId,
      ...(query.job_id ? { jobId: query.job_id } : {}),
      ...(scopedJobIds ? { jobId: { in: query.job_id ? scopedJobIds.filter((id) => id === query.job_id) : scopedJobIds } } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.application.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.db.application.count({ where }),
    ]);
    // ชื่อนักศึกษาดึงสดจาก Identity แบบ Batch (ไม่เก็บ) **เฉพาะคนที่ให้ Consent กับบริษัทนี้** (README §5.11 — ผู้ใช้ตัดสิน 18 พ.ย.)
    // ไม่มี Consent / Identity ล่ม ⇒ ส่งรายการต่อโดยไม่มี `student_name` (PM ขอ 2026-11-18)
    const [names, studentNames, sla] = await Promise.all([
      loadSnapshotNames(this.db, rows),
      this.consentedNames(companyId, rows.map((r) => r.studentUserId), correlationId),
      loadSlaConfig(this.config),
    ]);
    return {
      data: rows.map((row) => ({ ...toHrItem(row, names, studentNames.get(row.studentUserId)), ...expiryOf(row, sla) })),
      meta: { page, page_size: pageSize, total },
    };
  }

  /**
   * GET /hr/applications/{id} — โปรไฟล์เฉพาะเมื่อมี Consent + `available_actions[]`/`accept_blocked_reason`
   * + `evaluation?` (ผลประเมินล่าสุดของบริษัท) + `certificate?` (1.7) • ออกใบรับรองได้ ⇒ มี `certificate` ใน `available_actions`
   */
  async detail(
    user: JwtClaims,
    applicationId: string,
    correlationId?: string,
    now = new Date(),
  ): Promise<HrApplicationDetail> {
    const app = await this.companyApplication(user, applicationId, correlationId);
    const [names, actions, profile, evaluation, certificate, minDays, sla] = await Promise.all([
      loadSnapshotNames(this.db, [app]),
      this.stateMachine.availableActions(app, 'COMPANY_HR', now),
      this.consentedProfile(app, correlationId),
      this.db.evaluation.findFirst({
        where: { applicationId: app.id },
        orderBy: [{ round: 'desc' }, { evaluatedAt: 'desc' }],
      }),
      this.db.certificate.findUnique({ where: { applicationId: app.id } }),
      this.config.getNumber('CERT_MIN_ACTUAL_DAYS'),
      loadSlaConfig(this.config),
    ]);
    // ชื่อมาพร้อมโปรไฟล์ที่ได้ Consent เท่านั้น (ไม่มี Consent ⇒ ไม่มีชื่อ — เทสต์ 1.5)
    const studentName = profile?.full_name;
    const issuable =
      !certificate && !('error' in checkCertificateIssuable(app, evaluation?.result, effectiveMinActualDays(minDays)));
    const available = issuable
      ? { ...actions, available_actions: [...actions.available_actions, CERTIFICATE_ACTION] }
      : actions;
    return { ...toHrDetail(app, names, profile, available, { evaluation, certificate, studentName }), ...expiryOf(app, sla) };
  }

  // ---------- Actions ----------

  /** `accept` `{start_date, end_date}` — Guard: ไม่ Freeze, ไม่ยืนยันที่อื่น (403), ช่วง ≥ 30 วัน (422) → reserve โควตา (409 QUOTA_FULL) */
  async accept(user: JwtClaims, applicationId: string, body: HrAcceptDto, correlationId?: string): Promise<HrApplicationDetail> {
    const app = await this.companyApplication(user, applicationId, correlationId);
    const startDate = toDateOnly(body.start_date);
    const endDate = toDateOnly(body.end_date);
    await this.assertWithinJobPeriod(app, startDate, endDate, correlationId);
    await this.execute(user, applicationId, {
      trigger: 'accept',
      input: { startDate, endDate },
    }, correlationId);
    return this.detail(user, applicationId, correlationId);
  }

  /** `reject` (`PENDING` เท่านั้น) / `rescind-offer` (`HR_ACCEPTED`/`ADVISOR_PENDING`/`ADVISOR_APPROVED` + release โควตา) */
  async transition(
    user: JwtClaims,
    applicationId: string,
    action: HrReasonAction,
    reason: string | undefined,
    correlationId?: string,
  ): Promise<HrApplicationDetail> {
    await this.companyApplication(user, applicationId, correlationId);
    await this.execute(user, applicationId, { trigger: action, reason }, correlationId);
    return this.detail(user, applicationId, correlationId);
  }

  /**
   * `start` `{actual_start_date, start_date?, end_date?}` → `IN_PROGRESS` + confirm โควตา (UAT-35)
   * ปรับ `start_date`/`end_date` ได้ • `end_date − actual_start_date < 30` ⇒ สำเร็จแต่คืน `warning: NO_CERTIFICATE_ELIGIBLE`
   */
  async start(
    user: JwtClaims,
    applicationId: string,
    body: HrStartDto,
    correlationId?: string,
    now = new Date(),
  ): Promise<HrApplicationDetail & HrStartResponse> {
    const app = await this.companyApplication(user, applicationId, correlationId);
    const actualStart = toDateOnly(body.actual_start_date);
    const startDate = body.start_date ? toDateOnly(body.start_date) : app.startDate;
    const endDate = body.end_date ? toDateOnly(body.end_date) : app.endDate;

    if (daysBetween(bangkokToday(now), actualStart) > 0) throw validationFailed('actual_start_date', 'IN_FUTURE');
    // ห้ามย้อนวันเริ่มจริงไปก่อนวันที่อาจารย์อนุมัติ — ไม่งั้นระยะฝึก (เกณฑ์ใบรับรอง ≥ 30 วัน) นับช่วงที่ระบบไม่มีหลักฐาน
    // (PM ตัดสิน 2026-11-25) • ใช้วันที่ตามเวลาไทยของการเข้า ADVISOR_APPROVED ครั้งล่าสุดใน status_history
    const approval = await this.db.statusHistory.findFirst({
      where: { entity: 'APPLICATION', entityId: applicationId, toStatus: 'ADVISOR_APPROVED' },
      orderBy: { occurredAt: 'desc' },
      select: { occurredAt: true },
    });
    if (approval && daysBetween(bangkokToday(approval.occurredAt), actualStart) < 0) {
      throw validationFailed('actual_start_date', 'BEFORE_ADVISOR_APPROVAL');
    }
    if (startDate && endDate && daysBetween(startDate, endDate) <= 0) {
      throw validationFailed('end_date', 'NOT_AFTER_START_DATE');
    }
    if (endDate && daysBetween(actualStart, endDate) <= 0) {
      throw validationFailed('end_date', 'NOT_AFTER_ACTUAL_START_DATE');
    }
    // ปรับวันเริ่ม/จบตอนเริ่มงาน ⇒ ต้องยังอยู่ในช่วงฝึกงานของประกาศ (ตรวจเฉพาะค่าที่ส่งมา)
    if (body.start_date || body.end_date) {
      await this.assertWithinJobPeriod(app, body.start_date ? startDate : null, body.end_date ? endDate : null, correlationId);
    }

    await this.execute(user, applicationId, {
      trigger: 'start',
      patch: {
        actualStartDate: actualStart,
        ...(body.start_date && startDate ? { startDate } : {}),
        ...(body.end_date && endDate ? { endDate } : {}),
      },
    }, correlationId, now);

    const minActualDays = await this.config.getNumber('CERT_MIN_ACTUAL_DAYS');
    const warning = startWarning(actualStart, endDate, minActualDays);
    const detail = await this.detail(user, applicationId, correlationId);
    return warning ? { ...detail, warning } : detail;
  }

  /**
   * `terminate` `{reason, actual_end_date?}` → `TERMINATED`, `terminated_by = COMPANY` (UAT-20)
   * ไม่ release โควตา (confirm แล้ว) • `actual_end_date` ไม่ส่ง ⇒ วันนี้ (เวลากรุงเทพ)
   */
  async terminate(
    user: JwtClaims,
    applicationId: string,
    body: HrTerminateDto,
    correlationId?: string,
    now = new Date(),
  ): Promise<HrApplicationDetail> {
    const app = await this.companyApplication(user, applicationId, correlationId);
    if (body.actual_end_date) {
      const actualEnd = toDateOnly(body.actual_end_date);
      if (daysBetween(bangkokToday(now), actualEnd) > 0) throw validationFailed('actual_end_date', 'IN_FUTURE');
      if (app.actualStartDate && daysBetween(app.actualStartDate, actualEnd) < 0) {
        throw validationFailed('actual_end_date', 'BEFORE_ACTUAL_START_DATE');
      }
    }
    await this.execute(user, applicationId, {
      trigger: 'terminate',
      reason: body.reason,
      ...(body.actual_end_date ? { patch: { actualEndDate: toDateOnly(body.actual_end_date) } } : {}),
    }, correlationId, now);
    return this.detail(user, applicationId, correlationId);
  }

  /**
   * `evaluate` `{result, reason?, note?}` — เปิดเมื่อถึง `end_date` หรือ `TERMINATED` ที่ฝึกจริง ≥ 30 วัน (`422 EVALUATION_NOT_OPEN`)
   * FAIL ต้องมีเหตุผล (`400 REASON_REQUIRED`) • เขียน `evaluations` ใน Transaction เดียวกัน:
   * `round = 2` เฉพาะจาก `REEVALUATION_REQUESTED` (data-schema §8.1) นอกนั้น `round = 1`
   */
  async evaluate(user: JwtClaims, applicationId: string, body: HrEvaluateDto, correlationId?: string): Promise<HrApplicationDetail> {
    await this.companyApplication(user, applicationId, correlationId);
    const reason = body.reason || undefined;
    await this.execute(user, applicationId, {
      trigger: 'evaluate',
      to: body.result === 'PASS' ? 'EVALUATED_PASS' : 'EVALUATED_FAIL',
      reason,
      afterTransition: async (tx, after) => {
        // `before.status` ไม่ส่งมากับ callback ⇒ ใช้ `reevaluation_used` (ตั้งตอน → REEVALUATION_REQUESTED และไม่ถูกล้าง)
        const round = after.reevaluationUsed ? 2 : 1;
        await tx.evaluation.create({
          data: {
            applicationId: after.id,
            round,
            result: body.result,
            reason: reason ?? null,
            scoreNote: body.note || null,
            evaluatedBy: user.sub,
          },
        });
      },
    }, correlationId);
    return this.detail(user, applicationId, correlationId);
  }

  // ---------- helper ----------

  /**
   * วันเริ่ม/จบที่ HR กำหนดต้องอยู่ในช่วงฝึกงานของประกาศ (`internship_period_start/end` จาก Job — ผู้ใช้สั่ง 2026-11-26)
   * ประกาศไม่กำหนดช่วง ⇒ ไม่ตรวจ • ก่อนช่วง ⇒ `400 VALIDATION_FAILED` (`start_date`/`BEFORE_JOB_PERIOD`)
   * • หลังช่วง ⇒ (`end_date`/`AFTER_JOB_PERIOD`) • Job อ่านไม่ได้ ⇒ ส่ง error ต่อ (ไม่ปล่อยผ่าน เพราะตอบรับต้องจองโควตาที่ Job อยู่แล้ว)
   */
  private async assertWithinJobPeriod(app: Application, start: Date | null, end: Date | null, correlationId?: string): Promise<void> {
    const job = await this.job.getJob(app.jobId, correlationId);
    const from = job.internship_period_start ?? null;
    const to = job.internship_period_end ?? null;
    const period = `${from ?? 'ไม่กำหนด'} ถึง ${to ?? 'ไม่กำหนด'}`;
    if (from && start && daysBetween(from, start) < 0) {
      throw new AppException('VALIDATION_FAILED', `วันเริ่มต้องอยู่ในช่วงฝึกงานของประกาศ (${period})`, 400,
        [{ field: 'start_date', issue: 'BEFORE_JOB_PERIOD' }]);
    }
    if (to && end && daysBetween(end, to) < 0) {
      throw new AppException('VALIDATION_FAILED', `วันสิ้นสุดต้องอยู่ในช่วงฝึกงานของประกาศ (${period})`, 400,
        [{ field: 'end_date', issue: 'AFTER_JOB_PERIOD' }]);
    }
  }

  private async execute(
    user: JwtClaims,
    applicationId: string,
    command: Omit<TransitionCommand, 'actor' | 'correlationId'>,
    correlationId: string | undefined,
    now = new Date(),
  ): Promise<void> {
    const actor: Actor = { userId: user.sub, role: 'COMPANY_HR' };
    await this.stateMachine.execute(
      applicationId,
      { ...command, actor, correlationId: correlationId ?? randomUUID() },
      now,
    );
  }

  /** ไม่มี ⇒ 404 • บริษัทอื่น ⇒ 403 `NOT_OWNER_OF_RESOURCE` (UAT-29 ข้อ 2) • HR Member นอกสายงาน ⇒ 403 `FORBIDDEN_ROLE` (`FORBIDDEN_CATEGORY`) */
  private async companyApplication(user: JwtClaims, applicationId: string, correlationId?: string): Promise<Application> {
    const app = await this.db.application.findUnique({ where: { id: applicationId } });
    if (!app) throw applicationNotFound();
    assertCompanyOwnership(user, app.companyId);
    await this.scope.assertInScope(user, app, correlationId);
    return app;
  }

  /**
   * ชื่อของนักศึกษาที่มี Consent กับบริษัทนี้ — ตรวจด้วย `consents/check-batch` ครั้งเดียวต่อหน้า (แบ่งชุดละ 100 ถ้าเกิน)
   * แทนการตรวจทีละคน (PM รีวิว #82) • ตรวจไม่สำเร็จ (Identity ล่ม/ตอบผิด) ⇒ ถือว่าไม่มี Consent ทั้งหน้า (fail-closed เฉพาะชื่อ)
   * รับเฉพาะ id ที่ถามไป — id แปลกปลอมในผลลัพธ์ไม่ทำให้เห็นชื่อคนอื่น
   */
  private async consentedNames(
    companyId: string,
    studentUserIds: readonly string[],
    correlationId?: string,
  ): Promise<Map<string, string>> {
    const unique = [...new Set(studentUserIds)];
    if (!unique.length) return new Map();
    const requested = new Set(unique);
    const consented: string[] = [];
    try {
      for (let i = 0; i < unique.length; i += CONSENT_BATCH_SIZE) {
        const rows = await this.identity.checkConsentBatch(companyId, unique.slice(i, i + CONSENT_BATCH_SIZE), correlationId);
        for (const row of rows) if (requested.has(row.student_user_id)) consented.push(row.student_user_id);
      }
    } catch {
      this.logger.warn('ตรวจ Consent แบบ Batch ไม่สำเร็จ — ไม่แสดงชื่อนักศึกษาในรายการ');
      return new Map();
    }
    return consented.length ? this.studentNames.names(consented) : new Map();
  }

  /**
   * โปรไฟล์นักศึกษาเมื่อมี Consent ให้บริษัทนี้เท่านั้น (README §5.11) — ไม่มี Consent/Identity ล่ม ⇒ ไม่ส่ง `profile`
   * (fail-closed เฉพาะข้อมูลส่วนบุคคล ไม่ทำให้ทั้งหน้าใช้ไม่ได้)
   * ใช้โปรไฟล์ของ Lifecycle (`student_profiles`); ยังไม่เคยสร้าง ⇒ ใช้ major/year_level จาก Identity
   * `full_name` ดึงสดจาก Identity (`students/{id}`) ทุกครั้ง — **ห้ามเก็บลง DB/cache/log** (api-contract §9)
   * Identity อ่านไม่ได้ (ล่ม/บัญชีถูกระงับ) แต่มีโปรไฟล์ใน Lifecycle ⇒ ส่งโปรไฟล์โดย `full_name` ว่าง
   */
  private async consentedProfile(app: Application, correlationId?: string): Promise<HrProfile | undefined> {
    try {
      const consent = await this.identity.checkConsent(app.studentUserId, app.companyId, correlationId);
      if (!consent.has_consent) return undefined;
    } catch {
      this.logger.warn('ตรวจ Consent ไม่สำเร็จ — ไม่แสดงโปรไฟล์นักศึกษา');
      return undefined;
    }

    const [local, student] = await Promise.all([
      this.db.studentProfile.findUnique({ where: { userId: app.studentUserId } }),
      this.identity.getStudent(app.studentUserId, correlationId).catch(() => {
        this.logger.warn('อ่านข้อมูลนักศึกษาจาก Identity ไม่สำเร็จ — ไม่มีชื่อนักศึกษา');
        return null;
      }),
    ]);
    const fullName = student?.full_name ?? '';
    if (local) {
      return {
        ...(local.headline ? { headline: local.headline } : {}),
        skills: local.skills,
        ...(local.bio ? { bio: local.bio } : {}),
        ...(local.portfolioUrl ? { portfolio_url: local.portfolioUrl } : {}),
        // รูปเห็นเฉพาะเมื่อมี Consent เหมือนฟิลด์อื่น (ถึงตรงนี้ได้ต้องมี Consent แล้ว) — รายการ HR ไม่มีรูป (api-contract §7.3)
        ...(local.photoKey ? { photo_url: await this.photoUrl(local.photoKey) } : {}),
        major: local.major,
        year_level: local.yearLevel,
        full_name: fullName,
      };
    }
    if (!student) return undefined;
    return { skills: [], major: student.major, year_level: student.year_level, full_name: fullName };
  }

  /** Signed URL ของรูปโปรไฟล์ (~10 นาที) — ออกไม่ได้ (Storage ล่ม) ⇒ ไม่แสดงรูป ไม่ทำให้ทั้งหน้าล้ม */
  private async photoUrl(key: string): Promise<string | undefined> {
    try {
      return await this.storage.getSignedDownloadUrl(key, await this.config.getNumber('SIGNED_URL_EXPIRES_SECONDS'));
    } catch {
      this.logger.warn('ออก Signed URL ของรูปโปรไฟล์ไม่สำเร็จ — ไม่แสดงรูป');
      return undefined;
    }
  }
}

/** HR ที่ไม่มี `company_id` ใน Token ⇒ `403 NOT_OWNER_OF_RESOURCE` (เหมือน `assertCompanyOwnership`) */
function requireCompany(user: JwtClaims): string {
  if (!user.company_id) {
    throw new AppException('NOT_OWNER_OF_RESOURCE', 'ไม่มีสิทธิ์เข้าถึงข้อมูลของบริษัทอื่น', 403);
  }
  return user.company_id;
}
