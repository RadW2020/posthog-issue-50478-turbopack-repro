import type { Metadata } from 'next';
import { PostHogProvider } from './posthog-provider';

export const metadata: Metadata = {
    title: 'issue-50478 repro',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
    return (
        <html lang="en">
            <body>
                <PostHogProvider>{children}</PostHogProvider>
            </body>
        </html>
    );
}
