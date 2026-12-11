'use client';

import { useEffect, useState } from 'react';
import type { AdminUserListItem, Paginated } from '@internpath/contracts';
import { useAuth } from '@/auth/session';
import { FilterSelect, Notice } from '@/components/admin/filter-fields';
import { Modal, useConfirm } from '@/components/ui/dialog';
import { ROLE_LABEL, USER_STATUS_LABEL, labelOf } from '@/lib/status-map';
import { universityLabel, useUniversityOptions } from './use-universities';
import { useAutoSearch } from '@/components/search/use-auto-search';

const roles: Array<[string, string]> = [['', 'ทุกบทบาท'], ['STUDENT', 'นักศึกษา'], ['ADVISOR', 'อาจารย์'], ['COMPANY_HR', 'HR'], ['PLATFORM_ADMIN', 'Admin']];
const statuses: Array<[string, string]> = [['', 'ทุกสถานะ'], ['ACTIVE', 'ใช้งานอยู่'], ['PENDING_EMAIL', 'รอยืนยันอีเมล'], ['PENDING_APPROVAL', 'รออนุมัติ'], ['SUSPENDED', 'ถูกระงับ']];

/** รหัสที่แสดงแทน UUID ตามบทบาท (Admin ไม่มีรหัส) */
function displayCode(item: AdminUserListItem): string {
  return item.student_code || item.advisor_code || item.company_registration_no || '';
}
function codeLabel(item: AdminUserListItem): string {
  return item.student_code ? 'รหัสนักศึกษา' : item.advisor_code ? 'รหัสอาจารย์' : 'เลขทะเบียนนิติบุคคล';
}

