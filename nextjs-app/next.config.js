const { withPostHogConfig } = require('@posthog/nextjs-config');

const PH_HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST || 'http://127.0.0.1:8000';
const PH_PROJECT_ID = process.env.POSTHOG_PROJECT_ID || '1';
const PH_PERSONAL_API_KEY = process.env.POSTHOG_PERSONAL_API_KEY || 'mock-personal-api-key';

/** @type {import('next').NextConfig} */
const nextConfig = {
    reactStrictMode: false,
    productionBrowserSourceMaps: true,
};

module.exports = withPostHogConfig(nextConfig, {
    personalApiKey: PH_PERSONAL_API_KEY,
    projectId: PH_PROJECT_ID,
    host: PH_HOST,
    logLevel: 'debug',
    sourcemaps: {
        enabled: true,
        deleteAfterUpload: false,
    },
});
