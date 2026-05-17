'use client';

import { useState } from 'react';
import { usePostHog } from 'posthog-js/react';

function deeplyNested(x: number): number {
    if (x < 0) {
        throw new Error(`issue-50478-repro: synthetic error at x=${x}`);
    }
    return deeperStill(x - 1);
}

function deeperStill(x: number): number {
    return deeplyNested(x - 1);
}

export default function ThrowPage() {
    const [count, setCount] = useState(0);
    const ph = usePostHog();

    const onClick = () => {
        setCount((c) => c + 1);
        console.log('[repro] click; ph is', typeof ph, '__loaded:', (ph as any)?.__loaded);
        ph?.capture('repro_click', { count });
        try {
            deeplyNested(2);
        } catch (err) {
            console.log('[repro] caught err, calling captureException:', (err as Error).message);
            ph?.captureException(err);
        }
    };

    return (
        <main style={{ fontFamily: 'system-ui', padding: 24, lineHeight: 1.5 }}>
            <h1>throw page</h1>
            <p>Click the button to throw. The SDK should capture and send a $exception event.</p>
            <button onClick={onClick} style={{ padding: '8px 16px', fontSize: 16 }}>
                throw (clicked {count}x)
            </button>
        </main>
    );
}
