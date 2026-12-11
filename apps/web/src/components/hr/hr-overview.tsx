'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { UserMeResponse } from '@internpath/contracts';
import { useAuth } from '@/auth/session';
import { BarChart, DonutChart, type ChartItem } from '@/components/dashboard/charts';
import { CATEGORIES } from '@/lib/categories';
import { Avatar } from '@/components/ui/avatar';
import { StatusBadge } from '@/components/ui/status-badge';
import { COMPANY_STATUS } from '@/lib/status-map';

/** ใบสมัครแยกตามขั้นตอน (โดนัท) — แต่ละส่วนกดไปคิวผู้สมัครของสถานะนั้น */
const applicationStages: ChartItem[] = [
  { label: 'รอพิจารณา', paths: ['/hr/applications?status=PENDING'], href: '/hr/applicants?status=PENDING' },
  { label: 'ส่งข้อเสนอแล้ว รอนักศึกษา', paths: ['/hr/applications?status=HR_ACCEPTED'], href: '/hr/applicants?status=HR_ACCEPTED' },
  { label: 'รออาจารย์อนุมัติ', paths: ['/hr/applications?status=ADVISOR_PENDING'], href: '/hr/applicants?status=ADVISOR_PENDING' },
  { label: 'รอยืนยันเริ่มงาน', paths: ['/hr/applications?status=ADVISOR_APPROVED'], href: '/hr/applicants?status=ADVISOR_APPROVED' },
  { label: 'กำลังฝึกงาน', paths: ['/hr/applications?status=IN_PROGRESS'], href: '/hr/applicants?status=IN_PROGRESS' },
  { label: 'ประเมินแล้ว / จบ', paths: ['/hr/applications?status=EVALUATED_PASS', '/hr/applications?status=EVALUATED_FAIL', '/hr/applications?status=COMPLETED'], href: '/hr/applicants?status=EVALUATED_PASS' },
];

/** ประกาศแยกตามสถานะ (แท่ง) */
const jobStatuses: ChartItem[] = [
  { label: 'เปิดรับสมัคร', paths: ['/hr/jobs?status=PUBLISHED'], href: '/hr/jobs?status=PUBLISHED' },
  { label: 'ร่าง', paths: ['/hr/jobs?status=DRAFT'], href: '/hr/jobs?status=DRAFT' },
  { label: 'ถูกตีกลับ', paths: ['/hr/jobs?status=ADMIN_REJECTED'], href: '/hr/jobs?status=ADMIN_REJECTED' },
  { label: 'ปิดรับแล้ว', paths: ['/hr/jobs?status=CLOSED'], href: '/hr/jobs?status=CLOSED' },
];

export function HrOverview() {
  const { request } = useAuth();
  const [me, setMe] = useState<UserMeResponse | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setError(false);
    request<UserMeResponse>('/users/me').then(
      (data) => {
        if (active) setMe(data);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [request, retry]);
  const company = me?.company;
  return (
    <main className="min-h-[65vh] bg-surface-muted px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-[66rem] [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-3xl font-semibold">ภาพรวม HR</h1>
          {company?.status === 'VERIFIED' && (
            <Link
              className="rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white"
              href="/hr/jobs/form"
            >
              สร้างประกาศใหม่
            </Link>
          )}
        </div>
        {error && (
          <button className="mt-3 text-primary" onClick={() => setRetry((r) => r + 1)}>
            โหลดข้อมูลบัญชีอีกครั้ง
          </button>
        )}
        {company && (
          <header className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface p-4">
            <Avatar name={company.name} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-semibold">{company.name}</h2>
                <StatusBadge tone={COMPANY_STATUS[company.status].tone}>
                  {COMPANY_STATUS[company.status].label}
                </StatusBadge>
              </div>
              <p className="mt-1 text-sm text-ink-soft">
                {company.member_role === 'OWNER'
                  ? 'เจ้าของบัญชีบริษัท · เห็นทุกสายงาน'
                  : `สมาชิก HR · ${company.categories?.map((code) => CATEGORIES.find((entry) => entry.id === code)?.label ?? code).join(', ') || 'ยังไม่ระบุสายงาน'}`}
              </p>
            </div>
            <Link
              className="rounded-lg border border-border px-3 py-2 text-sm font-semibold text-primary"
              href="/hr/company"
            >
              {company.status === 'VERIFIED' ? 'ดูข้อมูลบริษัท' : 'ดูสถานะบริษัท'} ›
            </Link>
          </header>
        )}
        <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <DonutChart title="ใบสมัครแยกตามขั้นตอน" subtitle="กดแต่ละรายการเพื่อเปิดคิวผู้สมัคร" items={applicationStages}
            totalLabel="ใบสมัครทั้งหมด" emptyText="ยังไม่มีใบสมัคร" />
          <BarChart title="ประกาศแยกตามสถานะ" subtitle="กดเพื่อดูรายการประกาศ" items={jobStatuses} highlight={['ถูกตีกลับ']} />
        </div>
      </div>
    </main>
  );
}
