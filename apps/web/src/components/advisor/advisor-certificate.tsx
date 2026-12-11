'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { CertificateDownloadResponse, CertificateItem } from '@internpath/contracts';
import { useAuth } from '@/auth/session';
import { formatDate } from '@/components/student/application-ui';
import { ApiError } from '@/lib/api';

/**
 * ใบรับรองที่บริษัทออกให้นักศึกษาในความดูแล — `GET /advisor/applications/{id}/certificate` (+ `/download` → Signed URL)
 * แสดงเฉพาะใบสมัครที่จบการฝึกแล้ว • 404 = บริษัทยังไม่ออกใบ
 */
export const CERTIFICATE_STATUSES = ['EVALUATED_PASS', 'COMPLETED', 'TERMINATED', 'FAIL_DISPUTED', 'REEVALUATION_REQUESTED'];

export function AdvisorCertificate({ applicationId }: { applicationId: string }) {
  const { request } = useAuth();
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'none' } | { kind: 'error' } | { kind: 'ok'; item: CertificateItem }>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    request<CertificateItem>(`/advisor/applications/${encodeURIComponent(applicationId)}/certificate`)
      .then((item) => { if (active) setState({ kind: 'ok', item }); })
      .catch((cause) => { if (active) setState(cause instanceof ApiError && cause.status === 404 ? { kind: 'none' } : { kind: 'error' }); });
    return () => { active = false; };
  }, [request, applicationId]);

  async function download() {
    setBusy(true); setMessage('');
    try {
      const { url } = await request<CertificateDownloadResponse>(`/advisor/applications/${encodeURIComponent(applicationId)}/certificate/download`);
      window.open(url, '_blank', 'noopener');
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : 'ดาวน์โหลดไม่สำเร็จ'); }
    finally { setBusy(false); }
  }

  return (
    <section className="rounded-xl border border-border p-4 text-sm">
      <h4 className="font-semibold">ใบรับรองการฝึกงาน</h4>
      {state.kind === 'loading' && <p className="mt-1 text-ink-soft">กำลังโหลด…</p>}
      {state.kind === 'none' && <p className="mt-1 text-ink-soft">บริษัทยังไม่ได้ออกใบรับรองให้นักศึกษาคนนี้</p>}
      {state.kind === 'error' && <p className="mt-1 text-danger-text">โหลดใบรับรองไม่สำเร็จ</p>}
      {state.kind === 'ok' && <>
        <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
          <div><dt className="text-xs text-ink-soft">รหัสใบรับรอง</dt><dd className="font-mono">{state.item.certificate_code}</dd></div>
          <div><dt className="text-xs text-ink-soft">ออกเมื่อ</dt><dd>{formatDate(state.item.issued_at)}</dd></div>
          <div><dt className="text-xs text-ink-soft">ฝึกจริง</dt><dd>{state.item.actual_days} วัน</dd></div>
          <div><dt className="text-xs text-ink-soft">สถานะ</dt><dd className={state.item.status === 'VALID' ? 'text-success-text' : 'text-danger-text'}>{state.item.status === 'VALID' ? 'ใช้ได้' : 'ถูกเพิกถอน'}</dd></div>
        </dl>
        <div className="mt-3 flex flex-wrap gap-3">
          {state.item.status === 'VALID' && <button type="button" disabled={busy} onClick={() => void download()} className="font-medium text-primary hover:underline disabled:opacity-50">{busy ? 'กำลังเปิด…' : 'ดาวน์โหลด PDF'}</button>}
          <Link href={`/public/certificates?code=${encodeURIComponent(state.item.certificate_code)}`} className="font-medium text-primary hover:underline">หน้าตรวจสอบสาธารณะ ›</Link>
        </div>
        {message && <p role="alert" className="mt-2 text-danger-text">{message}</p>}
      </>}
    </section>
  );
}
