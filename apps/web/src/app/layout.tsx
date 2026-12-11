import type { Metadata } from 'next';
import { Noto_Sans_Thai } from 'next/font/google';
import { AuthProvider } from '@/auth/session';
import { ConfirmProvider } from '@/components/ui/dialog';
import './globals.css';

// README 8: Noto Sans Thai ชุดอักขระ thai + latin
const notoSansThai = Noto_Sans_Thai({
  subsets: ['thai', 'latin'],
  variable: '--font-noto-sans-thai',
  display: 'swap',
});

export const metadata: Metadata = {
  // หน้าลูกตั้งแค่ชื่อหน้า (`title: 'ค้นหางาน'`) แล้วได้ "ค้นหางาน · InternPath" — หน้าที่ไม่ตั้งได้ "InternPath"
  title: { default: 'InternPath', template: '%s · InternPath' },
  description: 'University Internship Platform',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="th" className={notoSansThai.variable}>
      <body><AuthProvider><ConfirmProvider>{children}</ConfirmProvider></AuthProvider></body>
    </html>
  );
}
