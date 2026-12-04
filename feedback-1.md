# Code Review & Feedback: Phase 1

## Executive Summary

The **Internship Ledger** project demonstrates a solid understanding of full-stack web concepts, lightweight deployment practices, and defensive programming. Packaged as a clean Docker container running on Node 22 Alpine, it incorporates several commendable security and operational practices:

- Atomic file writes via temporary file renaming to prevent partial writes.
- Password hashing using `bcryptjs` (cost factor 12) combined with constant-time dummy hash comparisons to prevent username enumeration timing attacks.
- Isolated per-user storage paths and sanitized file names for uploaded attachments.
- Unprivileged container execution as user `node` (UID 1000).

Below is detailed, actionable feedback organized into **Notable Strengths**, **Critical Breakages & Operational Issues**, and **Prioritized Architectural Recommendations**.

---

## 1. Notable Strengths & Good Practices

1. **Atomic Persistence (`writeJsonAtomic`)**:
   Writing data to `<file>.<pid>.<timestamp>.tmp` and performing an atomic filesystem `rename` over the destination file is an effective practice on POSIX systems to prevent half-written, corrupted JSON files during sudden process termination.
2. **Timing Attack Mitigation in Authentication**:
   Pre-computing `DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12)` and running `bcrypt.compare` even when a username is not found prevents attackers from enumerating valid usernames based on response latency differences.
3. **Basic File Isolation & Sanitization**:
   - Sanitizing file names to alphanumeric characters, dots, and hyphens (`file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')`).
   - Storing user uploads in isolated per-user directories (`/data/u/<user-id>/files/`).
   - Reference-counting check during file deletion to avoid removing files still referenced by other entries.
4. **Clean Docker Packaging**:
   Running as non-root `node` (UID 1000), using Alpine Linux, and utilizing Docker layer caching for `npm ci` are solid containerization practices.

---

## 2. Critical Breakages & Operational Issues

### 2.1 Default Crash in `supervise.py` Post-Migration
- **Issue**: In `supervise.py`, the default entries file is hardcoded as `data.json`:
  ```python
  json_file = os.environ.get("LEDGER_ENTRIES_FILE", "data.json")
  ```
  However, as soon as the first user registers, `adoptLegacyData` in `server.js` moves `data.json` to `/data/u/<user-id>/entries.json`.
- **Result**: Running `python3 supervise.py` out of the box immediately crashes with:
  ```text
  Error: could not read data.json: [Errno 2] No such file or directory: 'data.json'
  ```
- **Fix**: The script must either be made aware of the user directory structure or the digest logic should be embedded directly into Node.js (see Recommendation 3.1).

### 2.2 Multi-User Limitation in Notifications
- **Issue**: `supervise.py` is single-tenant. It reads one file from `LEDGER_ENTRIES_FILE` and dispatches alerts to a single `NTFY_TOPIC`.
- **Result**: In a multi-user environment, the notification script cannot iterate over multiple users. Multiple external cron jobs would have to be manually configured on the host for each user's UUID and topic.

### 2.3 Silent Data Loss via the Full-Array Overwrite Pattern
- **Issue**: The application does not perform granular updates (such as updating a single row or field). Instead, any change in the UI causes the frontend to send the **entire** array of applications to `POST /api/entries`, which overwrites `entries.json` on disk.
- **Result (Lost Updates)**:
  - If a user opens the application on two devices (e.g. laptop and smartphone) or in two browser tabs, saving a change in Tab B completely overwrites any new applications or edits added in Tab A.
  - Rapid inline editing across multiple fields triggers overlapping asynchronous `POST` requests without queuing, which can result in older client state arriving after newer state and reverting edits.

### 2.4 Unhandled Malformed JSON & Destructive Client Overwrites
- **Issue**: In `server.js`, `readJson` re-throws any `SyntaxError` when parsing JSON files:
  ```javascript
  async function readJson(file, fallback) {
    try {
      return JSON.parse((await fsp.readFile(file, 'utf8')) || 'null') ?? fallback;
    } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      throw e;
    }
  }
  ```
- **Result**: If an `entries.json` file is ever corrupted (e.g. manual edit error, partial filesystem sync, or disk fault), `GET /api/entries` enters a permanent `500 Internal Server Error` loop.
- **Secondary Risk**: When `GET /api/entries` fails with 500, the client falls back to reading `localStorage`. If the user then makes an edit, `POST /api/entries` blindly overwrites the corrupted server file with the browser's local cache. If that browser's `localStorage` was cleared or stale, historical data on disk is permanently lost.

### 2.5 Unverified First-User Legacy Data Adoption
- **Issue**: `adoptLegacyData()` assigns existing data to the very first user who registers:
  ```javascript
  const isFirst = users.length === 0;
  // ...
  if (isFirst) await adoptLegacyData(user.id);
  ```
- **Result**: If an existing instance with historical data is deployed publicly with signups open, whichever party registers the first account automatically inherits all pre-existing application data, notes, and uploaded resumes without verification.

