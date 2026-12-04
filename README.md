# Nexgen — Cyber-Emerald Student Registration System

A full-stack, security-hardened student registration platform consisting of two interconnected web portals backed by a unified Express.js API, SQLite database, automated Excel workbook synchronization (`exports/1.xlsx`), and scannable QR code generation:

1. **User Website (`/`)** — Public student registration portal designed for QR code mobile access, featuring an interactive HTML5 Canvas matrix-dot background, strict validation, duplicate roll number protection, and a discreet hidden-star (`★`) entry point for administrators.
2. **Host Website (`/admin`)** — Private, session-authenticated Admin Dashboard displaying real-time statistics, searchable/filterable/sortable/paginated student records, one-click Excel (`1.xlsx`) export/download, and configurable QR code generation & printing.

---

## Key Features

- **Cyber-Emerald Dark UI**: Built with React, Vite, and Tailwind CSS using the `#0d1117` / `#111820` / `#161f29` / `#10b981` / `#a3e635` palette, glassmorphic cards, responsive desktop/tablet/mobile layouts, and an HTML5 Canvas animated matrix-dot grid with gentle perspective shift, mouse ripple effects, and `prefers-reduced-motion` support.
- **Strict Student Registration Form (`/`)**:
  - `Full Name` (required text)
  - `Roll Number` (required unique identifier, case-insensitive duplicate prevention)
  - `Select Section` (`A`–`J` and `OTHER`)
  - `Select Branch` (`CSE`, `CSD+CCE`, `AI/ML`, `ECE`, `ICB`, `MECH`)
  - Instant confirmation screen (`Registration Successful!` / `Your information has been successfully submitted.`) with zero exposure of other students' data.
- **Discreet Star Admin Access (`★`)**:
  - Keyboard-accessible, subtle bottom-right `★` button (`aria-label="Admin login"`) opening the `ADMIN ACCESS` login modal.
  - Direct visits to `/admin` when unauthenticated redirect automatically to `/admin/login`.
- **Security Hardening**:
  - Passwords hashed with `bcryptjs` (cost factor 12) — plaintext passwords are never stored in the database, frontend, or Excel exports.
  - Cryptographic session tokens hashed with SHA-256 in SQLite and delivered via `HttpOnly`, `SameSite` session cookies.
  - Signed double-submit CSRF protection (`nx_csrf` cookie + `X-CSRF-Token` header) on admin mutations.
  - Login rate limiting (max 5 failed attempts per 15 minutes per IP) and registration flood protection.
  - Parameterized SQLite queries (`node:sqlite`) preventing SQL injection.
  - Protected admin endpoints (`/api/admin/*`) and no public static access to `exports/1.xlsx`.
- **Automated Excel Synchronization (`exports/1.xlsx`)**:
  - Maintains worksheet **`Student Registrations`** with columns `S.No`, `Name`, `Roll Number`, `Section`, `Branch`, `Registration Date`.
  - Bold emerald header row, frozen top row, dynamic column widths, and Excel table formatting (`TableStyleMedium7`).
  - SQLite acts as the reliable source of truth and automatically syncs `exports/1.xlsx` on boot and after every registration (with automatic background retry if `1.xlsx` is temporarily open/locked on Windows).
- **Real-Time Admin Dashboard (`/admin`)**:
  - 4 dynamic KPI cards (`Total Registered Students`, `CSE Students`, `AI/ML Students`, `Other Branch Students`).
  - Search by Name or Roll Number, Branch filter, Section filter, column sorting, pagination, and real-time Server-Sent Events (SSE) auto-updates when students submit registrations.
- **Public QR Code Generator**:
  - Generates high-error-correction scannable QR codes pointing to `PUBLIC_USER_URL` (never hardcoded to `localhost`).
  - Supports PNG download (`nexgen-registration-qr.png`), clean print poster view, and live URL regeneration from the admin panel.

---

## Project Structure

