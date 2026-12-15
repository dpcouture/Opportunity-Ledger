# Internship Ledger

A self-hosted internship application tracker with user logins, packaged as a Docker container. Data is stored in a single SQLite database, with applications and uploaded files compressed (reversibly, with checksums).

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

Everything is in one SQLite database, `./data/ledger.db` (mounted into the container at `/data`):

```text
data/
├── ledger.db          # users, applications and uploaded files
├── .session_secret    # auto-generated if SESSION_SECRET is not set
└── legacy-json/       # only after upgrading: your old JSON files, kept until you delete them
```

Tables: `users`, `entries` (one row per application; `company`, `role`, `status`, `deadline` are plain
columns, the full entry is a compressed JSON blob) and `files` (one row per upload, stored compressed).

**Compression is reversible.** Each blob stores its codec (Brotli or none), original size and SHA-256 of
the original bytes. Reads decompress and verify, and refuse to serve data that fails the check. Already-compressed
files (JPEG, PNG, DOCX, ZIP, ...) are stored as-is.

### Upgrading from the JSON version

Just rebuild and start. On first start, `users.json` and `u/<id>/{entries.json,files/}` are imported into the
database in one all-or-nothing transaction, then moved to `data/legacy-json/`. Delete that folder once you have
checked everything. If an old file is damaged, the server refuses to start and changes nothing.

The even older single-user layout (`data.json` + uploads in `data/`) is still adopted by the first account you create.

On Linux the container runs as UID 1000, so if you get permission errors:
`sudo chown -R 1000:1000 data`

### Maintenance commands

```bash
docker compose exec ledger node tools/ledger-tool.js stats                     # sizes and compression savings
docker compose exec ledger node tools/ledger-tool.js verify                    # decompress + check every checksum
docker compose exec ledger node tools/ledger-tool.js backup /data/backups/ledger-$(date +%F).db   # safe while running
docker compose exec ledger node tools/ledger-tool.js export-json /data/export  # everything as plain JSON + original files
docker compose exec ledger node tools/ledger-tool.js export-entries <username> /data/entries.json
docker compose exec -e NEW_PASSWORD='...' ledger node tools/ledger-tool.js set-password <username>
docker compose exec ledger node tools/ledger-tool.js delete-user <username> --yes
```

Back up with the `backup` command (or by copying `data/ledger.db` while the app is stopped).

## Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `SESSION_SECRET` | auto | Signs login cookies. Set it to keep a fixed value. |
| `ALLOW_SIGNUP` | `false` | Let people other than the first user register. |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS. |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy (Caddy, nginx, Traefik). |
| `SQLITE_JOURNAL_MODE` | `DELETE` | Keeps everything in the single `ledger.db` file. `WAL` is faster but adds `-wal`/`-shm` files and is unreliable on Docker Desktop bind mounts. |

## Using it outside your home network

Don't just forward port 3000. Put a reverse proxy with HTTPS in front (Caddy is the easiest),
then set `COOKIE_SECURE=true` and `TRUST_PROXY=true`. Without HTTPS, passwords travel in plain text.

## Daily digest (`supervise.py`)

`supervise.py` reads a plain entries file. Export one from the database, then run it on the host (cron / systemd timer):

```bash
docker compose exec ledger node tools/ledger-tool.js export-entries <username> /data/entries-export.json
LEDGER_ENTRIES_FILE=./data/entries-export.json NTFY_TOPIC=your-long-random-topic python3 supervise.py
```

## Development without Docker

```bash
npm install
npm start        # data goes to ./data, http://localhost:3000 (needs Node 22.13+ for the built-in node:sqlite)
```
