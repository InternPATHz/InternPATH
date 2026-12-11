'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import type { HrJobObject, JobStatus, Paginated, UserMeResponse } from '@internpath/contracts';
import { useAuth } from '@/auth/session';
import { Notice } from '@/components/admin/filter-fields';
import { JobStatusBadge, WORK_MODE_LABEL, formatDay, jobTitleOf } from '@/components/hr/jobs/job-ui';
import { ApiError } from '@/lib/api';
import { HR_JOBS_PAGE_SIZE, hrJobsApi } from '@/lib/hr-jobs';
import { JOB_STATUS } from '@/lib/status-map';

const QUICK: Array<[string, JobStatus | '']> = [
  ['ทั้งหมด', ''], ['ร่าง', 'DRAFT'], ['รอ Admin ตรวจ', 'PENDING_REVIEW'], ['กำลังตรวจสอบ', 'VERIFYING'], ['เปิดรับสมัคร', 'PUBLISHED'], ['ถูกตีกลับ', 'ADMIN_REJECTED'], ['ปิดแล้ว', 'CLOSED'],
];

type PageState = { key: string } & (
  { result: Paginated<HrJobObject>; error?: never } | { error: string; result?: never }
);

function jobLocationSummary(job: HrJobObject) {
  const mode = job.work_mode && WORK_MODE_LABEL[job.work_mode];
  return [mode, job.location].filter(Boolean).join(' · ') || 'ยังไม่ระบุสถานที่';
}

