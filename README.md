# Internship Ledger

A self-hosted internship application tracker with user logins, packaged as a Docker container.

## Run it

```bash
cp .env.example .env          # optional: set SESSION_SECRET (openssl rand -hex 32)
docker compose up -d --build
```

On Windows, if `docker build` reports that it cannot connect to
`dockerDesktopLinuxEngine`, the Docker engine is not running or reachable. Start Docker Desktop,
wait until it reports that the engine is running, and make sure it is using Linux containers.
Then retry `docker compose up -d --build` (or `docker build .`). Check engine connectivity with
`docker info`.

Open `http://<server-ip>:3000`. The first visit shows **Create your account**; after that the
page is a normal login. Sign-ups are closed once the first account exists unless you set
`ALLOW_SIGNUP=true` in `.env`.

## Where data lives

Everything is in `./data` (mounted into the container at `/data`):

```text
data/
├── users.json                    # usernames + bcrypt password hashes
├── .session_secret               # auto-generated if SESSION_SECRET is not set
└── u/<user-id>/
    ├── entries.json              # that user's applications
    └── files/                    # that user's uploaded resumes etc.
```

Back up the `data/` folder and you've backed up everything.

### Upgrading from the old single-user version

Copy your old `data/` folder (with `data.json` and uploaded files) next to `docker-compose.yml`
**before the first start**, then create your account. The first account created adopts the old
`data.json` and uploads automatically.

On Linux the container runs as UID 1000, so if you get permission errors:
`sudo chown -R 1000:1000 data`

## Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `SESSION_SECRET` | auto | Signs login cookies. Set it to keep a fixed value. |
| `ALLOW_SIGNUP` | `false` | Let people other than the first user register. |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS. |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy (Caddy, nginx, Traefik). |

## Using it outside your home network

Don't just forward port 3000. Put a reverse proxy with HTTPS in front (Caddy is the easiest),
then set `COOKIE_SECURE=true` and `TRUST_PROXY=true`. Without HTTPS, passwords travel in plain text.

## Daily digest (`supervise.py`)

`supervise.py` now reads an entries file directly instead of downloading from OneDrive. Run it on the
host (cron / systemd timer) and point it at a user's file:

```bash
LEDGER_ENTRIES_FILE=./data/u/<user-id>/entries.json NTFY_TOPIC=your-long-random-topic python3 supervise.py
```

## Development without Docker

```bash
npm install
npm start        # data goes to ./data, http://localhost:3000
```