### 2.6 Architectural Fragility of Flat-File JSON Persistence
- **Observation**: The system implements custom persistence using raw JSON files (`users.json`, `entries.json`) and filesystem directories rather than an embedded database engine.
- **Impact**: While avoiding external database servers was likely intended to keep deployment lightweight, flat-file JSON persistence is the root architectural cause for the project's most significant concurrency hazards, data loss risks, and operational fragility:
  - It forces the frontend and backend to transmit, serialize, and rewrite the entire application dataset on every single edit.
  - It introduces multi-tab and multi-device lost-update race conditions because full-file overwrites lack row-level locking.
  - It exposes the system to complete failure if malformed JSON or syntax errors enter the file.
  - It requires brittle filesystem migrations (`adoptLegacyData`) when transitioning between single-user and multi-user layouts.
- **Reference**: See **Recommendation 2** below for an evaluation of embedded SQLite as a single-file alternative with zero external dependencies.

---

## 3. Prioritized Architectural Recommendations

### Recommendation 1: Move the Digest Scheduler into the Node.js Application
**Current State**: `supervise.py` requires an external host scheduler (cron or systemd timer) and a Python 3 environment with `requests` installed on the host.

**Suggested Improvement**:
- Port the ~180 lines of Python logic into a JavaScript module (`supervise.js`) inside the Node.js application.
- Use `node-cron` or standard `setInterval` to trigger the check daily.
- Use Node's built-in `fetch` to dispatch HTTP POST requests to `ntfy.sh`.
- **Benefits**:
  - Eliminates host runtime dependencies (Python 3, host cron setup).
  - Allows the scheduler to automatically iterate over all user folders in `/data/u/`.
  - Enables storing per-user `ntfy` topic preferences directly in user records or application settings.

---

### Recommendation 2: Evaluate Persistence: Flat JSON Files vs. Embedded SQLite
**Current State**: Persistence relies on custom file serialization (`writeJsonAtomic`, directory-per-user `/data/u/<id>/entries.json`).

**Analysis**:
While avoiding external database servers (like PostgreSQL or MySQL) keeps deployment simple, managing persistence through flat JSON files is not an optimal design:
- It forces the client to send the **entire** dataset on every edit.
- It makes multi-device concurrent usage inherently lossy (last-write-wins overwriting other sessions).
- It requires custom atomic renaming routines, manual folder-tree migrations, and manual reference counting for file deletions.
- A single corrupted character breaks parsing for the entire dataset (`JSON.parse` SyntaxError).

**Alternative: Embedded SQLite (`/data/ledger.db`)**:
SQLite provides the exact same deployment simplicity—**a single local file with zero external database daemons or network setup**—while resolving all of the persistence challenges:
- **Zero Overhead**: Fully self-contained inside the `/data` volume. Node 22 even includes built-in SQLite support (`node:sqlite`), or lightweight libraries like `better-sqlite3`.
- **True ACID Transactions**: Eliminates the risk of half-written files and JSON syntax corruption without needing custom temporary-file renaming.
- **Granular Updates**: Allows updating a single field (`UPDATE entries SET notes = ? WHERE id = ?`) or deleting an entry without touching the rest of the dataset.
- **Concurrent Access & Row Locking**: Multiple tabs or requests can read and write concurrently without overwriting each other's entire data array.
- **Relational Integrity**: Foreign key constraints automatically handle associations between users, application entries, and file attachments.

---

### Recommendation 3: Transition from Full-Array Overwrites to Granular CRUD Endpoints
**Current State**: `POST /api/entries` sends and replaces the entire list of entries.

**Suggested Improvement**:
- Whether staying with JSON files or migrating to SQLite, transition to RESTful endpoints for individual application entities:
  - `POST /api/entries` - Create a single entry.
  - `PATCH /api/entries/:id` - Update fields for a specific entry.
  - `DELETE /api/entries/:id` - Remove a single entry.
  - `PUT /api/entries/reorder` - Update entry sort ordering.
- Add an `updatedAt` timestamp or revision integer (`rev`) to each entry for basic optimistic concurrency control. Return `409 Conflict` if the client attempts to update an entry with a stale revision.
- In `public/script.js`, debounce field updates so rapid typing/tabbing does not fire competing HTTP requests.

---

### Recommendation 4: Complete the Authentication & User Management Lifecycle

#### A. Add a Password Replacement Endpoint
- Implement `POST /api/auth/password` requiring the user's `currentPassword` and `newPassword`. Currently, logged-in users have no way to change their password from the UI.

#### B. Implement an Admin Role & Dynamic Site Settings
- Mark the first registered user as an administrator:
  ```json
  { "id": "...", "username": "admin", "role": "admin" }
  ```
- Build an authenticated **Settings** interface accessible only to admin accounts.
- Store runtime settings (such as allowing/disallowing public registration) in `/data/settings.json`. This replaces the static `ALLOW_SIGNUP` environment variable and allows admins to open or close registration directly from the web interface without restarting the Docker container.

#### C. Relocate the Container Health Check
- Move the Docker healthcheck from `GET /api/auth/status` to a dedicated route such as `GET /health` or `GET /healthz`.
- Return a simple `200 OK {"status": "ok"}`. This decouples infrastructure health monitoring from user authentication domain logic and prevents frequent health probes from cluttering auth access logs.