export function AdminUsers() {
  const { request, user } = useAuth();
  const { confirm } = useConfirm();
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [status, setStatus] = useState('');
  const [universityId, setUniversityId] = useState('');
  const universityOptions = useUniversityOptions();
  const [page, setPage] = useState(1);
  useAutoSearch(search, q, (value) => { setQ(value); setPage(1); });
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<Paginated<AdminUserListItem> | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [actionId, setActionId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  /** ข้อผิดพลาดของการกระทำใน popup — แสดงในกล่อง ไม่ใช่บนหัวหน้า (ผู้ใช้มองไม่เห็นเมื่อ popup เปิดอยู่) */
  const [dialogError, setDialogError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setActionId(null);
    const query = new URLSearchParams({ page: String(page) });
    if (q) query.set('q', q);
    if (role) query.set('role', role);
    if (status) query.set('status', status);
    if (universityId) query.set('university_id', universityId);
    request<Paginated<AdminUserListItem>>(`/admin/users?${query}`)
      .then((data) => { if (active) { setResult(data); setError(''); } })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : 'โหลดรายชื่อผู้ใช้ไม่สำเร็จ'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [request, q, role, status, universityId, page, reload]);

  async function changeStatus(item: AdminUserListItem) {
    const action = item.status === 'SUSPENDED' ? 'unsuspend' : 'suspend';
    if (action === 'suspend' && !reason.trim()) { setDialogError('กรุณาระบุเหตุผลที่ระงับบัญชี'); return; }
    const ok = await confirm(`${action === 'suspend' ? 'ระงับ' : 'ยกเลิกการระงับ'}บัญชี ${item.full_name} · ${item.email}?`, {
      confirmLabel: action === 'suspend' ? 'ระงับบัญชี' : 'ยกเลิกการระงับ',
      tone: action === 'suspend' ? 'danger' : 'primary',
    });
    if (!ok) return;
    setBusy(true); setDialogError(''); setError(''); setNotice('');
    try {
      await request(`/admin/users/${item.id}/actions/${action}`, { method: 'POST', body: action === 'suspend' ? { reason: reason.trim() } : {} });
      setNotice(action === 'suspend' ? 'ระงับบัญชีแล้ว' : 'ยกเลิกการระงับบัญชีแล้ว');
      setReason(''); setActionId(null); setSelectedId(''); setReload((value) => value + 1);
    } catch (cause) { setDialogError(cause instanceof Error ? cause.message : 'เปลี่ยนสถานะไม่สำเร็จ'); }
    finally { setBusy(false); }
  }

  const selected = result?.data.find((item) => item.id === selectedId);
  const lastPage = Math.max(1, Math.ceil((result?.meta.total ?? 0) / 20));
  return <div className="space-y-5">
    <div><h1 className="text-2xl font-semibold">ผู้ใช้</h1><p className="mt-1 text-sm text-ink-soft">ค้นหาบัญชี ตรวจสถานะ และจัดการการระงับบัญชี</p></div>
    {error && <Notice tone="error">{error}</Notice>}{notice && <Notice tone="success">{notice}</Notice>}
    <div className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-surface p-4">
      <form onSubmit={(event) => { event.preventDefault(); setQ(search.trim()); setPage(1); }} className="flex min-w-64 flex-1 items-end gap-2">
        <label className="flex-1 text-sm">ชื่อ อีเมล หรือรหัส (นักศึกษา/อาจารย์/เลขทะเบียนบริษัท)<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} maxLength={100} className="mt-1 w-full rounded-lg border border-border px-3 py-2 text-sm" /></label>
      </form>
      <span className="text-sm text-ink-soft">{result && `พบ ${result.meta.total} บัญชี`}</span>
      {(q || role || status || universityId || search) && <button className="text-sm text-primary" onClick={() => { setQ(''); setSearch(''); setRole(''); setStatus(''); setUniversityId(''); setPage(1); }}>ล้างตัวกรอง</button>}
      <FilterSelect label="บทบาท" value={role} options={roles} onChange={(value) => { setRole(value); setPage(1); }} />
      <FilterSelect label="สถานะ" value={status} options={statuses} onChange={(value) => { setStatus(value); setPage(1); }} />
      <FilterSelect label="มหาวิทยาลัย" value={universityId} options={universityOptions} onChange={(value) => { setUniversityId(value); setPage(1); }} />
    </div>
    <div className="rounded-xl border border-border bg-surface p-4">
      {loading ? <p className="text-sm text-ink-soft">กำลังโหลด…</p> : !result?.data.length ? <p className="text-sm text-ink-soft">ไม่พบบัญชีที่ตรงกับตัวกรอง</p> :
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead className="bg-surface-muted text-ink-soft"><tr>{['ชื่อและอีเมล', 'บทบาท', 'สถานะ', 'มหาวิทยาลัย', 'รหัส', 'จัดการ'].map((label) => <th key={label} scope="col" className="p-3">{label}</th>)}</tr></thead>
          <tbody className="divide-y divide-border">{result.data.map((item) => <tr key={item.id} className={item.id === selectedId ? 'bg-primary-soft' : ''}>
            <th scope="row" className="max-w-xs p-3 [overflow-wrap:anywhere]">{item.full_name}<span className="block font-normal text-ink-soft">{item.email}</span></th>
            <td className="p-3">{labelOf(ROLE_LABEL, item.role)}</td><td className="p-3">{labelOf(USER_STATUS_LABEL, item.status)}</td><td className="p-3">{item.university_name || '—'}</td><td className="p-3 font-mono text-xs">{displayCode(item) || '—'}</td>
            <td className="p-3"><button aria-label={`จัดการ ${item.full_name} ${item.email}`} onClick={() => { setSelectedId(item.id); setActionId(null); setReason(''); setDialogError(''); }} className="text-primary hover:underline">จัดการ</button></td>
          </tr>)}</tbody>
        </table></div>}
      <Modal open={!loading && !!selected} onClose={() => { setSelectedId(''); setActionId(null); }} title={selected?.full_name ?? ''}>
      {selected && <section aria-label="รายละเอียดบัญชีที่เลือก" className="space-y-3">
        {dialogError && <Notice tone="error">{dialogError}</Notice>}
        <p className="text-sm">{selected.email} · {labelOf(ROLE_LABEL, selected.role)} · {labelOf(USER_STATUS_LABEL, selected.status)}</p>
        {(displayCode(selected) || selected.university_name) && <p className="text-xs text-ink-soft">{displayCode(selected) && <>{codeLabel(selected)} <span className="font-mono">{displayCode(selected)}</span></>}{displayCode(selected) && selected.university_name && ' · '}{selected.university_name && <>{universityLabel(selected.university_name)}</>}</p>}
        <div className="flex flex-wrap gap-3 text-sm">
          {selected.role === 'STUDENT' && selected.status === 'ACTIVE' && <a className="text-primary" href={`/admin/advisors?${new URLSearchParams({ student: selected.id, code: selected.student_code || selected.email })}#move-student`}>ย้ายอาจารย์</a>}
          {selected.id === user?.id && <p className="text-ink-soft">บัญชีของคุณเอง — ระงับตัวเองไม่ได้</p>}
          {selected.id !== user?.id && selected.status === 'ACTIVE' && actionId !== selected.id && <button className="text-danger-text" onClick={() => setActionId(selected.id)}>ระงับบัญชี</button>}
          {selected.id !== user?.id && selected.status === 'SUSPENDED' && <button disabled={busy} className="text-primary" onClick={() => void changeStatus(selected)}>ยกเลิกการระงับ</button>}
        </div>
        {actionId === selected.id && <form onSubmit={(event) => { event.preventDefault(); void changeStatus(selected); }} className="flex flex-wrap items-end gap-3 text-sm">
          <label>เหตุผลที่ระงับบัญชี<input required maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} className="block rounded-lg border border-border p-2" /></label>
          <button disabled={busy || !reason.trim()} className="rounded-lg bg-danger px-3 py-2 text-white disabled:opacity-50">ระงับบัญชี</button><button type="button" onClick={() => setActionId(null)}>ยกเลิก</button>
        </form>}
      </section>}
      </Modal>
      {lastPage > 1 && <div className="mt-4 flex items-center justify-end gap-3 text-sm"><button disabled={page <= 1} onClick={() => setPage(page - 1)} className="disabled:opacity-40">ก่อนหน้า</button><span>{page} / {lastPage}</span><button disabled={page >= lastPage} onClick={() => setPage(page + 1)} className="disabled:opacity-40">ถัดไป</button></div>}
    </div>
  </div>;
}
