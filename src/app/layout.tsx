import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter-tight/600.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/700.css';
import './globals.css';
export const metadata: Metadata = { title: 'CRPT Lab', description: 'Исследование, проверка и paper-торговля криптостратегиями' };
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#0A0E14' };
export default function Layout({ children }: { children: ReactNode }) { return <html lang="ru"><body>{children}</body></html>; }
