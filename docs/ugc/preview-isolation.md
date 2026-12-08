# Vercel preview isolation

## Backend

Vercel routes all HTTP traffic through `vercel-entry.js`. Only Vercel's system environment `VERCEL_ENV=production` loads the existing application. Preview and unidentified deployments return an inert JSON 503 before importing the server, routes, startup hooks, cron handlers or database code. There is no hosted preview MongoDB connection or credential fallback. The MongoDB connection entry points also refuse non-production Vercel runtimes before opening or reusing a connection, including an attempted connection with an accidentally copied production URI.

The cron router, the scheduled production and onboarding admission checks, UGC admin routes, Apify transport, OpenAI classification and comparison, and transcription have additional runtime checks. A copied UGC flag, provider credential or request header cannot change Vercel's runtime classification. Production still checks the actual UGC connection host and database against the existing scheduled-automation settings. Local fixture simulation retains its disposable-database validation.

## Frontend

The Vercel build command generates separate routing output using the Build Output API. Production retains the existing reverse proxy to `gxp-new-backend.vercel.app`, cache rules and SPA deep links. Preview output has no network rewrite. Its browser code uses relative `/api` paths even if a production Vite API URL was copied into the build. A preview-only Content Security Policy restricts browser connections and form submissions to the same origin.

By default, preview API requests return 503. The optional non-secret Preview variable `GUIDEXPERT_PREVIEW_API=account-deletion-fixtures` enables only four static, synthetic GET and HEAD responses for the deletion workspace. Preview deploys have no real sign-in, destructive API, provider credentials or integration database. Run write-path integration checks in local disposable MongoDB with fixture providers.

## Release configuration

Vercel project settings require authenticated access. Audit the environment scopes without revealing values. Keep production MongoDB, fallback, cron and provider credentials scoped to Production. Enable Vercel's system environment variables and verify the production and preview identities are supplied automatically. The code fails closed if the deployment identity is missing. No production deployment or credential change is required for static fixture previews.

Once manually approved, release the backend first. Confirm the existing production crons and API are serving normally before releasing the frontend. For preview checks, use immutable deployment URLs. The backend root should return the isolation response and the frontend should serve its HTML, emit the preview CSP, and return the isolation response for an unconfigured API read. Do not invoke the cron URL or any destructive endpoint for hosted verification.

[Vercel system environment variables](https://vercel.com/docs/environment-variables/system-environment-variables) · [Vercel Build Output API](https://vercel.com/docs/build-output-api)
