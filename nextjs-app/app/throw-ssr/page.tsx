// Server Component (no 'use client') — throws during server-side rendering.
// Marked dynamic so it isn't pre-rendered at build time; the throw fires per request.

export const dynamic = 'force-dynamic';

function ssrTrigger() {
    throw new Error('issue-50478-repro: SSR-thrown synthetic error');
}

export default function ThrowSsrPage() {
    ssrTrigger();
    return <main>this never renders</main>;
}
