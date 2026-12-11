'use client';

import { X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';

/**
 * Popup กลางของเว็บ — ใช้ `<dialog>` ของเบราว์เซอร์ (`showModal`): ล็อกโฟกัสไว้ในกล่อง, กด Esc ปิด, พื้นหลังมืด
 * แทน `window.confirm/alert` ที่หน้าตาไม่เข้ากับเว็บและเลือกปุ่ม/ข้อความไม่ได้ (ผู้ใช้ขอ 11 ธ.ค. 2026)
 */
export function Modal({ open, onClose, title, children, size = 'md' }: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  size?: 'md' | 'lg';
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      // Esc ⇒ เบราว์เซอร์ส่ง cancel/close — ให้ state ภายนอกเป็นตัวตัดสิน
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      // กดพื้นหลัง (นอกกล่อง) ⇒ ปิด
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      className={`m-auto w-[calc(100%-2rem)] ${size === 'lg' ? 'max-w-2xl' : 'max-w-md'} rounded-xl bg-surface p-0 text-ink shadow-xl backdrop:bg-black/40`}
    >
      {open && (
        <div className="max-h-[85vh] overflow-y-auto p-6 [overflow-wrap:anywhere]">
          <div className="flex items-start justify-between gap-4">
            <h2 id={titleId} className="text-lg font-semibold">{title}</h2>
            <button type="button" onClick={onClose} aria-label="ปิด" className="-m-1 rounded-full p-1 text-ink-soft hover:bg-surface-muted">
              <X aria-hidden="true" className="h-5 w-5" />
            </button>
          </div>
          <div className="mt-3">{children}</div>
        </div>
      )}
    </dialog>
  );
}

export interface ConfirmOptions {
  title?: string;
  /** ข้อความปุ่มยืนยัน (ค่าเริ่มต้น "ยืนยัน") */
  confirmLabel?: string;
  /** `danger` = ปุ่มแดง สำหรับการกระทำที่ย้อนกลับไม่ได้ (ลบ ระงับ ปฏิเสธ) */
  tone?: 'primary' | 'danger';
}

type Pending = ConfirmOptions & { message: string; alertOnly: boolean; resolve: (ok: boolean) => void };

const ConfirmContext = createContext<{
  confirm: (message: string, options?: ConfirmOptions) => Promise<boolean>;
  alert: (message: string, options?: Omit<ConfirmOptions, 'tone'>) => Promise<void>;
} | null>(null);

/** ติดตั้งครั้งเดียวที่ root layout — ทุกหน้าเรียก `useConfirm()` ได้ */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const confirm = useCallback((message: string, options: ConfirmOptions = {}) =>
    new Promise<boolean>((resolve) => setPending({ ...options, message, alertOnly: false, resolve })), []);
  const alert = useCallback((message: string, options: Omit<ConfirmOptions, 'tone'> = {}) =>
    new Promise<void>((resolve) => setPending({ ...options, message, alertOnly: true, resolve: () => resolve() })), []);
  const finish = (ok: boolean) => { pending?.resolve(ok); setPending(null); };
  const danger = pending?.tone === 'danger';
  return (
    <ConfirmContext.Provider value={{ confirm, alert }}>
      {children}
      <Modal open={!!pending} onClose={() => finish(false)} title={pending?.title ?? (pending?.alertOnly ? 'แจ้งเตือน' : 'ยืนยันการดำเนินการ')}>
        <p className="whitespace-pre-line text-sm text-ink-soft">{pending?.message}</p>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          {!pending?.alertOnly && (
            <button type="button" onClick={() => finish(false)} className="rounded-full border border-border px-4 py-2 text-sm font-semibold hover:bg-surface-muted">ยกเลิก</button>
          )}
          <button type="button" autoFocus onClick={() => finish(true)}
            className={`rounded-full px-4 py-2 text-sm font-semibold text-white ${danger ? 'bg-danger hover:opacity-90' : 'bg-primary hover:bg-primary-hover'}`}>
            {pending?.confirmLabel ?? (pending?.alertOnly ? 'ตกลง' : 'ยืนยัน')}
          </button>
        </div>
      </Modal>
    </ConfirmContext.Provider>
  );
}

/** `const { confirm } = useConfirm(); if (!(await confirm('ลบ?', { tone: 'danger' }))) return;` */
export function useConfirm() {
  const context = useContext(ConfirmContext);
  if (!context) throw new Error('useConfirm ต้องอยู่ใต้ <ConfirmProvider> (app/layout.tsx)');
  return context;
}
