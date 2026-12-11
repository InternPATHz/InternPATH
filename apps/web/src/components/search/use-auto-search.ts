'use client';

import { useEffect, useRef } from 'react';

/** เวลารอหลังผู้ใช้หยุดพิมพ์ก่อนค้นหา — สั้นพอให้รู้สึกทันที แต่ไม่ยิง API ทุกตัวอักษร */
export const AUTO_SEARCH_DELAY_MS = 300;

/**
 * ค้นหาอัตโนมัติขณะพิมพ์: เมื่อข้อความในช่อง (`text`) ต่างจากคำที่ใช้ค้นอยู่ (`applied`)
 * และผู้ใช้หยุดพิมพ์ครบ `delay` จะเรียก `apply(ข้อความที่ trim แล้ว)`
 *
 * - กด Enter ยังค้นได้ทันที (ฟอร์มเรียก apply เอง → applied ตรงกับ text → ไม่ยิงซ้ำ)
 * - ถ้า applied เปลี่ยนจากที่อื่น (ปุ่มล้างตัวกรอง, กดย้อนกลับ) หน้าต้อง sync text ตาม
 *   ใน render เดียวกัน ตัวจับเวลาที่ค้างอยู่จะถูกยกเลิกเอง
 */
export function useAutoSearch(
  text: string,
  applied: string,
  apply: (value: string) => void,
  delay = AUTO_SEARCH_DELAY_MS,
) {
  const applyRef = useRef(apply);
  useEffect(() => {
    applyRef.current = apply;
  });

  useEffect(() => {
    const next = text.trim();
    if (next === applied.trim()) return;
    const timer = window.setTimeout(() => applyRef.current(next), delay);
    return () => window.clearTimeout(timer);
  }, [text, applied, delay]);
}