export function HrJobList() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { request } = useAuth();
  const [company, setCompany] = useState<UserMeResponse['company']>();
  useEffect(() => {
    let active = true;
    request<UserMeResponse>('/users/me').then((me) => { if (active) setCompany(me.company); }, () => {});
    return () => { active = false; };
  }, [request]);
  const api = useMemo(() => hrJobsApi(request), [request]);
  const statusParam = searchParams.get('status') ?? '';
  const status = Object.hasOwn(JOB_STATUS, statusParam) ? (statusParam as JobStatus) : undefined;
  const pageParam = Number(searchParams.get('page'));
  const page = Number.isInteger(pageParam) && pageParam >= 1 && pageParam <= 2147483647 ? pageParam : 1;
  const key = `${status ?? ''}:${page}`;
  const [state, setState] = useState<PageState>();
  const { result, error } = state?.key === key ? state : {};
  const total = result?.meta.total ?? 0;
  const pageCount = result ? Math.max(1, Math.ceil(total / result.meta.page_size)) : 1;

  useEffect(() => {
    let cancelled = false;
    api.list(status, page, HR_JOBS_PAGE_SIZE).then(
      (data) => { if (!cancelled) setState({ key, result: data }); },
      (cause) => { if (!cancelled) setState({ key, error: cause instanceof ApiError ? cause.message : 'โหลดรายการประกาศไม่สำเร็จ กรุณาลองใหม่' }); },
    );
    return () => { cancelled = true; };
  }, [api, status, page, key]);

  function navigate(value: JobStatus | '', targetPage: number) {
    const query = new URLSearchParams();
    if (value) query.set('status', value);
    if (targetPage > 1) query.set('page', String(targetPage));
    router.replace(query.size ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl font-semibold">ประกาศของฉัน</h1>
          <p className="mt-2 text-sm text-ink-soft">{company?.name}</p>
        </div>
        <Link href={company?.status === 'VERIFIED' ? '/hr/jobs/form' : '/hr/company'} className="rounded-full bg-primary px-5 py-2.5 text-sm font-semibold text-white hover:bg-primary-hover">{company?.status === 'VERIFIED' ? 'สร้างประกาศใหม่' : 'ดูสถานะบริษัท'}</Link>
      </div>

      <div role="group" aria-label="กรองตามสถานะ" className="mt-6 flex flex-wrap gap-2">
        {QUICK.map(([label, value]) => (
          <button key={label} type="button" onClick={() => { if ((status ?? '') !== value) navigate(value, 1); }} aria-pressed={(status ?? '') === value}
            className={`rounded-full border px-4 py-1.5 text-sm font-medium ${(status ?? '') === value ? 'border-primary bg-primary-soft text-primary' : 'border-border hover:bg-surface-muted'}`}>
            {label}
          </button>
        ))}
        <label className="flex items-center gap-2 text-sm">สถานะทั้งหมด<select value={status ?? ''} onChange={(event) => navigate(event.target.value as JobStatus | '', 1)} className="rounded-lg border border-border p-2">
          <option value="">ทั้งหมด</option>{Object.entries(JOB_STATUS).map(([key, value]) => <option key={key} value={key}>{value.label}{key === 'AUTO_REJECTED' ? ' (ระบบ)' : key === 'ADMIN_REJECTED' ? ' (ผู้ดูแล)' : key === 'REMOVED' ? ' (นำออก)' : ''}</option>)}</select></label>
      </div>

      <section aria-busy={!result && !error} className="mt-6">
        {error && <Notice tone="error">{error}</Notice>}
        {!result && !error && <p className="text-sm text-ink-soft">กำลังโหลด…</p>}
        {result && <p role="status" className="mb-3 text-sm text-ink-soft">ทั้งหมด {total} ประกาศ · หน้า {page} จาก {pageCount}</p>}
        {result && result.data.length === 0 && (
          <div className="rounded-xl border border-dashed border-border p-10 text-center">
            <p className="font-semibold">{total > 0 ? 'ไม่มีประกาศในหน้านี้' : status ? 'ไม่มีประกาศในสถานะนี้' : 'ยังไม่มีประกาศ'}</p>
            {total === 0 && company?.status === 'VERIFIED' && <Link href="/hr/jobs/form" className="mt-2 inline-block text-sm font-medium text-primary hover:underline">สร้างประกาศแรก</Link>}
          </div>
        )}
        {result && (pageCount > 1 || page > 1) && (
          <nav aria-label="หน้ารายการประกาศ" className="mt-6 flex justify-between gap-3">
            <button type="button" disabled={page === 1} onClick={() => navigate(status ?? '', Math.min(page - 1, pageCount))}
              className="rounded-full border border-border px-4 py-2 text-sm font-medium hover:bg-surface-muted disabled:opacity-50">หน้าก่อนหน้า</button>
            <button type="button" disabled={page >= pageCount} onClick={() => navigate(status ?? '', page + 1)}
              className="rounded-full border border-border px-4 py-2 text-sm font-medium hover:bg-surface-muted disabled:opacity-50">หน้าถัดไป</button>
          </nav>
        )}
        {result && result.data.length > 0 && (
          <ul className="space-y-3 md:hidden">
            {result.data.map((job) => (
              <li key={job.id} className={`rounded-xl border border-border bg-surface p-5 ${job.status === 'ADMIN_REJECTED' ? 'border-l-4 border-l-danger' : ''}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <h2 className="text-lg font-semibold">{jobTitleOf(job)}</h2>
                    <p className="text-sm text-ink-soft">
                      {jobLocationSummary(job)}
                    </p>
                  </div>
                  <JobStatusBadge status={job.status} />
                </div>
                <p className="mt-3 text-xs text-ink-soft">
                  {job.quota === null ? 'ยังไม่ระบุโควตา' : job.status === 'PUBLISHED' && job.quota_available !== null ? `รับแล้ว ${job.quota - job.quota_available}/${job.quota} ตำแหน่ง` : `โควตา ${job.quota} ตำแหน่ง`}
                  {job.application_deadline && ` · ปิดรับสมัคร ${formatDay(job.application_deadline)}`}
                  {job.featured && ' · Featured'}
                </p>
                <Link href={`/hr/jobs/item?id=${job.id}`} className="mt-3 inline-block text-sm font-semibold text-primary hover:underline">ดูรายละเอียด</Link>
                {(job.status === 'PUBLISHED' || job.status === 'CLOSED') && <Link href={`/hr/applicants?job_id=${job.id}`} className="ml-4 mt-3 inline-block text-sm font-semibold text-primary hover:underline">ดูผู้สมัคร</Link>}
              </li>
            ))}
          </ul>
        )}
        {!!result?.data.length && (
          <div className="hidden overflow-x-auto rounded-xl border border-border md:block">
            <table className="w-full min-w-[650px] text-left text-sm">
              <thead className="bg-surface-muted">
                <tr>
                  <th scope="col" className="p-4">ประกาศ</th>
                  <th scope="col" className="p-4">สถานะ</th>
                  <th scope="col" className="p-4">ตำแหน่ง</th>
                  <th scope="col" className="p-4">ปิดรับสมัคร</th>
                  <th className="p-4" scope="col">จัดการ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {result.data.map((job) => (
                  <tr key={job.id}>
                    <th scope="row" className={`border-l-4 p-4 font-medium ${job.status === 'ADMIN_REJECTED' ? 'border-l-danger' : 'border-l-transparent'}`}>
                      <Link href={`/hr/jobs/item?id=${job.id}`} className="text-primary hover:underline">{jobTitleOf(job)}</Link>{job.featured && <span className="ml-2 text-xs text-ink-soft">Featured</span>}
                      {job.location && <span className="mt-1 block text-xs text-ink-soft lg:hidden">{job.location}</span>}
                      <span className="mt-1 hidden text-[0.8125rem] font-normal text-ink-soft [overflow-wrap:anywhere] lg:block">
                        {jobLocationSummary(job)}
                      </span>
                    </th>
                    <td className="p-4"><JobStatusBadge status={job.status} /></td>
                    <td className="p-4">
                      {job.status !== 'PUBLISHED' ? job.quota ?? '–' : job.quota === null || job.quota_available === null ? '–' : <>
                        <span>{job.quota_available} / {job.quota} ว่าง</span>
                        {job.quota > 0 && <meter className="mt-1 block h-2 w-20" min={0} max={job.quota} value={job.quota_available} aria-label="ตำแหน่งว่าง" />}
                      </>}
                    </td>
                    <td className="p-4">{job.application_deadline ? formatDay(job.application_deadline) : '–'}</td>
                    <td className="p-4"><Link className="font-medium text-primary" href={`/hr/jobs/${job.status === 'DRAFT' ? 'form' : 'item'}?id=${job.id}`}>{job.status === 'DRAFT' ? 'แก้ไขร่าง' : job.status === 'ADMIN_REJECTED' ? 'ดูเหตุผล' : 'รายละเอียด'}</Link>
                      {(job.status === 'PUBLISHED' || job.status === 'CLOSED') && <Link className="ml-3 font-medium text-primary" href={`/hr/applicants?job_id=${job.id}`}>ผู้สมัคร</Link>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
