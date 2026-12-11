'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { QueueTotal } from '@/components/dashboard/queue-total';
import { BarChart, DonutChart, type ChartItem } from '@/components/dashboard/charts';
import type { AdvisorApplicationItem, Paginated, UserMeResponse } from '@internpath/contracts';
import { useAuth } from '@/auth/session';
import { PAGE_SIZE } from '@/components/advisor/advisor-ui';

const students = { title: 'นักศึกษาในความดูแล', href: '/advisor/students', paths: ['/advisor-links/students'] };
/** นักศึกษาแยกตามสถานะการฝึกงาน (โดนัท) — "ยังไม่ได้ฝึก" = ทั้งหมด − กำลังฝึก − ฝึกจบแล้ว */
const STUDENTS_TOTAL = '/advisor-links/students';
const trainingStatus: ChartItem[] = [
  { label: 'กำลังฝึกงาน', paths: ['/advisor/students?training_status=IN_TRAINING'], href: '/advisor/students?training_status=IN_TRAINING' },
  { label: 'ฝึกงานเสร็จแล้ว', paths: ['/advisor/students?training_status=COMPLETED'], href: '/advisor/students?training_status=COMPLETED' },
  { label: 'ยังไม่ได้ฝึกงาน', paths: [], href: '/advisor/students', derive: ([total, inTraining, completed]) => total - inTraining - completed },
];

const cards: ChartItem[] = [
  { label: 'คำขออนุมัติฝึกงาน', href: '/advisor/approvals', paths: ['/advisor/applications?status=ADVISOR_PENDING'] },
  { label: 'นักศึกษารอตั้งรหัสผ่าน', href: '/advisor/students', paths: ['/advisor-links/students?activation=PENDING'] },
  { label: 'คำโต้แย้งผลประเมิน', href: '/advisor/evaluations', paths: ['/advisor/disputes'] },
  { label: 'รายงานปัญหาที่ยังเปิด', href: '/advisor/problem-reports', paths: ['/advisor/problem-reports?status=OPEN'] },
  { label: 'รายงานพฤติกรรมจากบริษัท', href: '/advisor/conduct-reports', paths: ['/advisor/conduct-reports?status=OPEN'] },
  { label: 'รอบันทึกผลรายวิชา', href: '/advisor/evaluations?view=pending', paths: [
    '/advisor/applications?status=EVALUATED_PASS&academic_recorded=false',
    '/advisor/applications?status=EVALUATED_FAIL&academic_recorded=false',
    '/advisor/applications?status=TERMINATED&academic_recorded=false',
  ] },
  { label: 'กรณีบริษัทไม่ประเมิน', href: '/advisor/evaluations?status=NO_EVALUATION', paths: ['/advisor/applications?status=NO_EVALUATION&academic_recorded=false'] },
];

export function AdvisorHome() {
  const { request, user } = useAuth();
  const [expanded, setExpanded] = useState(false);
  const [department, setDepartment] = useState('');
  const [flagged, setFlagged] = useState<AdvisorApplicationItem[]>([]);
  const [flagsFailed, setFlagsFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    request<UserMeResponse>('/users/me').then((me) => { if (active) setDepartment(me.advisor?.department ?? ''); }, () => {});
    return () => { active = false; };
  }, [request]);

  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1024px)');
    const loadPage = (page: number) => request<Paginated<AdvisorApplicationItem>>(
      `/advisor/applications?status=IN_PROGRESS&page_size=${PAGE_SIZE}&page=${page}`,
    );
    const firstPage = loadPage(1);
    // A resize can replace a scan while its next page is still in flight.
    let scan = 0;
    setFlagged([]);
    async function loadFlags() {
      const current = ++scan;
      const found = new Map<string, AdvisorApplicationItem>();
      setFlagsFailed(false);
      try {
        let lastPage = 1;
        for (let page = 1; page <= lastPage; page++) {
          const { data, meta } = await (page === 1 ? firstPage : loadPage(page));
          if (current !== scan) return;
          if (desktop.matches && page === 1) lastPage = Math.ceil(meta.total / meta.page_size);
          const matches = data.filter((app) => app.flagged_for_advisor);
          for (const app of matches) found.set(app.id, app);
          if (page === 1 || matches.length) setFlagged(Array.from(found.values()));
          if (data.length === 0) break;
        }
      } catch {
        if (current === scan && desktop.matches) setFlagsFailed(true);
      }
    }
    void loadFlags();
    desktop.addEventListener('change', loadFlags);
    return () => {
      scan++;
      desktop.removeEventListener('change', loadFlags);
    };
  }, [request, retry]);

  return (
    <main className="bg-surface-muted px-4 py-10 sm:px-6">
      <div className="mx-auto max-w-6xl">
        <h1 className="text-3xl font-semibold">ภาพรวมอาจารย์</h1>
        <p className="mt-2 text-ink-soft">{user?.full_name}{department && ` · ${department}`}</p>

        <QueueTotal metric={students} compact />
        {flagged.length > 0 && (
          <section className="mt-6 rounded-xl bg-tile p-6 text-white">
            <h2 className="text-xl font-semibold">การฝึกงานที่มีธงเตือน</h2>
            <ul className="mt-3 space-y-2 text-sm lg:[overflow-wrap:anywhere]">
              {(expanded ? flagged : flagged.slice(0, 2)).map((app) => (
                <li key={app.id}>
                  <Link href={`/advisor/students/item?id=${app.student_user_id}`} className="text-primary-on-dark hover:underline">
                    {app.student_name} · {app.company_name} ›
                  </Link>
                </li>
              ))}
            </ul>
            {flagged.length > 2 && <button aria-expanded={expanded} className="mt-3 text-primary-on-dark" onClick={() => setExpanded(!expanded)}>{expanded ? 'แสดงน้อยลง' : 'ดูทั้งหมด'}</button>}
          </section>
        )}
        {flagsFailed && (
          <p role="status" className="mt-4 hidden text-sm text-ink-soft lg:block">
            โหลดข้อมูลการฝึกงานที่มีธงเตือนไม่ครบ{' '}
            <button type="button" className="font-medium text-primary hover:underline" onClick={() => setRetry((value) => value + 1)}>ลองอีกครั้ง</button>
          </p>
        )}

        <div className="mt-6 grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <DonutChart title="สถานะการฝึกงานของนักศึกษา" subtitle="กดแต่ละรายการเพื่อดูรายชื่อ" items={trainingStatus}
            extra={[STUDENTS_TOTAL]} totalLabel="นักศึกษาทั้งหมด" emptyText="ยังไม่มีนักศึกษาในความดูแล" />
          <BarChart title="งานที่รอดำเนินการ" subtitle="กดเพื่อเปิดหน้าที่เกี่ยวข้อง" items={cards}
            highlight={['คำขออนุมัติฝึกงาน', 'คำโต้แย้งผลประเมิน', 'รายงานปัญหาที่ยังเปิด']} />
        </div>
      </div>
    </main>
  );
}