```text
student imformation/
├── backend/
│   ├── config/
│   │   ├── constants.js
│   │   └── env.js
│   ├── controllers/
│   │   ├── adminController.js
│   │   └── registrationController.js
│   ├── database/
│   │   └── database.js
│   ├── middleware/
│   │   ├── authMiddleware.js
│   │   └── csrfMiddleware.js
│   ├── routes/
│   │   ├── adminRoutes.js
│   │   └── registrationRoutes.js
│   ├── scripts/
│   │   └── hashPassword.js
│   ├── services/
│   │   ├── eventBus.js
│   │   ├── excelService.js
│   │   └── qrService.js
│   ├── tests/
│   │   └── integrationTest.js
│   ├── package.json
│   └── server.js
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   │   ├── AdminLogin.jsx
│   │   │   ├── AnimatedBackground.jsx
│   │   │   ├── DashboardCards.jsx
│   │   │   ├── Navbar.jsx
│   │   │   ├── QRCodeGenerator.jsx
│   │   │   ├── RegistrationForm.jsx
│   │   │   └── StudentTable.jsx
│   │   ├── constants/
│   │   │   └── registrationOptions.js
│   │   ├── pages/
│   │   │   ├── AdminDashboard.jsx
│   │   │   ├── AdminLoginPage.jsx
│   │   │   └── UserWebsite.jsx
│   │   ├── services/
│   │   │   └── api.js
│   │   ├── App.jsx
│   │   ├── index.css
│   │   └── main.jsx
│   ├── index.html
│   ├── package.json
│   └── vite.config.js
├── exports/
│   └── 1.xlsx                 # Auto-generated & synced student workbook
├── .env                       # Local environment config (gitignored)
├── .env.example               # Production environment template
├── .gitignore
├── package.json
└── README.md
```

---

## 1. Installing Dependencies

Requires **Node.js 22+** (built-in `node:sqlite` support; tested on Node.js v26.13.1).

```bash
npm run install:all
npm install
```

*(On Windows PowerShell if script execution policy blocks `npm`, use `npm.cmd run install:all` and `npm.cmd install`.)*

---

## 2. Configuring Admin Email & Password

Edit the `.env` file in the project root (created from `.env.example`):

```env
ADMIN_EMAIL=admin@nexgen.edu
ADMIN_PASSWORD=YourStrongPasswordHere
SESSION_SECRET=a-long-random-hex-secret
PUBLIC_USER_URL=https://your-deployed-user-website.example.com
```

### Optional Production Hash Mode (Recommended)
To avoid storing even a setup password in `.env` on production servers:

```bash
npm run hash-password --prefix backend -- "YourStrongPasswordHere"
```

Copy the resulting `$2b$12$...` bcrypt hash into `ADMIN_PASSWORD_HASH` in `.env` and leave `ADMIN_PASSWORD=` blank.

> **Security Note:** Never store admin credentials in Excel (`2.xlsx` is intentionally omitted for security), frontend files, or version control.

---

## 3. Starting the Backend

```bash
npm run dev:backend
```

The Express API starts on `http://localhost:5000`, initializes `backend/database/students.db`, hashes/syncs the configured admin account into the `admins` table, and generates/syncs `exports/1.xlsx`.

---

## 4. Starting the Frontend

In a second terminal:

```bash
npm run dev:frontend
```

Vite opens the frontend on `http://localhost:5173` and automatically proxies `/api/*` requests to `http://localhost:5000`.

Or run **both** backend and frontend concurrently in one command:

```bash
npm run dev
```

---

## 5. Registering Students (Student QR Pass → Host Camera Scan & Accept)

1. Open `http://localhost:5173/` (or your deployed `PUBLIC_USER_URL`).
2. Fill in **Full Name**, **Roll Number**, **Email Address**, **Select Section** (`A`–`J` or `OTHER`), and **Select Branch** (`CSE`, `CSD+CCE`, `AI/ML`, `ECE`, `ICB`, `MECH`).
3. Click **SUBMIT REGISTRATION**.
4. The student receives a signed **Student Registration QR Pass** (`Your Registration QR Pass`) and can optionally download it as a PNG.
5. On the Host Admin Dashboard (`/admin`), click **Turn On Camera Scanner** (or **Scan QR Image**), point the camera at the student's QR code, review their decoded details, and tap **ACCEPT & SAVE STUDENT**.
6. Once accepted by the host, the student's screen updates to `"Registration Successful!"` and the record persists in SQLite and `exports/1.xlsx` (repeated roll numbers are permitted).

---

## 6. Accessing the Admin Dashboard

1. On the User Website (`/`), click the discreet **★** button in the bottom-right corner (or press `Tab` until focused and hit `Enter`), or visit `/admin` directly.
2. Enter your configured `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the **ADMIN ACCESS** form and click **LOGIN**.
3. You are redirected to `/admin` (**STUDENT REGISTRATION — ADMIN PANEL**), where live stats, searchable/filterable/sortable/paginated records, Excel exports, and QR tools are available.
4. Click **Logout** when finished to destroy the server session and clear the cookie.

---

## 7. Downloading `1.xlsx`

Inside the Admin Dashboard (`/admin`):
- Click **Export Excel** to force-synchronize `exports/1.xlsx` from SQLite and download it.
- Click **Download Registration File** to download the latest `1.xlsx` workbook directly.
- The file is also maintained continuously on disk at `exports/1.xlsx`.

---

## Running Locally in Chrome (VS Code / Antigravity IDE)

A ready-to-use launch configuration is included in `.vscode/launch.json` and `.vscode/tasks.json`:
1. Press **F5** (or select **"Launch Nexgen Portal in Chrome (Dev)"** in the Run & Debug panel).
2. The IDE automatically starts both the Express API (`http://localhost:5000`) and Vite React app (`http://localhost:5173`) and opens **Google Chrome** directly to `http://localhost:5173`.
3. Alternatively, run `npm run dev` in a terminal and open `http://localhost:5173` in Chrome.

