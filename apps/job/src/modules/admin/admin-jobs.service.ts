import { randomUUID } from 'node:crypto';
import { AppException } from '@internpath/common';
import type { AdminJobItem, AdminJobsQuery, JobStatus, Paginated } from '@internpath/contracts';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../../generated/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JobStatusTransitionService } from '../../status/job-status-transition.service';
import { jobPublicAssetBase, jobTags, presentJob } from '../hr-jobs/hr-job-fields';

/** สถานะที่ Admin ลบได้ — SUSPENDED (ถูกรายงานครบเกณฑ์) ต้องตัดสินผ่านคิวรายงานใน Verification เพื่อไม่ให้รอบรายงานค้าง */
const REMOVABLE: JobStatus[] = ['PUBLISHED', 'PENDING_REVIEW', 'CLOSED'];

@Injectable()
export class AdminJobsService {
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly transitions: JobStatusTransitionService,
  ) {}

  /**
   * `POST /admin/jobs/{id}/actions/remove` → 204 • ไม่พบ ⇒ 404 • สถานะอื่น/มีรอบรายงานค้าง ⇒ 409
   * ผลต่อใบสมัครเหมือนลบจากรายงาน (`CANCEL_PRE_APPROVAL`): ก่อนอาจารย์อนุมัติ ⇒ ยกเลิก+คืนโควตา, หลังจากนั้นติดธงให้อาจารย์
   */
  async remove(adminId: string, id: string, reason: string, correlationId?: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM jobs WHERE id = ${id}::uuid FOR UPDATE`;
      const job = await tx.job.findUnique({ where: { id } });
      if (!job) throw new AppException('NOT_FOUND', 'ไม่พบประกาศงาน', 404);
      if (!REMOVABLE.includes(job.status)) {
        throw new AppException('STATE_CONFLICT', 'ลบได้เฉพาะประกาศที่เผยแพร่ รอตรวจ หรือปิดรับแล้ว', 409, [
          { field: 'status', issue: 'JOB_NOT_REMOVABLE' },
        ]);
      }
      if (await tx.reportRound.findFirst({ where: { jobId: id, status: 'ACTIVE' }, select: { id: true } })) {
        throw new AppException('STATE_CONFLICT', 'ประกาศนี้มีรายงานที่รอตัดสินในคิวตรวจ', 409, [
          { field: 'status', issue: 'REPORT_ROUND_ACTIVE' },
        ]);
      }
      await this.transitions.change(
        tx,
        job,
        {
          to: 'REMOVED',
          correlationId: correlationId ?? randomUUID(),
          historyReason: 'ADMIN_REMOVED',
          actorRole: 'PLATFORM_ADMIN',
          actorId: adminId,
          reasonCode: 'ADMIN_REMOVED',
          applicationEffect: 'CANCEL_PRE_APPROVAL',
          adminReason: reason,
        },
        new Date(),
      );
    });
  }

  async list(query: AdminJobsQuery): Promise<Paginated<AdminJobItem>> {
    const page = query.page ?? 1;
    const pageSize = query.page_size ?? 20;
    const skip = (page - 1) * pageSize;
    const term = query.q?.replace(/[\\%_]/g, '\\$&');
    const textFilter = term ? { contains: term, mode: 'insensitive' as const } : undefined;
    const where: Prisma.JobWhereInput = {
      status: query.status,
      companyId: query.company_id,
      ...(textFilter ? { OR: [{ jobTitle: textFilter }, { description: textFilter }] } : {}),
    };
    const publicBase = jobPublicAssetBase(this.config);

    return this.db.$transaction(
      async (tx) => {
        const total = await tx.job.count({ where });
        const meta = { page, page_size: pageSize, total };
        if (skip >= total) return { data: [], meta };

        const jobs = await tx.job.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take: pageSize,
          include: {
            tags: jobTags,
            // Only E04 creates an ACTIVE round, with the queue ID issued by Verification.
            reportRounds: { where: { status: 'ACTIVE' }, select: { queueItemId: true } },
          },
        });
        const companyIds = [...new Set(jobs.map((job) => job.companyId))];
        const [companies, entitlements] = await Promise.all([
          tx.companySnapshot.findMany({ where: { companyId: { in: companyIds } } }),
          tx.companyEntitlement.findMany({ where: { companyId: { in: companyIds } } }),
        ]);
        const snapshots = new Map(companies.map((company) => [company.companyId, company]));
        const featured = new Map(
          entitlements.map((entry) => [entry.companyId, entry.featuredEnabled]),
        );

        const data = jobs.map((job): AdminJobItem => {
          const reportQueueItemId = job.reportRounds[0]?.queueItemId;
          return {
            ...presentJob(
              job,
              snapshots.get(job.companyId) ?? null,
              featured.get(job.companyId) ?? false,
              publicBase,
            ),
            created_at: job.createdAt.toISOString(),
            ...(reportQueueItemId ? { report_queue_item_id: reportQueueItemId } : {}),
          };
        });
        return { data, meta };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