---

### Recommendation 5: Clarify Proxy Trust Configuration vs. Header Reading
- When deploying behind a reverse proxy, continuing to use Express's `trust proxy: 1` setting is strongly recommended over manually reading `req.headers['x-forwarded-for']`.
- Raw `X-Forwarded-For` headers can be forged by untrusted clients to bypass rate limiting. Express's `trust proxy` configuration ensures that only the trusted proxy hop is evaluated, allowing `express-rate-limit` and `cookie-session` (with `COOKIE_SECURE`) to function correctly and securely.

---

### Recommendation 6: Consolidate Frontend Code & Eliminate Duplication
**Current State**: `calendar.html` is authored as an isolated, standalone HTML document with embedded CSS and JavaScript that duplicates status mappings, date math, and styling rules already present in `index.html` and `styles.css`.

**Suggested Improvement**:
- Extract shared CSS variables, status colors, and date formatting utilities into common files (e.g. `public/common.css` and `public/utils.js`).
- Alternatively, combine the Calendar and Ledger views into a single unified dashboard with view tabs ("Ledger" vs. "Calendar"), removing duplicate `<script>` logic and eliminating full-page browser reloads when navigating between views.

---

### Recommendation 7: Replace `CSP: sandbox` Band-Aid with Standard File Upload Security
**Current State**: 
In `server.js`, files are served inline on the primary origin (`GET /data/:name`) with `Content-Security-Policy: sandbox` applied as a safeguard against script execution from uploaded HTML files:
```javascript
// Uploads are sandboxed so an uploaded .html file can't run scripts on your origin.
function sendUserFile(req, res, { download } = {}) {
  // ...
  res.set('Content-Security-Policy', 'sandbox');
  if (download) return res.download(filePath);
  res.sendFile(filePath);
}
```

**Why This Is a Non-Standard Implementation**:
Using `Content-Security-Policy: sandbox` on file-serving endpoints is a reactive band-aid for an architectural anti-pattern: **accepting unrestricted file types and serving user-uploaded files inline on the application's root origin**.
- The endpoint accepts *any* file extension without validation (allowing `.html`, `.svg`, `.js`, `.xml`, etc.).
- When a user clicks a file link (`<a href="/data/..." target="_blank">`), the browser navigates directly to the file on the primary domain. If the file is an HTML or SVG document, it would execute malicious JavaScript with access to the application origin (Stored XSS).
- While `CSP: sandbox` removes script execution privileges and forces an opaque `null` origin, relying on client-side browser CSP enforcement for raw HTML uploads in top-level window navigations is fragile, can cause unexpected browser download bugs, and does not address the underlying issue.

**Standard Security Practice**:
1. **Strict File Type & Extension Whitelisting**:
   An internship tracker only needs resumes, cover letters, and transcripts. Restrict uploads via `multer` `fileFilter` to a strict whitelist of safe document types (`.pdf`, `.docx`, `.png`, `.jpg`). Outright reject active content types like `.html`, `.svg`, or executables.
2. **Enforce `Content-Disposition: attachment`**:
   Rather than serving files inline with `res.sendFile()`, serve non-image files with `Content-Disposition: attachment` (as `res.download()` does), forcing the browser to download the file rather than render it.
3. **Domain Isolation (for Scaled Systems)**:
   In production environments, user-uploaded assets should be served from a completely separate, cookie-less origin or CDN subdomain (e.g. `usercontent.example.com` or direct cloud object storage) so that uploaded files can never interact with application session tokens or local storage.

---

## Summary Matrix of Findings

| Category | Finding | Severity | Proposed Action |
|---|---|---|---|
| **Architecture** | Flat JSON persistence creates concurrency, corruption, and full-array rewrite issues | High | Migrate to embedded SQLite (`/data/ledger.db`) for ACID transactions, locking, and granular updates. |
| **Operations** | `supervise.py` fails on default run after migration | High | Port digest logic into Node.js; iterate over all `/data/u/` users. |
| **Data Integrity** | Full-array replacement causes lost updates across tabs/devices | High | Transition to granular entry CRUD endpoints with debouncing. |
| **Security** | Unrestricted upload file types served on root origin using `CSP: sandbox` | Medium | Whitelist extensions (`.pdf`, `.docx`, `.png`), reject HTML/SVG, and force attachment downloads. |
| **Resilience** | Malformed JSON causes permanent 500 error | Medium | Handle parse errors gracefully; add rollback backups (`.bak`). |
| **Security** | No password change mechanism for authenticated users | Medium | Add `POST /api/auth/password` endpoint. |
| **Administration** | `ALLOW_SIGNUP` requires container restart to toggle | Low | Designate first user as admin; add a settings UI for dynamic signups. |
| **Architecture** | Health check tied to `/api/auth/status` | Low | Extract dedicated `/health` route. |
| **Frontend** | Duplicated logic and styles between `index.html` and `calendar.html` | Low | Consolidate common styles/utilities or combine into a single application shell. |
