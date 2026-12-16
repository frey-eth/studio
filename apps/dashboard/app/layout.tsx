import type { ReactNode } from 'react';
import './globals.css';
import { Toaster } from '@/components/ui/sonner';

export const metadata = { title: 'Yelio Video Factory' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="vi" className="dark">
      <body>
        {children}
        <Toaster richColors position="top-center" />
      </body>
    </html>
  );
}
