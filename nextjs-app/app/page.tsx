import Link from 'next/link';

export default function Home() {
    return (
        <main style={{ fontFamily: 'system-ui', padding: 24, lineHeight: 1.5 }}>
            <h1>issue-50478 repro</h1>
            <p>Next.js 16 + Turbopack + @posthog/nextjs-config@1.8.18 + posthog-js</p>
            <p>
                <Link href="/throw">→ trigger client-side exception</Link>
            </p>
        </main>
    );
}
