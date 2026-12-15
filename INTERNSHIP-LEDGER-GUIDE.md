# Opportunity Ledger — The Complete Beginner's Guide

A plain-English guide to what this app is, how it works, how to install it, and how to keep it running.
No prior web-development experience assumed.

> **How this guide was made:** it's based on reading every file in the project. I also ran the server and the
> digest script to confirm the first-run flow, the data layout, the password-reset command, and the two
> digest bugs described in [Known issues](#11-known-issues--quirks-read-this-before-trusting-the-digest).

---

## Table of contents

1. [What is this app?](#1-what-is-this-app)
2. [Jargon cheat-sheet](#2-jargon-cheat-sheet)
3. [What's in the project folder](#3-whats-in-the-project-folder)
4. [How it works (the big picture)](#4-how-it-works-the-big-picture)
5. [Using the app (the daily workflow)](#5-using-the-app-the-daily-workflow)
6. [Your data: where it lives and what it looks like](#6-your-data-where-it-lives-and-what-it-looks-like)
7. [Installation](#7-installation)
8. [The daily digest (`supervise.py`)](#8-the-daily-digest-supervisepy)
9. [Routine maintenance](#9-routine-maintenance)
10. [Making changes to the code](#10-making-changes-to-the-code)
11. [Known issues & quirks](#11-known-issues--quirks-read-this-before-trusting-the-digest)
12. [Troubleshooting](#12-troubleshooting)
13. [Command cheat-sheet](#13-command-cheat-sheet)
14. [License](#14-license)

---

## 1. What is this app?

**Opportunity Ledger** is a small, self-hosted website for tracking internship applications. "Self-hosted" means
you run it on a computer you control (a Raspberry Pi, an old laptop, a home server) instead of signing up
for someone else's service. You open it in any web browser on your network.

**What it does**

- Keeps a list of applications, each with a status (Planned → Applied → Assessed → Interview → Offer, or Rejected / Withdrew).
- Stores details per application: deadlines, contact person, pay, location, job description, notes, uploaded files (resume, cover letter, etc.).
- Shows everything on a **month calendar** (applied dates, deadlines, follow-ups).
- Supports **multiple user accounts**, each with a completely separate list.
- Optionally sends a **daily to-do digest** to your phone (via a separate Python script).

**What it is made of**

| Piece | Technology | Plain-English role |
|---|---|---|
| Backend (server) | Node.js + Express 5 | The program that stays running, handles logins, and reads/writes your data |
| Frontend (what you see) | Plain HTML, CSS, JavaScript | The web pages. No framework, no build step |
| Storage | SQLite database (`data/ledger.db`) | One file holds every account, application and uploaded file. Entries and uploads are stored compressed (Brotli) with a checksum, and can be exported back to plain files at any time |
| Packaging | Docker (recommended) | Bundles the app so it runs the same everywhere |
| Digest | Python 3 script + ntfy.sh | Optional daily phone notification |

---

## 2. Jargon cheat-sheet

| Term | Meaning |
|---|---|
| **Node.js** | A tool that runs JavaScript outside the browser. The server is written in it. |
| **Express** | A popular library for Node.js that makes it easy to build web servers. |
| **npm** | Node's package manager. `npm install` downloads the libraries listed in `package.json`. |
| **Docker / container** | A sealed box containing the app plus everything it needs. You start/stop the box instead of installing things by hand. |
| **Docker Compose** | A tool that reads `docker-compose.yml` so one command (`docker compose up`) sets up the container the way you want. |
| **Volume** | A folder shared between your computer and the container, so data survives when the container is rebuilt. Here: `./data`. |
| **JSON** | A plain-text format for structured data (`{"company": "Acme"}`). You can open it in any text editor. |
| **API / endpoint** | A URL the frontend calls to get or save data (e.g. `/api/entries`). |
| **Session / cookie** | After you log in, your browser holds a small signed token so the server remembers you. |
| **bcrypt hash** | A scrambled, one-way version of your password. The real password is never stored. |
| **Environment variable** | A setting passed to a program from outside (like `ALLOW_SIGNUP=true`). Here they live in a `.env` file. |
| **Reverse proxy** | A front-door program (Caddy, nginx) that adds HTTPS in front of an app. Needed if you expose this to the internet. |
| **cron** | A Linux scheduler. Used to run the digest script every morning. |
| **ntfy** | A free service that pushes text messages to a phone app via a "topic" name. |

---

## 3. What's in the project folder

```text
internship-ledger/
├── server.js             ← The backend. Logins, saving data, file uploads. (the "brain")
├── db.js                 ← Database layer: tables, queries, and the one-time import of old JSON data
├── codec.js              ← Compression + checksums for stored entries and files
├── tools/ledger-tool.js  ← Maintenance commands: stats, verify, export, backup, password reset
├── package.json          ← Lists the app's libraries and the `npm start` command
├── package-lock.json     ← Exact library versions. Commit it; don't edit or delete it
├── Dockerfile            ← Recipe for building the container image
├── docker-compose.yml    ← How to run that image (port, settings, data folder)
├── .env.example          ← Template for your settings; copy to `.env`
├── .dockerignore         ← Files kept OUT of the Docker image
├── .gitignore            ← Files kept OUT of Git (data/, .env, node_modules/)
├── .gitattributes        ← Line-ending normalization for Git
├── supervise.py          ← Optional daily digest → phone notification
├── README.md             ← Short original readme
├── LICENSE               ← MIT license
└── public/               ← Everything the browser downloads (the "face")
    ├── index.html        ← Main page: the ledger list
    ├── script.js         ← All the main page's logic (add, edit, filter, upload, drag)
    ├── styles.css        ← Main page's look (dark theme, colors)
    ├── calendar.html     ← Calendar page (its own CSS + JS are inside the file)
    └── login.html        ← Sign-in / create-account page (CSS + JS inside the file)
```

**Folders that appear after you run it** (not in the zip, and git-ignored):

| Folder | Created by | What it is |
|---|---|---|
| `data/` | The app | **All your data.** Back this up. |
| `node_modules/` | `npm install` | Downloaded libraries. Safe to delete; `npm install` recreates it. |

**Reading order if you want to understand the code:** `server.js` (top to bottom) → `public/script.js` →
`public/calendar.html` → `supervise.py`. Each is well under 500 lines.

---

## 4. How it works (the big picture)

### 4.1 The architecture

```text
 ┌────────────────────────── your browser ──────────────────────────┐
 │  login.html      index.html + script.js        calendar.html     │
 └───────┬──────────────────┬──────────────────────────┬────────────┘
         │  HTTP requests (JSON)                        │
         ▼                  ▼                           ▼
 ┌─────────────────────── server.js (Express) ──────────────────────┐
 │  1. Public:   /api/auth/*  (status, register, login, logout, me) │
 │               /login.html                                        │
 │  ── login wall (requireAuth) ─────────────────────────────────── │
 │  2. Private:  static pages from public/                          │
 │               /api/entries      (read / save the list)           │
 │               /api/upload, /data/<file>, /api/files/<file>       │
 └───────────────────────────────┬──────────────────────────────────┘
                                 ▼
                        data/ledger.db  (SQLite)
```

Key design ideas:

- **Everything after the login wall requires a session.** Not logged in → API calls get `401`, page visits redirect to `/login.html`.
- **Only the `public/` folder is served to browsers.** Your server code and `data/` aren't reachable by URL.
- **Each user is isolated.** Every database query is filtered by the logged-in user's ID, so one user can never read another's entries or files.
- **One SQLite database.** `data/ledger.db` holds users, entries and uploaded files. Every save is a database *transaction*: it either fully happens or not at all, so a crash mid-save can't leave half-written data. Entries and files are stored **compressed** and are decompressed (and checksum-verified) when read.

### 4.2 Follow one click: "Log it"

1. You type `Acme` / `Software Intern` and click **Log it**.
2. `script.js` → `addEntry('applied')` builds an entry object (ID, company, role, today's date, empty fields).
3. The entry is added to the **front** of the in-memory `entries` array.
4. `saveEntries()` copies the whole array into your browser's `localStorage` (a backup), then `POST`s it to `/api/entries`.
5. `server.js` checks you're logged in, then replaces your rows in the `entries` table with the array it received (only entries that actually changed are re-compressed and rewritten).
6. The page re-renders the list.

> **Important mental model:** the browser holds the *whole list* and sends the *whole list* back on every change.
> The server doesn't merge anything; it just stores what it's given. (See [Known issues](#11-known-issues--quirks-read-this-before-trusting-the-digest) for what this means.)

### 4.3 Follow a login

1. First ever visit → `login.html` asks `/api/auth/status`. No users exist → it shows **Create your account**.
2. Submit → `POST /api/auth/register` validates the username (3–32 chars: letters, numbers, `.` `_` `-`) and password (8–200 chars), stores a bcrypt hash in the `users` table, and logs you in.
3. Login sets a signed cookie named `ledger_session`, valid for **30 days**.
4. **Sign-ups close after the first account** unless `ALLOW_SIGNUP=true`.
5. Login/register are **rate-limited** to 15 attempts per 15 minutes per IP address.

### 4.4 The API reference

| Method & URL | Login needed? | What it does |
|---|---|---|
| `GET /api/auth/status` | No | `{hasUsers, signupOpen}`. Also used by the Docker health check. |
| `GET /api/auth/me` | Yes | Returns your username |
| `POST /api/auth/register` | No (if sign-up open) | Create account + log in |
| `POST /api/auth/login` | No | Log in |
| `POST /api/auth/logout` | No | Clear the session |
| `GET /api/entries` | Yes | Your whole list as a JSON array |
| `POST /api/entries` | Yes | **Replace** your whole list with the array in the request (max 2 MB) |
| `POST /api/upload` | Yes | Upload one file (field name `file`, max 10 MB) |
| `GET /data/<name>` | Yes | View one of *your* uploaded files |
| `GET /api/files/<name>` | Yes | Download one of your files |
| `DELETE /api/files/<name>?entryId=…` | Yes | Un-attach a file from an entry, and delete it if nothing else uses it |
| `GET /api/files` | Yes | List your uploaded filenames (the UI doesn't currently use it) |

### 4.5 The three web pages

| Page | What it does |
|---|---|
| **`login.html`** | One form that switches between "Sign in" and "Create account". Self-contained. |
| **`index.html` + `script.js` + `styles.css`** | The ledger: quick-add bar, stats, status tabs, expandable rows, drag to reorder, file upload. |
| **`calendar.html`** | **Read-only** month view. Fetches `/api/entries` and plots five event types: Applied, Deadline, Plan to apply, Last contact, Planned follow-up. Click a day to see events; click an event for full details. Left/right arrow keys change month. Supports light and dark mode. |

---

## 5. Using the app (the daily workflow)

### 5.1 Adding an application

The bar at the top has **Company**, **Role (optional)**, and two buttons:

| Action | Result |
|---|---|
| **Log it** (or press Enter in the Role box) | Adds the entry as **Applied**, date applied = today |
| **Plan it** | Adds it as **Planned** ("I intend to apply"), no applied date |
| Type `Acme - Intern` or `Acme @ Intern` in Company and leave Role blank | Splits into company + role automatically |

> The split also triggers on " at " — so a company literally named something like "Look at Me Inc" would be split. If that happens, fill in the Role box (even with a space-free dash) or fix it in the row afterwards.

### 5.2 The status lifecycle

| Status (shown) | Internal key | Meaning |
|---|---|---|
| Planned | `planned` | You intend to apply; not submitted yet |
| Applied | `applied` | Submitted |
| Assessed | `assesed` ⚠️ | Online assessment received/in progress |
| Intvw | `interview` | Interview stage |
| Offer | `offer` | Offer received |
| Rej | `rejected` | Rejected |
| Withdrew | `withdrawn` | You withdrew |

> ⚠️ The internal key `assesed` is **spelled with one "s" everywhere** in the code and in saved data. That's consistent, so it works. **Do not "fix" the spelling in just one place** — see [§10](#10-making-changes-to-the-code).

Changing an entry to **Applied** auto-fills "Date applied" with today if it was empty.

### 5.3 Editing an entry

1. **Click a row** to expand it.
2. Click a status button to change status, or edit any field.
3. **Fields save when you click out of them** (text/date fields) or immediately (dropdowns/status). A small **"saved ✓"** appears. If you type and close the tab without clicking elsewhere, that last edit may not save.

Fields available: Company, Role, Target apply date, Date applied, Application deadline, Last contact, Expected contact, Location, Work mode (Remote/Hybrid/On-site), Pay/stipend, Source, POC name, POC details, Link, Role description, Notes, Files.

### 5.4 Files

Expand a row → **Upload file** (max 10 MB). Files are stored per-user, with a timestamp prefix added to the name (`1733100000000-resume.pdf`). Click a filename to open it in a new tab; **Remove** un-attaches and deletes it.

### 5.5 Other features

- **Tabs** filter by status; the number is the count. Greyed-out tabs are empty.
- **Stats** (top right): *total* = everything; *active* = not rejected/withdrawn/planned; *talking* = assessed + interview + offer.
- **Flags on rows:** "due Xd" appears when a deadline is within 7 days; "contact Xd ago" from last contact; "Xd ago" since applied.
- **Drag to reorder:** grab the `⋮⋮` handle and drop onto another row. This **swaps** the two rows' positions (it doesn't insert). The order is saved.
- **Calendar:** the **Go to Calendar** button in the header.
- **Log out:** button in the header.

---

## 6. Your data: where it lives and what it looks like

```text
data/
├── ledger.db                      # EVERYTHING: users, applications, uploaded files
├── .session_secret                # auto-generated cookie-signing key (if SESSION_SECRET unset)
└── legacy-json/                   # only after upgrading: your old JSON files, kept as a safety net
```

> **Back up `data/ledger.db` and you've backed up everything** (see [9.2](#92-back-up-and-restore)).

**What's inside the database**

| Table | One row per | Notes |
|---|---|---|
| `users` | account | username, bcrypt hash |
| `entries` | application | The full entry is a compressed JSON blob (`data`). `company`, `role`, `status`, `deadline` are also kept as plain columns so you can query them with SQL |
| `files` | uploaded file | Compressed bytes (`data`), original size, SHA-256 of the original |

**Compression is reversible.** Every blob records its codec (`br` = Brotli, or `none`), its original size and the SHA-256 of the original bytes. Reading a blob decompresses it and checks both; if anything doesn't match, the server refuses to serve it instead of handing you damaged data. Files that are already compressed (JPEG, PNG, DOCX, ZIP, ...) and tiny values are stored as-is (`none`) because compressing them would not help. `node tools/ledger-tool.js export-json <dir>` writes everything back out as plain, uncompressed `users.json`, `entries.json` and original files.

**Will your data survive a container crash?** Yes, normally. The database lives in the host's `./data` folder, separate from the container, so restarting or rebuilding the container does not erase it, and SQLite's journal rolls back any half-finished write after a crash. An edit that had not finished saving when the crash happened may be lost, and a failure of the host's disk can lose everything. Keep regular backups somewhere else.

### One entry in `entries.json`

```json
{
  "id": "e1733100000000k3j9x",
  "company": "Acme",
  "role": "Software Intern",
  "status": "applied",
  "dateApplied": "2026-10-01",
  "targetApplyDate": "",
  "deadline": "",
  "roleDescription": "",
  "location": "Boston, MA",
  "workMode": "hybrid",
  "salary": "$28/hr",
  "link": "https://example.com/jobs/123",
  "poc": "Jane Doe",
  "pocDetails": "jane@example.com",
  "lastContact": "2026-10-15",
  "plannedContact": "",
  "source": "LinkedIn",
  "notes": "",
  "files": ["1733100000000-resume.pdf"]
}
```

| Field | Format | Notes |
|---|---|---|
| `id` | `e` + timestamp + random | Created by the browser; used to find the entry. The timestamp part is used by the calendar's date workaround. |
| `status` | one of the keys in §5.2 | |
| All dates | `YYYY-MM-DD` text | Empty string = not set |
| `files` | list of stored filenames | Must match names in the `files` table |

You can't open `ledger.db` in a text editor, but you can inspect it with any SQLite tool (e.g. `sqlite3 data/ledger.db "SELECT company, role, status, deadline FROM entries"`) or dump a user's entries as plain JSON with `export-entries` (see 9.9). Avoid editing the database by hand while the server is running; take a backup first.

---

## 7. Installation

### Option A — Docker (recommended)

**You need:** a computer or Raspberry Pi with Docker and the Docker Compose plugin installed. (Install Docker from the official docs for your system; on Raspberry Pi OS use a 64-bit image.) Check with:

```bash
docker --version
docker compose version
```

**Steps**

```bash
# 1. Get the project folder onto the machine (unzip it) and go inside
unzip internship-ledger.zip
cd internship-ledger

# 2. Create your settings file
cp .env.example .env

# 3. (Recommended) generate a secret and paste it after SESSION_SECRET= in .env
openssl rand -hex 32

# 4. Build and start it in the background
docker compose up -d --build
```

**Then:** open `http://<that-machine's-IP>:3000` (or `http://localhost:3000` on the same machine). You'll see
**Create your account**. Make one. That's it.

*Find a Raspberry Pi's IP:* run `hostname -I` on it.

The container is set to `restart: unless-stopped`, so it starts again after reboots.

**Linux permissions note:** the container runs as user ID 1000. If you see permission errors about `data/`:

```bash
sudo chown -R 1000:1000 data
```

### Option B — Without Docker (development / quick try)

**You need:** Node.js 18 or newer (22 recommended, to match the Docker image).

```bash
cd internship-ledger
npm install
npm start
```

Open `http://localhost:3000`. Data is stored in `./data`. Stop with `Ctrl+C`.

Temporarily change settings by prefixing the command:

```bash
# macOS / Linux
PORT=4000 ALLOW_SIGNUP=true npm start

# Windows PowerShell
$env:PORT=4000; $env:ALLOW_SIGNUP="true"; npm start
```

### Settings (`.env`)

| Variable | Default | What it does |
|---|---|---|
| `SESSION_SECRET` | *(auto)* | Key that signs login cookies. If blank, one is generated into `data/.session_secret`. Setting your own keeps it stable. **Changing it logs everyone out.** |
| `ALLOW_SIGNUP` | `false` | `true` lets people other than the first user create accounts |
| `COOKIE_SECURE` | `false` | Set `true` **only** when you reach the site over HTTPS |
| `TRUST_PROXY` | `false` | Set `true` **only** when behind a reverse proxy (Caddy/nginx/Traefik) |

Docker-only extras (set in `docker-compose.yml`, not `.env`): the host port. To use port 8080 instead of 3000, change
`"3000:3000"` to `"8080:3000"` (left side = your machine, right side = inside the container; leave the right side alone).

After editing `.env` or `docker-compose.yml`, apply changes with `docker compose up -d`.

### Using it from outside your home network

**Don't just forward port 3000 on your router.** Without HTTPS, your password travels as readable text. Instead:

1. Put a reverse proxy with HTTPS in front (Caddy is the easiest).
2. Set `COOKIE_SECURE=true` and `TRUST_PROXY=true` in `.env`.
3. Run `docker compose up -d`.

Turn on `TRUST_PROXY` when you use a proxy. Otherwise the app sees every visitor as the proxy's address, and the login rate limit (15 tries per 15 minutes) is shared by *everyone*.

### Upgrading from the JSON version (users.json, entries.json)

Nothing to do by hand. Rebuild and start (`docker compose up -d --build`). On first start the server sees `data/users.json` and `data/u/<id>/...`, imports every user, entry and uploaded file into `data/ledger.db` in **one transaction** (all or nothing), logs a summary, then moves the old files to `data/legacy-json/`. Your passwords and logins keep working. If an old `entries.json` is damaged, the server refuses to start and changes nothing, so you can fix the file and retry. Once you've checked everything in the app, you can delete `data/legacy-json/`. Run `docker compose exec ledger node tools/ledger-tool.js verify` to double-check the import.

### Upgrading from the very old single-user version

Copy your old `data/` folder (containing `data.json` and uploaded files) next to `docker-compose.yml` **before the first start**, then create your account. The first account adopts the old data automatically (files whose names start with digits and a dash are imported into your account), and the originals are moved to `data/legacy-json/single-user/`.

---

## 8. The daily digest (`supervise.py`)

A separate, **optional** Python script. It reads one user's `entries.json`, works out what needs attention, prints a summary, and sends it to your phone through [ntfy.sh](https://ntfy.sh). It is **not** part of the Docker container; you run it on the host machine.

### 8.1 Setup

**1. Install Python's `requests` library**

```bash
# Raspberry Pi OS / Debian / Ubuntu (recommended; pip is often blocked system-wide there)
sudo apt install python3-requests

# elsewhere
python3 -m pip install requests
```

**2. Install the ntfy app** on your phone and **subscribe to a topic name you invent**. Make it long and random, because anyone who guesses the name can read your digest, and the digest contains company names and your notes:

```bash
openssl rand -hex 16     # use the output as your topic
```

**3. Export your entries to a plain file** (the digest script reads JSON, not the database):

```bash
docker compose exec ledger node tools/ledger-tool.js export-entries <your-username> /data/entries-export.json
# the file appears on the host as ./data/entries-export.json
```

**4. Test it by hand:**

```bash
LEDGER_ENTRIES_FILE=./data/entries-export.json NTFY_TOPIC=your-long-random-topic python3 supervise.py
```

**5. Schedule it** with cron (`crontab -e`), e.g. every day at 8:00:

```cron
0 8 * * * cd /home/pi/internship-ledger && docker compose exec -T ledger node tools/ledger-tool.js export-entries <your-username> /data/entries-export.json && LEDGER_ENTRIES_FILE=/home/pi/internship-ledger/data/entries-export.json NTFY_TOPIC=your-long-random-topic /usr/bin/python3 supervise.py >> /home/pi/ledger-digest.log 2>&1
```

> If you forget to set `NTFY_TOPIC`, it uses the placeholder `change-me-to-a-long-random-topic`, which is a **public, guessable** topic. Always set your own.

Multiple users? Add one cron line per user, each with its own file and its own topic.

### 8.2 What the digest checks (as written)

| Trigger | Fires when | Urgency | Section title |
|---|---|---|---|
| `interview` | status = interview **and** "Expected contact" date is set | High if <3 days away, Medium 3–6, Low 7+ | Upcoming Interviews |
| `no_response` | "Last contact" is set and more than 10 days old *(see bug below)* | High | Pending Contact Responses |
| `missing_info` | status = applied but any of role, date applied, role description, POC, POC details, link is blank | High | Missing Application Info |
| `deadline` | status = planned **and** a deadline is set | High if <10 days, Medium 10–29, Low 30+ | Upcoming Deadlines |
| `check_status` | status = applied and >30 days since applying *(see bug below)* | Medium | Status Check-ins |
| `look_for_roles` | status = planned and (no deadline or no role) | Low | Roles to Search |

Sections appear in the order above; inside each, High comes before Medium before Low. Nothing to report → "No action items or alerts for today!"

> **Privacy:** the digest (company names, interview notes) is sent to the public ntfy.sh server. Don't put anything in notes you wouldn't want there, or [self-host ntfy](https://docs.ntfy.sh/) instead.

**⚠️ Two of these triggers are currently broken. See [Known issues](#11-known-issues--quirks-read-this-before-trusting-the-digest).**

---

## 9. Routine maintenance

All commands run from the project folder (where `docker-compose.yml` is).

### 9.1 Everyday

| Task | Command |
|---|---|
| See if it's running | `docker compose ps` (should say "healthy" after ~10–30 s) |
| Watch live logs | `docker compose logs -f ledger` (exit with `Ctrl+C`) |
| Restart | `docker compose restart` |
| Stop | `docker compose stop` |
| Start again | `docker compose start` |
| Stop and remove the container (data in `./data` is kept) | `docker compose down` |

The startup log line tells you how many users exist and whether sign-ups are open.

### 9.2 Back up and restore

```bash
# Back up while the app is running (consistent snapshot of the whole database)
mkdir -p data/backups
docker compose exec ledger node tools/ledger-tool.js backup /data/backups/ledger-$(date +%F).db

# Or stop the app and copy the file: cp data/ledger.db somewhere-safe/

# Restore
docker compose down
cp data/backups/ledger-2026-12-01.db data/ledger.db
docker compose up -d
```

Keep backups **off the machine** (USB stick, another computer, cloud storage). An SD card in a Raspberry Pi *will* eventually fail. Don't back up by copying `ledger.db` while the app is running if you enabled `SQLITE_JOURNAL_MODE=WAL`; use the `backup` command instead.

**Check that your data is healthy** (decompresses everything and verifies every checksum):

```bash
docker compose exec ledger node tools/ledger-tool.js verify
docker compose exec ledger node tools/ledger-tool.js stats     # sizes and how much compression saved
```

### 9.3 Update the app after changing code

```bash
docker compose up -d --build
```

The `public/` files, `server.js`, `db.js`, `codec.js` and `tools/` are **copied into the image at build time**, so editing them on disk does nothing in Docker until you rebuild. After a rebuild, hard-refresh your browser (`Ctrl+Shift+R`) so it doesn't use a cached `script.js`.

### 9.4 Add another user

1. Set `ALLOW_SIGNUP=true` in `.env`, then `docker compose up -d`.
2. Have them open the site, click **Create one**, and register.
3. Set `ALLOW_SIGNUP=false` again and `docker compose up -d`.

### 9.5 Reset a forgotten password

There's no "forgot password" button. Set a new password from the command line (no restart needed):

```bash
docker compose exec -e NEW_PASSWORD='new-password-here' ledger node tools/ledger-tool.js set-password <username>
```

### 9.6 Remove a user

```bash
docker compose exec ledger node tools/ledger-tool.js delete-user <username> --yes
```

This permanently deletes the account **and all of its entries and uploaded files**.

### 9.7 Clean up orphaned files

Deleting an *entry* does **not** delete its uploaded files (only the **Remove** button next to a file does). Orphans stay in the `files` table. They are compressed, so they cost little; to see what a user has stored, `sqlite3 data/ledger.db "SELECT user_id, name, raw_size FROM files"`.

### 9.8 Keep dependencies healthy

```bash
npm outdated        # what has newer versions
npm audit           # known security problems
npm update          # update within allowed ranges, then rebuild Docker and test
```

The Docker build uses `npm ci`, which **requires** `package-lock.json` to match `package.json`. If you edit `package.json`, run `npm install` first so the lock file updates.

---

### 9.9 Get your data back out (export)

```bash
# Everything, as plain files in the OLD JSON layout (users.json, u/<id>/entries.json, u/<id>/files/...)
docker compose exec ledger node tools/ledger-tool.js export-json /data/export

# One user's entries as a single JSON file (for supervise.py)
docker compose exec ledger node tools/ledger-tool.js export-entries <username> /data/entries.json
```

Exports are fully decompressed and checksum-verified while they are written, and the result is byte-identical to what you uploaded.

---

## 10. Making changes to the code

### 10.1 Local development loop

```bash
npm install
npm start               # http://localhost:3000, data in ./data
```

- Changed anything in `public/`? Just **refresh the browser** (hard-refresh if it looks unchanged).
- Changed `server.js`? **Stop (`Ctrl+C`) and `npm start` again.**
- There are no automated tests (`npm test` is a placeholder). Test by clicking through the app.
- Use a throwaway data folder so you don't touch real data: `DATA_DIR=/tmp/ledger-test npm start`.

### 10.2 Where to change things

| I want to… | Edit |
|---|---|
| Change the title, tagline, or footer text | `public/index.html` |
| Change colors/fonts of the main page | `:root { … }` variables at the top of `public/styles.css` |
| Change the login page look | `<style>` block inside `public/login.html` |
| Change the calendar look/colors | `<style>` block (top) of `public/calendar.html` |
| Add a **new field** to entries | 1) default value in `addEntry()` in `script.js`; 2) an `<input data-field="yourField">` in `rowTemplate()`; 3) (optional) show it in `calendar.html`'s `open()` function; 4) (optional) use it in `supervise.py`. Old entries won't have the field, so always read it as `e.yourField \|\| ''`. No data migration needed. |
| Add a **new status** | `STATUSES` list in `script.js` **and** matching `--color` / `--color-bg` variables in `styles.css`. Then, optionally: the `STATUS` map in `calendar.html` and the logic in `supervise.py` (and the "active/talking" lists in `renderStatsAndTabs()`). |
| Change password rules / username rules | `/api/auth/register` in `server.js` |
| Change upload size limit | `fileSize` in the `multer` setup in `server.js` (and re-check any proxy limits) |
| Change login-attempt limits | `authLimiter` in `server.js` |
| Change how long logins last | `SESSION_DAYS` at the top of `server.js` |
| Change the digest thresholds (10 days, 30 days, etc.) | the numbers in `parse_data()` in `supervise.py` |

### 10.3 A rough map of `server.js`

(Line numbers drift as you edit; search for the comment banners.)

| Section | Approx. lines | What's there |
|---|---|---|
| Config | 11–36 | Environment variables, session secret |
| Storage | 38–50 | Opens the database (`openStore`); the real work is in `db.js` (tables, queries, JSON import) and `codec.js` (compression) |
| App + session | 88–121 | Express setup, cookie session, security headers, rate limiter |
| Auth routes | 123–177 | status / me / register / login / logout |
| Login wall | 179–199 | `requireAuth`, static file serving |
| Entries | 201–221 | `GET`/`POST /api/entries` |
| Files | 223–302 | upload, list, download, delete |
| Errors + start | 304–314 | Error handler, `app.listen` |

### 10.4 A rough map of `public/script.js`

`STATUSES` list → `apiFetch` (redirects to login on 401) → `loadEntries` / `saveEntries` → `addEntry` / `updateEntry` / `deleteEntry` → `renderStatsAndTabs` / `render` (builds the HTML and wires up events) → drag-and-drop handlers → `rowTemplate` (the HTML for one row) → file upload/remove → button listeners → `init()` at the bottom.

### 10.5 Rules to keep in mind

- **The same status keys appear in 3 places** (`script.js`, `calendar.html`, `supervise.py`) plus your saved data. Change them together or not at all.
- **User text is escaped with `escapeHtml()`** before being put into the page. Keep doing that for any new field you display, or you open a script-injection hole.
- **Keep `public/` limited to things safe to show a logged-in user.** Never put secrets there.
- **Don't commit** `.env` or `data/` (already in `.gitignore`).

---

## 11. Known issues & quirks (read this before trusting the digest)

Items marked **✅ confirmed** were reproduced by running the code. The rest come from reading it.

### 🔴 Digest bugs (`supervise.py`)

**1. ✅ The "check in after 30 days" and "no response in 10 days" alerts never fire.**
Both calls pass the dates to `daydifference()` in the wrong order, so past dates give a *negative* number, and `-62 > 30` is never true. In a test, an application from 62 days ago with last contact 22 days ago produced neither alert.

Fix (lines ~61 and ~68), swap the arguments:

```python
# check_status
daydifference(role.get('dateApplied'), datetime.now().strftime("%Y-%m-%d")) > 30
# no_response
daydifference(role.get('lastContact'), datetime.now().strftime("%Y-%m-%d")) > 10
```

I tested this change on a copy: both alerts then appear correctly.

**2. ✅ A blank date can crash the whole digest.** If an entry has status `applied` but an empty "Date applied" (easy to do by clearing the field), `daydifference()` returns `None` and `None > 30` raises a `TypeError`. The script dies, and **you get no digest at all**. Guard the comparison, e.g. skip entries where `dateApplied` is empty.

**3. Past deadlines show as negative.** A planned entry whose deadline has passed is reported as "-12 days left" with High urgency.

**4. `no_response` ignores status.** It looks only at "Last contact," so rejected or withdrawn entries can trigger it (once bug 1 is fixed). Also the message prints blank `()` when POC fields are empty.

### 🟠 Data-safety quirks

- **Last save wins.** Every change sends the *entire* list. If you have the app open in two tabs or on two devices, whichever saves last silently overwrites the other's changes. Use one tab at a time, and refresh before editing.
- **Save failures are silent.** `saveEntries()` doesn't check whether the server accepted the data. If a save is rejected (for example the list grows past the **2 MB** request limit from many pasted job descriptions), the "saved ✓" still appears and the data only lives in your browser's `localStorage`.
- **Offline cache can overwrite newer data.** If the server is unreachable when the page loads, the page shows the browser's cached copy. Saving from that stale copy after the server returns would overwrite the server's version. If the app ever shows old data after an outage, **refresh before editing**.
- **Entries aren't validated** by the server; it stores whatever array a logged-in user sends.
- **Deleting an entry leaves its files behind** (see §9.7).

### 🟡 Smaller things

- **Dates use UTC "today."** `todayStr()` uses `toISOString()`, so late in the evening (when UTC has already rolled to the next day) a new entry is stamped with *tomorrow's* date. `calendar.html` hides this with a `FIX_UTC_DATES` workaround for display only. A proper fix in `script.js`:
  ```js
  function todayStr(){
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  }
  ```
  After that you can set `FIX_UTC_DATES=false` in `calendar.html`.
- **Planned entries' "apply in Xd" flag uses the *Application deadline* field**, not "Target apply date" (the calendar uses the target date). Pick one meaning and use it consistently.
- **Missing favicon:** `index.html` points to `./icon/icon_dark.png`, which isn't in the project, so browsers show a broken/default tab icon. Add `public/icon/icon_dark.png` or remove the line.
- **Leftover names:** `.dockerignore` mentions `install.sh` and `launch-app.bat`, which no longer exist. Harmless.
- **Calendar status labels:** `calendar.html` only has friendly names for 4 statuses; interview/offer/withdrawn show their raw key in the detail pop-up.
- **PDFs may not preview** inside the browser tab, because uploaded files are served with a `sandbox` security header (this stops an uploaded `.html` file from running scripts). If a file won't display, use the download link (`/api/files/<name>`).
- **A leftover `console.log`** in `renderStatsAndTabs()` prints "Talking: N" to the browser console. Harmless.
- **Tagline/footer** in `index.html` are the original author's personal jokes and credit; change them freely.

---

## 12. Troubleshooting

| Symptom | Likely cause → fix |
|---|---|
| Page won't load at all | Container not running → `docker compose ps`, then `docker compose logs ledger`. Check the IP and that you used `:3000` (or your custom port). |
| "Create your account" appears again unexpectedly | The `data/` folder is empty or the volume moved. Run from the original folder; restore from backup. |
| Can't create a second account | Sign-ups are closed → set `ALLOW_SIGNUP=true` (see §9.4). |
| "Sign-ups are disabled." | Same as above. |
| "Too many attempts. Try again in a few minutes." | Rate limit hit (15 per 15 min). Wait. Behind a proxy without `TRUST_PROXY=true`, everyone shares one limit. |
| Log in works, but you're bounced back to the login page | You enabled `COOKIE_SECURE=true` but you're using plain `http://`. Use HTTPS or set it back to `false`. |
| Everyone got logged out | `SESSION_SECRET` changed, or `data/.session_secret` was deleted. Log in again. |
| `EACCES` / permission denied on `data/` | `sudo chown -R 1000:1000 data` |
| Forgot password | §9.5 |
| Edits don't appear after changing `script.js` in Docker | You must rebuild: `docker compose up -d --build`, then hard-refresh the browser. |
| Calendar says "Could not load data from /api/entries" | The server isn't running, or you opened `calendar.html` as a local file. Open it through the server (`http://…:3000/calendar.html`). |
| "File too large (10 MB max)" | Upload limit; shrink the file or raise `fileSize` in `server.js`. |
| "Stored data failed its integrity check" / a file won't open | A stored blob no longer matches its checksum. Run `ledger-tool.js verify` to see which one, then restore from backup (see 9.2). |
| Server exits at startup with "Could not import the old JSON data" | An old `users.json` or `entries.json` is not valid JSON. Nothing was imported or moved; fix or restore that file and start again. |
| `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite` when running without Docker | Node is too old. Use Node 22.13 or newer. |
| `database is locked` or disk I/O errors on Windows/macOS Docker Desktop | Keep `SQLITE_JOURNAL_MODE=DELETE` (the default); WAL mode is unreliable on those bind mounts. |
| Digest script: `ModuleNotFoundError: requests` | Install it (§8.1 step 1). |
| Digest script: `TypeError … NoneType` | An applied entry has a blank date (§11, bug 2). |
| No digest notification arrives | Check the topic names match exactly in the phone app and the command; check `ledger-digest.log`; the machine needs internet access. |
| `npm ci` fails during Docker build | `package.json` and `package-lock.json` are out of sync → run `npm install` locally and rebuild. |
| Port 3000 already in use | Change the left side of the port mapping in `docker-compose.yml` (e.g. `"8080:3000"`). |

---

## 13. Command cheat-sheet

```bash
# --- Docker ---
docker compose up -d --build          # build + start (also use after code changes)
docker compose up -d                  # apply .env / compose changes
docker compose ps                     # status / health
docker compose logs -f ledger         # live logs
docker compose restart                # restart
docker compose down                   # stop + remove container (data is kept)

# --- Backup / check / export ---
docker compose exec ledger node tools/ledger-tool.js backup /data/backups/ledger-$(date +%F).db
docker compose exec ledger node tools/ledger-tool.js verify
docker compose exec ledger node tools/ledger-tool.js stats
docker compose exec ledger node tools/ledger-tool.js export-json /data/export

# --- Without Docker ---
npm install                           # install libraries
npm start                             # run on http://localhost:3000

# --- Secrets / hashes ---
openssl rand -hex 32                                         # SESSION_SECRET
openssl rand -hex 16                                         # ntfy topic
docker compose exec -e NEW_PASSWORD='PASSWORD' ledger node tools/ledger-tool.js set-password <username>

# --- Digest ---
LEDGER_ENTRIES_FILE=./data/entries-export.json NTFY_TOPIC=<topic> python3 supervise.py

# --- Permissions ---
sudo chown -R 1000:1000 data
```

---

## 14. License

MIT License, © 2026 Dominic Couture. You may use, copy, modify, and share the software freely as long as the
copyright and license notice stay with it. It comes with no warranty.
