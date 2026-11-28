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

## Railway WAF / Under Attack Mode — must be OFF for this API (root cause, 2026-11-28)

On 2026-11-28 live signup failed with "Failed to fetch" while everything else checked out: the backend was running the fixed build (`/health` returned `commit: "4d5cee7"`, `corsOrigins: 2`), `CORS_ORIGIN` was exactly the two Vercel origins, the CORS code was correct, and the same code passed a real-browser cross-origin test locally (preflight 204, POST 200 with a demo code). The failure pattern was: browser navigation `GET /health` works, but `fetch()` API calls (preflight and POST) never receive a response, and non-browser requests (`curl`) get HTTP 429 `rate limited` from `server: railway-hikari`.

That is Railway's WAF Under Attack Mode, per Railway's own docs: while it is on, the browser check is only shown to browser navigations (a `GET` whose `Accept` includes `text/html`); API calls and other non-navigation requests are turned away at the edge before they reach your service, and "protecting a domain that serves only an API blocks all of its traffic". Clearance is also scoped per domain, and `*.up.railway.app` subdomains are isolated, so passing a check on the frontend domain does not clear the API domain. A Vercel proxy does not help either — server-side calls to Railway are turned away too.

**Do not enable Under Attack Mode on this API service.** If signup ever fails with "Failed to fetch" / "Could not reach the game server" while `/health` loads in a browser, check first: Railway Dashboard → service → **Settings → Edge → Under Attack Mode** — if it shows active, click **Deactivate** (or run `railway waf under-attack disable --service <service>`). It takes effect across Railway's network within about 20 seconds. No code change can work around it: the edge blocks the request before the app ever sees it.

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
