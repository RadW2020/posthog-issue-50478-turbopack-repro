'use client';

import posthog from 'posthog-js';
import { PostHogProvider as Provider } from 'posthog-js/react';
import { useEffect } from 'react';

const PH_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY || 'phc_mock_project_key';
const PH_HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST || 'http://127.0.0.1:8000';

if (typeof window !== 'undefined' && !(window as any).__ph_inited) {
    (window as any).__ph_inited = true;

    // hook fetch + XMLHttpRequest to log every outbound SDK request body
    const origFetch = window.fetch.bind(window);
    window.fetch = async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : input?.url ?? '';
        const body = init?.body;
        let bodyText: string | null = null;
        try {
            if (typeof body === 'string') bodyText = body;
            else if (body instanceof Blob) bodyText = await body.text();
            else if (body instanceof FormData) bodyText = '[FormData]';
            else if (body instanceof ArrayBuffer) bodyText = '[ArrayBuffer]';
        } catch { /* ignore */ }
        if (url.includes('127.0.0.1:8000') && bodyText) {
            // eslint-disable-next-line no-console
            console.log('[PH_FETCH]' + JSON.stringify({ url, method: init?.method || 'GET', body: bodyText }));
        }
        return origFetch(input, init);
    };
    const OrigXHR = window.XMLHttpRequest;
    function HookedXHR(this: any) {
        const xhr = new OrigXHR();
        let _url = '';
        let _method = 'GET';
        const origOpen = xhr.open;
        xhr.open = function (method: string, url: string, ...rest: any[]) {
            _url = url; _method = method;
            return origOpen.call(xhr, method, url, ...rest);
        };
        const origSend = xhr.send;
        xhr.send = function (body?: any) {
            if (_url.includes('127.0.0.1:8000') && body) {
                let bodyText: string | null = null;
                try {
                    if (typeof body === 'string') bodyText = body;
                    else if (body instanceof Blob) (body as Blob).text().then((t) => {
                        // eslint-disable-next-line no-console
                        console.log('[PH_XHR]' + JSON.stringify({ url: _url, method: _method, body: t }));
                    });
                    else bodyText = String(body);
                } catch { /* */ }
                if (bodyText) {
                    // eslint-disable-next-line no-console
                    console.log('[PH_XHR]' + JSON.stringify({ url: _url, method: _method, body: bodyText }));
                }
            }
            return origSend.call(xhr, body);
        };
        return xhr;
    }
    HookedXHR.prototype = OrigXHR.prototype;
    (window as any).XMLHttpRequest = HookedXHR;
    posthog.init(PH_KEY, {
        api_host: PH_HOST,
        ui_host: PH_HOST,
        capture_pageview: false,
        autocapture: false,
        disable_session_recording: true,
        capture_exceptions: true,
        opt_out_useragent_filter: true,
        debug: true,
        // flush the request queue almost immediately so the playwright driver doesn't have
        // to wait for the default ~10s flush interval before the $exception POST goes out
        request_queue_config: { flush_interval_ms: 100 },
        before_send: (event) => {
            // eslint-disable-next-line no-console
            console.log('[PH_BEFORE_SEND_CALLED] event=' + (event?.event ?? '?'));
            try {
                // eslint-disable-next-line no-console
                console.log('[PH_EVENT]' + JSON.stringify(event));
            } catch (e) {
                // eslint-disable-next-line no-console
                console.log('[PH_EVENT_STRINGIFY_FAILED] ' + (e as Error).message);
            }
            return event;
        },
        loaded: (ph) => {
            // eslint-disable-next-line no-console
            console.log('[posthog] loaded', { has_opted_out: ph.has_opted_out_capturing?.() });
            try {
                (ph as any).on?.('eventCaptured', (event: any) => {
                    try {
                        // eslint-disable-next-line no-console
                        console.log('[PH_EVENT_CAPTURED]' + JSON.stringify(event));
                    } catch (e) {
                        // eslint-disable-next-line no-console
                        console.log('[PH_EVENT_CAPTURED_STRINGIFY_FAILED] ' + (e as Error).message);
                    }
                });
            } catch (e) {
                // eslint-disable-next-line no-console
                console.log('[PH_ON_FAILED] ' + (e as Error).message);
            }
        },
    });
}

export function PostHogProvider({ children }: { children: React.ReactNode }) {
    useEffect(() => {
        // touch to ensure init runs in any rendering mode
    }, []);
    return <Provider client={posthog}>{children}</Provider>;
}
