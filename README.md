[README.md](https://github.com/user-attachments/files/36954277/README.md)
# Git Audit Tracker

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js >= 22.5.0](https://img.shields.io/badge/node.js-22.5%2B-brightgreen)](https://nodejs.org/)
[![GitHub repo](https://img.shields.io/badge/GitHub-Repository-blue)](https://github.com/AxelBlazer/git-audit-tracker)

A self-contained audit-tracking system for cybersecurity/auditors managing multiple banks, audit reports, file attachments, activity logs, and role-based access control.

**Repository:** [https://github.com/AxelBlazer/git-audit-tracker](https://github.com/AxelBlazer/git-audit-tracker)

---

## Table of Contents

1. [Quick Start](#quick-start)
2. [Prerequisites](#prerequisites)
3. [Installation](#installation)
4. [First Run](#first-run)
5. [How It Works](#how-it-works)
6. [Project Structure](#project-structure-required-files)
7. [Configuration](#configuration)
8. [Deployment](#deployment)
9. [File Storage](#file-storage)
10. [Security Notes](#security-notes)
11. [Extending the Project](#extending-the-project)
12. [License](#license)

---

## Quick Start

### Prerequisites

- **Node.js 22.5 or newer** (`node -v`)
- npm (comes with Node)

### Installation

```bash
# 1. Clone the repository
git clone https://github.com/your-username/git-audit-tracker.git
cd git-audit-tracker

# 2. Install dependencies
npm install

# 3. Start the application
npm start
```

The server will print:

```
Audit Tracker running at http://localhost:4000
```

Open your browser to `http://localhost:4000`.

### First Run

- On first run, a master account is created automatically
- Credentials are printed to the console
- **Change the master password immediately** after logging in via the account menu
- Or use the `/api/auth/change-password` endpoint

---

## How It Works

### Application Structure

This is a plain Node.js/Express application with **no build step required**. The frontend consists of static HTML/CSS/JS files that run directly in the browser.

### Key Features

- **Financial year tracking** (April-March, e.g., "F.Y. 2025-26")
- **Master account**: Full control over banks, reports, users, and system settings
- **Team accounts**: Roles (`maker`, `checker`, `approver`) with controlled permissions
- **Report workflow**: Status tracking through draft → submitted → checked → approved/rejected/closed
- **Delete request workflow**: Two-step deletion process requiring approver approval
- **In-app attachment preview**: PDFs, images, text, Word, Excel previewable without download
- **Full audit log**: Every action timestamped and visible to master account
- **Activity diaries**: Per-user and all-users views of logged actions

### Default Login

- First run creates master account automatically
- Password printed to console (or set via `.env` MASTER_USERNAME/MASTER_PASSWORD)
- Login at `http://localhost:4000`

---

## Project Structure (Required Files)

| File/Folder | Description |
|---|---|
| `server.js` | Express app entry point |
| `package.json` | Dependencies (bcryptjs, dotenv, express, express-session, multer, selfsigned) |
| `routes/` | API routes (auth, users, banks, reports, purchaseOrders, dashboard, logs, deleteRequests, exports, activity) |
| `lib/` | Core libraries (fileVault encryption, preview types, attachment preview, Office conversion, TLS, TOTP) |
| `middleware/` | Auth guard, role guard, audit-log writer |
| `public/` | Frontend (HTML, CSS, JS, vendor libraries - no build step) |
| `.gitignore` | Excludes `node_modules`, `data/`, `uploads/`, `certs/`, `.env` |

---

## Configuration

### Environment Variables

Copy `.env.example` to `.env` and configure:

| Variable | Description |
|---|---|
| `SESSION_SECRET` | Long random string for session signing (required) |
| `MASTER_USERNAME` | Optional master username override |
| `MASTER_PASSWORD` | Optional master password override |
| `PORT` | Server port (default: 4000) |
| `HOST` | Server host binding (default: 0.0.0.0) |
| `MAX_UPLOAD_MB` | Max upload size in MB (default: 2048 = 2GB) |
| `TLS_ENABLED` | Set to `1` to enable HTTPS |
| `DATA_ENC_KEY` | Optional encryption key for uploads (store in password manager) |

### `.env` Template

A `.env.example` file is included in the repository. Copy it and fill in your values:

```bash
cp .env.example .env
```

Then edit `.env` with your configuration values.

---

## Deployment

### Simple (Development)

```bash
npm install
npm start
```

Keep terminal open, or use a process manager (like `pm2`) to keep it running.

### Production with PM2

```bash
npm install -g pm2
pm2 start server.js --name audit-tracker
pm2 save
pm2 startup   # Follow printed instructions for reboot survival
```

### Behind Nginx/Apache (Recommended)

- Run app on internal port 4000
- Reverse-proxy to it with TLS
- Set `client_max_body_size` in Nginx to allow large uploads (e.g., `client_max_body_size 2048M`)
- Ensure `SESSION_SECRET` is a strong random value not committed to git

### HTTPS Setup

```bash
npm run cert           # Generate self-signed certificate
# In .env set: TLS_ENABLED=1
# Restart the app
```

Trust the certificate on client PCs as needed:

- **Windows (Chrome/Edge):** Import `certs/server.crt` to Local Machine Root
- **Firefox:** Settings → Privacy & Security → Certificates → Authorities → Import
- **macOS:** Add to System keychain, set "Always Trust"
- **Linux:** `sudo cp certs/server.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates`

---

## File Storage

| Location | Description |
|---|---|
| `data/audit_tracker.db` | SQLite database (created automatically on first run) |
| `uploads/` | Uploaded report attachments (created at runtime) |
| `certs/` | Self-signed certificates (gitignored, for HTTPS) |

**Important:** Back up both `data/` and `uploads/` together — the database holds metadata and audit history pointing at the upload files.

---

## Security Notes

- **Passwords**: Hashed with bcrypt (never stored in plain text)
- **Sessions**: httpOnly cookies with 5-minute idle timeout (sliding) + 12-hour absolute cap
- **Sign-in**: Rate-limited per IP, per username, and per IP+username. Failed attempts written to audit log as `login_failed`
- **Uploads**: Capped at `MAX_UPLOAD_MB` in `.env` (2048MB / 2GB by default). Content-type rejected (no executables even with document extensions)
- **Roles**: Refreshed from database on every request — changes take effect immediately
- **Deletion**: Two-step process for team members (requester → approver). Master can always intervene and approve/reject
- **Sign-in hardening**: Unknown user and wrong password return identical error (with dummy bcrypt compare for timing equality)

---

## Extending the Project

Natural additions if you want to keep building on this:

- Email/Slack notification to reviewer when a delete request comes in
- CSV/PDF export of reports or the audit log
- Two-factor authentication on login
- Per-bank compliance checklist templates

```bash
node scripts/reset-2fa.js master
```

---

## License

MIT

---

*Generated for GitHub repository: [AxelBlazer/git-audit-tracker](https://github.com/AxelBlazer/git-audit-tracker)*