---

## 8. Deploying to Vercel (Public URL)

### Option A: Recommended Production Setup (Vercel Frontend + Persistent Backend)
Because SQLite (`students.db`) and `exports/1.xlsx` need persistent disk storage across cold starts, host the frontend on **Vercel** and the backend on **Render / Railway / Fly.io** with a persistent disk:

1. **Deploy Backend (`backend/`) to Render or Railway**:
   - Root Directory: `.` (or install both root/backend, start command `npm start`)
   - Mount a persistent disk (e.g. `/var/data`) and set:
     - `NODE_ENV=production`
     - `ADMIN_EMAIL=your-admin@domain.com`
     - `ADMIN_PASSWORD_HASH=...` *(or `ADMIN_PASSWORD=...`)*
     - `SESSION_SECRET=...`
     - `COOKIE_CROSS_SITE=true`
     - `CORS_ORIGIN=https://your-vercel-app.vercel.app`
     - `PUBLIC_USER_URL=https://your-vercel-app.vercel.app`
     - `SQLITE_DB_PATH=/var/data/students.db`
     - `EXCEL_EXPORT_PATH=/var/data/1.xlsx`
2. **Deploy Frontend to Vercel**:
   - Import the GitHub repo in **Vercel**.
   - Set **Root Directory** to `frontend` (`frontend/vercel.json` handles SPA rewrites automatically).
   - Add Environment Variable: `VITE_API_BASE_URL=https://your-backend.onrender.com`.
   - Click **Deploy**.

### Option B: Quick All-in-One Vercel Deployment (`vercel.json` + `api/index.js`) + Online Shared File
A root `vercel.json` and serverless entry `api/index.js` are included so importing the repository directly into Vercel works immediately:
1. Import the repository into **Vercel** with **Root Directory** left **empty** (`.`, project root — do **not** set it to `backend`) and **Node.js Version** set to `22.x`.
2. Leave **Build Command**, **Output Directory**, and **Install Command** overrides blank (Vercel automatically uses `vercel.json`).
3. **Connect Online Shared Storage (Required for 30 hosts saving into ONE online file):**
   - In your Vercel project, go to **Storage → Create Database → Neon (Postgres)** (it automatically injects `POSTGRES_URL` / `DATABASE_URL`).
   - Optionally also create **Vercel Blob** (`BLOB_READ_WRITE_TOKEN`) to mirror `1.xlsx` directly to Blob storage on every acceptance.
4. Add Environment Variables in Vercel Project Settings:
   - `ADMIN_EMAIL`
   - `ADMIN_PASSWORD` (or `ADMIN_PASSWORD_HASH`)
   - `SESSION_SECRET`
   - `PUBLIC_USER_URL=https://your-vercel-app.vercel.app`
   - *(Optional)* `HOSTS_JSON` to customize the 30 host logins (`host1@nxgen.edu` .. `host30@nxgen.edu` work automatically using their hashed server defaults).
5. Deploy. All 30 hosts can click the top-right **★**, sign in, scan QR codes simultaneously, and download the single unified **1.xlsx** workbook.

---

## 9. Generating the Final QR Code Using the Deployed URL

1. Set `PUBLIC_USER_URL` in your production environment variables to your live public registration URL (e.g., `https://nexgen-reg.onrender.com`), **never** `localhost`.
2. Log in to `/admin` on your deployed site.
3. Scroll to **Student Registration QR Code**, verify the live URL beneath the QR image (or paste a new URL and click **Regenerate QR Code**).
4. Click **Download QR PNG** (high-resolution 720px PNG) or **Print QR Code** to print the scannable poster for students.

---

## Automated Verification

Run the end-to-end backend integration test suite (isolated temporary database & Excel workbook):

```bash
node backend/tests/integrationTest.js
```
#   N x G e n - W e b s i t e - p o r t a l -  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 1  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 1  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 1  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 1  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 1  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 2  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 2  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 1  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 1  
 #   N x G e n - W e b s i t e - p o r t a l - n e w - 2  
 