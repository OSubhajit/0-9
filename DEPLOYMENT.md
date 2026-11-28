# Number Game 0–9 — deployment notes

This branch is the standalone deployment build. It keeps the existing React player/admin interface and game actions while replacing the Hatch runtime with a Vite frontend, a Bun/Elysia API, and PostgreSQL through Drizzle ORM.

## Deploy the API and database on Railway

1. Create a PostgreSQL service in Railway.
2. Create a service from this GitHub repository and select branch `deployment/postgres-migration`.
3. Use the repository root as the service root. Railway reads `railway.json`.
4. Add these service variables:
   - `DATABASE_URL`: reference the Railway PostgreSQL service's connection URL.
   - `ADMIN_PHONE`: the admin phone number for this test environment.
   - `ADMIN_PASSWORD`: a new, strong admin password. Do not reuse the value that was previously committed to the public repository.
   - `CORS_ORIGIN`: the exact Vercel frontend origins, comma-separated, no trailing slashes, for example `https://0-9-olive.vercel.app,https://0-9-0-9.vercel.app`. The server normalises trailing slashes, but the origins must otherwise match exactly. If this is wrong, browsers block every API call with a CORS error even though the API itself is healthy.
   - `PGSSL`: leave unset for Railway's private PostgreSQL connection; set to `require` only if your selected database endpoint requires TLS.
5. Deploy. The start command runs `drizzle-kit migrate` before starting the API.
6. Confirm the Railway service health endpoint returns JSON with `ok: true` at `/health`.

## Deploy the frontend on Vercel

1. Import the same GitHub repository.
2. Select branch `deployment/postgres-migration` as the **production branch** (Vercel Dashboard → Settings → Git). As of 2026-11-28 the project production branch was `main`, so production deploys were serving `main`, not this branch.
3. Keep the project root at the repository root.
4. Vercel uses `vercel.json`: `bun install --frozen-lockfile`, `bun run build`, output `client/dist`. The build also runs `tsc --noEmit` first.
5. Add the environment variable `VITE_API_URL` with the Railway API public URL, without a trailing slash, for **both production and preview** targets. It is inlined at build time: changing it requires a redeploy, and a build with it empty cannot reach the API at all (the app now fails loudly with that message instead of silently posting to Vercel itself).
6. Deploy, then set the deployed Vercel origin as Railway's `CORS_ORIGIN` and redeploy the API if needed.
7. Vercel Deployment Protection (SSO) is on for preview deployments: `*.vercel.app` preview URLs redirect anonymous visitors to Vercel login. The production domain is unaffected. Turn it off in Vercel Dashboard → Settings → Deployment Protection if a preview URL must be publicly reachable.

## Important test-mode limitations

- OTP is still displayed by the application for testing; no SMS provider is connected.
- Top-ups, winnings, and withdrawals are simulated. No real payments or payouts are processed.
- The current password hashing and game settlement logic are not approved for real-money production use.
- Do not enable real-money play or connect payment/payout providers until authentication, concurrency, financial controls, legal requirements, and security review are completed.
- The repository was public and its earlier Git history contained an admin credential. Changing the current source to environment variables does not erase that old history. Rotate the old credential and consider making the repository private or rewriting history before wider sharing.
