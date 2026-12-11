'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { Paginated } from '@internpath/contracts';
import { useAuth } from '@/auth/session';

/**
 * กราฟของหน้าภาพรวม (HR / อาจารย์) — แทนกล่องตัวเลข (อาจารย์ขอหลังนำเสนอ 2026-12-11)
 * SVG ล้วน ไม่มี dependency • สีตามลำดับ categorical ที่ตรวจด้วย validator แล้ว (CVD ΔE ≥ 11.8 คู่ติดกัน)
 * สีบางช่องคอนทราสต์ต่ำกว่า 3:1 ⇒ ทุกค่ามีตัวเลขกำกับเสมอ (legend/ป้ายท้ายแท่ง) ไม่พึ่งสีอย่างเดียว
 */
export const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];

export type ChartItem = {
  label: string;
  /** รวมยอดจากทุก path (`meta.total`) */
  paths: string[];
  href?: string;
  /** ค่าที่คำนวณจากรายการอื่น (เช่น "ยังไม่ได้ฝึก" = ทั้งหมด − ที่เหลือ) — ใช้แทน `paths` */
  derive?: (values: number[]) => number;
};

/** โหลด `meta.total` ของทุกรายการพร้อมกัน — `null` = กำลังโหลด, `'error'` = โหลดไม่สำเร็จ */
export function useTotals(items: ChartItem[], extra: string[] = []) {
  const { request } = useAuth();
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ values: number[]; extra: number[] } | 'error' | null>(null);
  const key = JSON.stringify([items.map((item) => item.paths), extra]);
  useEffect(() => {
    let active = true;
    setState(null);
    const total = (path: string) => request<Paginated<unknown>>(`${path}${path.includes('?') ? '&' : '?'}page=1&page_size=1`)
      .then((result) => result.meta.total);
    const sum = (paths: string[]) => Promise.all(paths.map(total)).then((list) => list.reduce((a, b) => a + b, 0));
    Promise.all([Promise.all(items.map((item) => sum(item.paths))), Promise.all(extra.map(total))]).then(
      ([values, extraValues]) => {
        if (!active) return;
        const all = [...values];
        items.forEach((item, index) => { if (item.derive) all[index] = Math.max(0, item.derive([...extraValues, ...values])); });
        setState({ values: all, extra: extraValues });
      },
      () => { if (active) setState('error'); },
    );
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` แทนเนื้อหาของ items/extra
  }, [request, key, revision]);
  return { state, retry: () => setRevision((value) => value + 1) };
}

function Card({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="min-w-0 rounded-xl border border-border bg-surface p-5">
      <h2 className="text-lg font-semibold">{title}</h2>
      {subtitle && <p className="mt-0.5 text-sm text-ink-soft">{subtitle}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Status({ state, retry }: { state: unknown; retry: () => void }) {
  if (state === null) return <p className="text-sm text-ink-soft" role="status">กำลังโหลด…</p>;
  return <p className="text-sm text-ink-soft" role="status">โหลดข้อมูลไม่สำเร็จ <button type="button" onClick={retry} className="font-medium text-primary hover:underline">ลองอีกครั้ง</button></p>;
}

function Row({ item, color, value, extra, active, onHover }: {
  item: ChartItem; color: string; value: number; extra?: string; active: boolean; onHover: (on: boolean) => void;
}) {
  const body = <>
    <span aria-hidden="true" className="h-3 w-3 shrink-0 rounded-sm" style={{ background: color }} />
    <span className="min-w-0 flex-1">{item.label}</span>
    <span className="tabular-nums font-semibold">{value.toLocaleString('th-TH')}</span>
    {extra && <span className="w-12 text-right tabular-nums text-ink-soft">{extra}</span>}
  </>;
  const cls = `flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${active ? 'bg-surface-muted' : ''}`;
  return <li onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)} onFocus={() => onHover(true)} onBlur={() => onHover(false)}>
    {item.href ? <Link href={item.href} className={`${cls} hover:text-primary`}>{body}</Link> : <div className={cls}>{body}</div>}
  </li>;
}

/** โดนัท — ส่วนของทั้งหมด (≤ 6 ส่วน) • กลางวงแสดงยอดรวม หรือส่วนที่ชี้อยู่ */
export function DonutChart({ title, subtitle, items, extra, totalLabel = 'ทั้งหมด', emptyText = 'ยังไม่มีข้อมูล' }: {
  title: string; subtitle?: string; items: ChartItem[]; extra?: string[]; totalLabel?: string; emptyText?: string;
}) {
  const { state, retry } = useTotals(items, extra);
  const [hover, setHover] = useState<number | null>(null);
  if (state === null || state === 'error') return <Card title={title} subtitle={subtitle}><Status state={state} retry={retry} /></Card>;
  const values = state.values;
  const total = values.reduce((a, b) => a + b, 0);
  const size = 160; const radius = 64; const width = 22; const circumference = 2 * Math.PI * radius;
  const gap = total > 0 && values.filter((v) => v > 0).length > 1 ? 2 : 0;
  let offset = 0;
  const arcs = values.map((value, index) => {
    const length = total ? (value / total) * circumference : 0;
    const arc = { index, dash: Math.max(0, length - gap), offset };
    offset += length;
    return arc;
  });
  const percent = (value: number) => (total ? `${Math.round((value / total) * 100)}%` : '0%');
  const centerValue = hover === null ? total : values[hover];
  const centerLabel = hover === null ? totalLabel : items[hover].label;
  return (
    <Card title={title} subtitle={subtitle}>
      <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-center">
        <svg viewBox={`0 0 ${size} ${size}`} className="h-40 w-40 shrink-0" role="img"
          aria-label={`${title}: ${items.map((item, i) => `${item.label} ${values[i]}`).join(', ')}`}>
          <circle cx={size / 2} cy={size / 2} r={radius} fill="none" className="stroke-surface-muted" strokeWidth={width} />
          {total > 0 && arcs.map(({ index, dash, offset: start }) => values[index] > 0 && (
            <circle key={index} cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={SERIES[index]} strokeWidth={hover === index ? width + 4 : width}
              strokeDasharray={`${dash} ${circumference - dash}`} strokeDashoffset={-start} transform={`rotate(-90 ${size / 2} ${size / 2})`}
              opacity={hover === null || hover === index ? 1 : 0.35} onMouseEnter={() => setHover(index)} onMouseLeave={() => setHover(null)}
              className="cursor-pointer transition-opacity"><title>{`${items[index].label}: ${values[index]} (${percent(values[index])})`}</title></circle>
          ))}
          <text x="50%" y="47%" textAnchor="middle" className="fill-current text-[28px] font-semibold tabular-nums">{centerValue}</text>
          <text x="50%" y="61%" textAnchor="middle" className="fill-ink-soft text-[10px]">{centerLabel.length > 18 ? `${centerLabel.slice(0, 17)}…` : centerLabel}</text>
        </svg>
        <div className="w-full min-w-0 flex-1">
          {total === 0 && <p className="mb-2 text-sm text-ink-soft">{emptyText}</p>}
          <ul className="space-y-0.5">
            {items.map((item, index) => <Row key={item.label} item={item} color={SERIES[index]} value={values[index]} extra={percent(values[index])}
              active={hover === index} onHover={(on) => setHover(on ? index : null)} />)}
          </ul>
        </div>
      </div>
    </Card>
  );
}

/** แท่งแนวนอน — เปรียบเทียบจำนวนต่อหมวด (สีเดียว; ตัวเลขท้ายแท่งทุกแถว) • แต่ละแถวกดไปหน้ารายการได้ */
export function BarChart({ title, subtitle, items, color = SERIES[0], highlight }: {
  title: string; subtitle?: string; items: ChartItem[]; color?: string;
  /** แถวที่ควรเด่นเมื่อ > 0 (เช่น ประกาศถูกตีกลับ) */
  highlight?: string[];
}) {
  const { state, retry } = useTotals(items);
  const [hover, setHover] = useState<number | null>(null);
  if (state === null || state === 'error') return <Card title={title} subtitle={subtitle}><Status state={state} retry={retry} /></Card>;
  const values = state.values;
  const max = Math.max(1, ...values);
  return (
    <Card title={title} subtitle={subtitle}>
      <ul className="space-y-2" aria-label={title}>
        {items.map((item, index) => {
          const value = values[index];
          const alert = highlight?.includes(item.label) && value > 0;
          const fill = alert ? SERIES[7] : color;
          const content = <>
            <span className="flex items-baseline justify-between gap-3 text-sm">
              <span className="min-w-0">{item.label}{alert && <span className="ml-1 text-danger-text">· ต้องแก้ไข</span>}</span>
              <span className="tabular-nums font-semibold">{value.toLocaleString('th-TH')}</span>
            </span>
            <span className="mt-1 block h-2.5 w-full rounded-full bg-surface-muted">
              <span className="block h-full rounded-full transition-[width] duration-500" title={`${item.label}: ${value}`}
                style={{ width: value ? `max(6px, ${(value / max) * 100}%)` : 0, background: fill, opacity: hover === null || hover === index ? 1 : 0.45 }} />
            </span>
          </>;
          const cls = `block rounded-lg px-2 py-1.5 ${hover === index ? 'bg-surface-muted' : ''}`;
          return <li key={item.label} onMouseEnter={() => setHover(index)} onMouseLeave={() => setHover(null)}>
            {item.href ? <Link href={item.href} className={`${cls} hover:text-primary`} onFocus={() => setHover(index)} onBlur={() => setHover(null)}>{content}</Link> : <div className={cls}>{content}</div>}
          </li>;
        })}
      </ul>
    </Card>
  );
}
