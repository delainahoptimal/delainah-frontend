# De-Lainah Frontend

Next.js App Router console for the currently mounted Django API. Effective permissions from the backend gate navigation and actions; backend authorization remains authoritative.

## Run locally

1. Start Django from `backend/`:

	```bash
	.venv/bin/python manage.py runserver 127.0.0.1:8000
	```

2. In `frontend/`, copy `.env.example` to `.env.local` if the API uses a different address, then run:

	```bash
	npm install
	npm run dev
	```

3. Open `http://localhost:3000`.

The Next.js server proxies `/api/backend/*` to `API_BASE_URL`. Access and refresh tokens are held in HttpOnly, SameSite cookies; the browser does not receive or store JWTs. Direct signed-storage uploads do not include the API bearer token. Configure private-bucket CORS for the web origin as described in the farm registration guide.

Set `ALLOWED_DEV_ORIGINS` in `.env.local` to a comma-separated list of additional hostnames or IP addresses used to access the development server, without a scheme or port. This only affects development HMR requests. Set `PORT` in the process environment or deployment service to change the listening port. Production hostnames are handled by DNS and the reverse proxy; `allowedDevOrigins` does not affect production.

## Implemented surfaces

- Public farmer/investor registration, login, phone/email OTP verification, password reset, and logout.
- Permission-driven dashboards, farmer registry/review/status/history, assisted registration, farms/location/photos, and farm status workflow.
- Field visits and reports, workflow history, report media attachment, field-team assignments, and encrypted offline service-request/report replay.
- Farm operations hub covering service requests, machinery availability and assignments, produce listings, procurement orders, settlements, and supply forecasts.
- KYC creation/review, required-document checklist, masked and explicitly audited raw identifier reads, and signed document upload/download.
- Users, role assignment/expiry, role permission/scope policy, custom permission catalogue, and document type management.
- Farmer archive approvals, audit search, support tickets, crop/season records, and crop activity history.
- Voice assistant at `/ai-assistant`: explicit AI-processing consent, enabled-language preferences, browser recording, private signed audio upload and confirmation, transcript review, streamed answers, spoken playback, feedback, and encrypted text-only offline retry. Backend authorization and per-language feature gates remain authoritative; an administrator must enable reviewed language/provider routes before use.

Offline entries are encrypted with AES-GCM and stored in IndexedDB. Supported replay uses the backend's stable `device_reference` contract. The mounted API has no conflict-resolution endpoint; a `409` remains visibly queued and is not silently overwritten.

The frontend intentionally omits contract-only payments, investments, financing, global search, notification management, and other routes absent from the current backend URL configuration. Voice processing, provider routing, retention, authorization, auditing, and quality gates are implemented by the backend; the frontend does not make a language production-ready or replace review of provider and privacy terms. Check `/api/v1/schema/` and the frontend implementation guides before adding modules.

## Checks

```bash
npm run lint
npm run build
```

## Automatic staging deployment

The Voice Assistant navigation is available to every signed-in account; the
backend still enforces account-owned conversation access, processing consent,
and enabled-language/provider routes.

The GitHub Actions workflow at `.github/workflows/deploy-staging.yml` deploys
this frontend when code is pushed to the `staging` branch. It targets
`/srv/delainah/staging/frontend`, matching `scripts/deploy.sh`, and builds the
Next.js app on the VPS with the staging API at `http://127.0.0.1:8000/api/v1`.

Bootstrap the VPS with `scripts/deploy.sh` first so the staging frontend
directory, `/etc/delainah/staging-frontend.env`, domain file, and systemd unit
exist. Configure these Actions secrets in this repository:

- `SSH_HOST`, `SSH_USER`, `SSH_PRIVATE_KEY`, and `SSH_KNOWN_HOSTS`;
- `SSH_PORT` optionally, defaulting to `22`.

The SSH account must have non-interactive `sudo` access. The workflow preserves
`.env.local`, `node_modules`, and `.next` during source sync, installs
dependencies, repairs retained `.next` output permissions, builds the frontend,
restarts only the staging frontend service, reloads Nginx, and checks the local
frontend response. The existing `aws.yml` production deployment is unchanged.
