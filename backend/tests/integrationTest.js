const assert = require('assert');
const { execFileSync, execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fflate = require('fflate');

const execFileAsync = promisify(execFile);

function parseXlsxFromBuffer(buf) {
  const files = fflate.unzipSync(new Uint8Array(buf));
  const workbookXml = Buffer.from(files['xl/workbook.xml'] || []).toString('utf8');
  const sheetXml = Buffer.from(files['xl/worksheets/sheet1.xml'] || []).toString('utf8');
  const stylesXml = Buffer.from(files['xl/styles.xml'] || []).toString('utf8');
  const sstXml = Buffer.from(files['xl/sharedStrings.xml'] || []).toString('utf8');

  const sharedStrings = [];
  const siMatches = sstXml.matchAll(/<si>([\s\S]*?)<\/si>/g);
  for (const m of siMatches) {
    const tMatches = [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]);
    sharedStrings.push(
      tMatches
        .join('')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
    );
  }

  const rows = [];
  for (const rm of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const rowCells = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cm[1];
      const inner = cm[2];
      const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/);
      const valRaw = vMatch ? vMatch[1] : '';
      const isString = /\bt="s"/.test(attrs);
      rowCells.push(isString ? sharedStrings[Number(valRaw)] : Number(valRaw));
    }
    rows.push(rowCells);
  }

  return { workbookXml, sheetXml, stylesXml, rows };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexgen-reg-test-'));
const testDbPath = path.join(tmpDir, 'test-students.db');
const testExcelPath = path.join(tmpDir, '1.xlsx');

process.env.NODE_ENV = 'test';
process.env.ADMIN_EMAIL = 'admin@nexgen.edu';
process.env.ADMIN_PASSWORD = 'StrongTestPassword!99';
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
process.env.PUBLIC_USER_URL = 'https://nexgen-registration.onrender.com';
process.env.SQLITE_DB_PATH = testDbPath;
process.env.EXCEL_EXPORT_PATH = testExcelPath;
process.env.PORT = '0';

const { createApp } = require('../server');
const { initDatabase, closeDatabase } = require('../database/database');
const { syncExcelWorkbook } = require('../services/excelService');
const {
  VALID_SECTIONS,
  VALID_BRANCHES,
  EXCEL_WORKSHEET_NAME,
  EXCEL_COLUMNS,
} = require('../config/constants');

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  capture(res) {
    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) continue;
      const name = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (!val || raw.toLowerCase().includes('max-age=0')) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  header() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  get(name) {
    const raw = this.cookies.get(name);
    return raw ? decodeURIComponent(raw) : '';
  }
}

async function runTests() {
  await initDatabase();
  const app = createApp();
  await syncExcelWorkbook();

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const jar = new CookieJar();

  async function apiFetch(route, options = {}) {
    const headers = { ...(options.headers || {}) };
    const cookieHeader = jar.header();
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${route}`, {
      method: options.method || 'GET',
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    });
    jar.capture(res);
    return res;
  }

  try {
    console.log('1. Testing public health and protected route blocking...');
    const healthRes = await apiFetch('/api/health');
    assert.strictEqual(healthRes.status, 200);

    for (const protectedPath of [
      '/api/admin/me',
      '/api/admin/students',
      '/api/admin/excel/download',
      '/api/admin/qr',
      '/api/admin/qr/download',
    ]) {
      const blocked = await apiFetch(protectedPath);
      assert.strictEqual(
        blocked.status,
        401,
        `Expected 401 for unauthenticated GET ${protectedPath}`
      );
    }

    console.log('2. Testing empty & invalid student registration rejections...');
    const emptyRes = await apiFetch('/api/registrations', {
      method: 'POST',
      json: { fullName: '', rollNumber: '', email: '', section: '', branch: '' },
    });
    assert.strictEqual(emptyRes.status, 400);

    const badEmailRes = await apiFetch('/api/registrations', {
      method: 'POST',
      json: {
        fullName: 'Aarav Sharma',
        rollNumber: '53',
        email: 'not-an-email',
        section: 'A',
        branch: 'CSE',
      },
    });
    assert.strictEqual(badEmailRes.status, 400);

    const badSectionRes = await apiFetch('/api/registrations', {
      method: 'POST',
      json: {
        fullName: 'Aarav Sharma',
        rollNumber: '53',
        email: 'aarav@example.com',
        section: 'Z',
        branch: 'CSE',
      },
    });
    assert.strictEqual(badSectionRes.status, 400);

    const badBranchRes = await apiFetch('/api/registrations', {
      method: 'POST',
      json: {
        fullName: 'Aarav Sharma',
        rollNumber: '53',
        email: 'aarav@example.com',
        section: 'A',
        branch: 'CIVIL',
      },
    });
    assert.strictEqual(badBranchRes.status, 400);

    console.log('3. Testing student QR pass generation including repeated roll numbers (53, 53)...');
    assert.deepStrictEqual(VALID_SECTIONS, [
      'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'OTHER',
    ]);
    assert.deepStrictEqual(VALID_BRANCHES, [
      'CSE', 'CSD+CCE', 'AI/ML', 'ECE', 'ICB', 'MECH',
    ]);

    const seedStudents = [
      { fullName: 'Aarav Sharma', rollNumber: '53', email: 'aarav@example.com', section: 'A', branch: 'CSE' },
      { fullName: 'Diya Patel', rollNumber: '53', email: 'diya@example.com', section: 'B', branch: 'AI/ML' },
      { fullName: 'Rohan Verma', rollNumber: '22EC305', email: 'rohan@example.com', section: 'J', branch: 'ECE' },
      { fullName: 'Meera Nair', rollNumber: '22ME410', email: 'meera@example.com', section: 'OTHER', branch: 'MECH' },
    ];

    const generatedPasses = [];
    for (const student of seedStudents) {
      const res = await apiFetch('/api/registrations', {
        method: 'POST',
        json: student,
      });
      assert.strictEqual(res.status, 201);
      const body = await res.json();
      assert.strictEqual(body.status, 'pending');
      assert.strictEqual(body.title, 'QR Pass Generated!');
      assert.strictEqual(body.registration.email, student.email);
      assert.ok(body.qrDataUrl.startsWith('data:image/png;base64,'));
      assert.ok(body.qrPayload.startsWith('NEXGEN_PASS:v1:'));
      generatedPasses.push(body);
    }

    // Also create one pass that the host will decline
    const declinedSubmit = await apiFetch('/api/registrations', {
      method: 'POST',
      json: {
        fullName: 'Declined Student',
        rollNumber: '22CS999',
        email: 'declined@example.com',
        section: 'C',
        branch: 'CSE',
      },
    });
    assert.strictEqual(declinedSubmit.status, 201);
    const declinedPass = await declinedSubmit.json();

    // Verify Excel still has 0 student rows before host acceptance
    const preAcceptParsed = parseXlsxFromBuffer(fs.readFileSync(testExcelPath));
    assert.ok(preAcceptParsed.workbookXml.includes(`name="${EXCEL_WORKSHEET_NAME}"`));
    assert.strictEqual(preAcceptParsed.rows.length, 1);

    console.log('4. Testing CSRF enforcement, wrong admin login, and valid admin login...');
    const csrfRes = await apiFetch('/api/csrf-token');
    assert.strictEqual(csrfRes.status, 200);
    const { csrfToken } = await csrfRes.json();
    assert.ok(csrfToken);

    const noCsrfLogin = await apiFetch('/api/admin/login', {
      method: 'POST',
      json: { email: 'admin@nexgen.edu', password: 'StrongTestPassword!99' },
    });
    assert.strictEqual(noCsrfLogin.status, 403);

    const badPassLogin = await apiFetch('/api/admin/login', {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken },
      json: { email: 'admin@nexgen.edu', password: 'WrongPassword!' },
    });
    assert.strictEqual(badPassLogin.status, 401);

    const goodLogin = await apiFetch('/api/admin/login', {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken },
      json: { email: 'admin@nexgen.edu', password: 'StrongTestPassword!99' },
    });
    assert.strictEqual(goodLogin.status, 200);
    const loginBody = await goodLogin.json();
    assert.strictEqual(loginBody.authenticated, true);
    const postLoginCsrf = loginBody.csrfToken;

    console.log('5. Testing Host QR scan verification, tamper rejection, accept, and decline...');
    const tamperedQr = await apiFetch('/api/admin/scan/verify', {
      method: 'POST',
      headers: { 'X-CSRF-Token': postLoginCsrf },
      json: { qrData: `${generatedPasses[0].qrPayload.slice(0, -4)}0000` },
    });
    assert.strictEqual(tamperedQr.status, 400);

    for (const pass of generatedPasses) {
      const verifyRes = await apiFetch('/api/admin/scan/verify', {
        method: 'POST',
        headers: { 'X-CSRF-Token': postLoginCsrf },
        json: { qrData: pass.qrPayload },
      });
      assert.strictEqual(verifyRes.status, 200);
      const verified = await verifyRes.json();
      assert.strictEqual(verified.status, 'pending');
      assert.strictEqual(verified.student.rollNumber, pass.registration.rollNumber);

      const acceptRes = await apiFetch('/api/admin/scan/accept', {
        method: 'POST',
        headers: { 'X-CSRF-Token': postLoginCsrf },
        json: { passToken: verified.passToken },
      });
      assert.strictEqual(acceptRes.status, 201);

      // Student pass status should now report accepted
      const statusRes = await apiFetch(`/api/registrations/status/${pass.passToken}`);
      assert.strictEqual(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.strictEqual(statusBody.status, 'accepted');
      assert.ok(statusBody.serialNumber >= 1);
    }

    // Re-accepting an already accepted pass must fail with 409
    const doubleAccept = await apiFetch('/api/admin/scan/accept', {
      method: 'POST',
      headers: { 'X-CSRF-Token': postLoginCsrf },
      json: { passToken: generatedPasses[0].passToken },
    });
    assert.strictEqual(doubleAccept.status, 409);

    // Host declines the extra pass
    const rejectRes = await apiFetch('/api/admin/scan/reject', {
      method: 'POST',
      headers: { 'X-CSRF-Token': postLoginCsrf },
      json: { passToken: declinedPass.passToken },
    });
    assert.strictEqual(rejectRes.status, 200);

    const declinedStatus = await apiFetch(`/api/registrations/status/${declinedPass.passToken}`);
    assert.strictEqual((await declinedStatus.json()).status, 'rejected');

    console.log('6. Testing repeated roll number acceptance (adding 53 again after host acceptance)...');
    const repeatSubmit = await apiFetch('/api/registrations', {
      method: 'POST',
      json: {
        fullName: 'Third Roll 53 Student',
        rollNumber: '53',
        email: 'third53@example.com',
        section: 'C',
        branch: 'CSE',
      },
    });
    assert.strictEqual(repeatSubmit.status, 201);
    const repeatPass = await repeatSubmit.json();
    const acceptRepeat = await apiFetch('/api/admin/scan/accept', {
      method: 'POST',
      headers: { 'X-CSRF-Token': postLoginCsrf },
      json: { passToken: repeatPass.passToken },
    });
    assert.strictEqual(acceptRepeat.status, 201);

    console.log('7. Verifying 1.xlsx structure, worksheet name, columns, freeze pane, and accepted records...');
    assert.ok(fs.existsSync(testExcelPath), '1.xlsx must exist after acceptances');
    const parsedWb = parseXlsxFromBuffer(fs.readFileSync(testExcelPath));
    assert.ok(parsedWb.workbookXml.includes(`name="${EXCEL_WORKSHEET_NAME}"`));
    assert.ok(parsedWb.sheetXml.includes('ySplit="1"') && parsedWb.sheetXml.includes('state="frozen"'));
    assert.ok(parsedWb.stylesXml.includes('<b/>'));
    assert.deepStrictEqual(parsedWb.rows[0], EXCEL_COLUMNS);
    assert.strictEqual(parsedWb.rows.length, 6); // 1 header + 5 accepted students (including three 53s, declined excluded)
    assert.strictEqual(parsedWb.rows[1][1], 'Aarav Sharma');
    assert.strictEqual(parsedWb.rows[1][3], 'aarav@example.com');
    assert.strictEqual(parsedWb.rows[5][2], '53');

    console.log('8. Testing dashboard stats, email search, filter, sort, pagination...');
    const dashRes = await apiFetch('/api/admin/students?search=diya@example.com&branch=AI%2FML');
    assert.strictEqual(dashRes.status, 200);
    const dashData = await dashRes.json();
    assert.deepStrictEqual(dashData.stats, {
      totalStudents: 5,
      cseStudents: 2,
      aimlStudents: 1,
      otherBranchStudents: 2,
    });
    assert.strictEqual(dashData.students.length, 1);
    assert.strictEqual(dashData.students[0].roll_number, '53');
    assert.strictEqual(dashData.students[0].email, 'diya@example.com');

    const paginatedRes = await apiFetch('/api/admin/students?page=2&limit=2&sortBy=serial_number&sortOrder=asc');
    assert.strictEqual(paginatedRes.status, 200);
    const paginatedData = await paginatedRes.json();
    assert.strictEqual(paginatedData.pagination.page, 2);
    assert.strictEqual(paginatedData.pagination.totalPages, 3);
    assert.strictEqual(paginatedData.students[0].serial_number, 3);

    console.log('9. Testing Excel export/download endpoints...');
    const dlExcel = await apiFetch('/api/admin/excel/download');
    assert.strictEqual(dlExcel.status, 200);
    const dlBuffer = Buffer.from(await dlExcel.arrayBuffer());
    const dlParsed = parseXlsxFromBuffer(dlBuffer);
    assert.strictEqual(dlParsed.rows.length, 6);

    console.log('10. Testing Portal QR Code generation, non-localhost default, PNG download, and URL regeneration...');
    const qrRes = await apiFetch('/api/admin/qr');
    assert.strictEqual(qrRes.status, 200);
    const qrData = await qrRes.json();
    assert.strictEqual(qrData.url, 'https://nexgen-registration.onrender.com');
    assert.strictEqual(qrData.isLocalhost, false);
    assert.ok(qrData.dataUrl.startsWith('data:image/png;base64,'));

    const qrPngRes = await apiFetch('/api/admin/qr/download');
    assert.strictEqual(qrPngRes.status, 200);
    const pngBytes = Buffer.from(await qrPngRes.arrayBuffer());
    assert.deepStrictEqual(
      pngBytes.subarray(0, 8),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    const regenRes = await apiFetch('/api/admin/qr/regenerate', {
      method: 'POST',
      headers: { 'X-CSRF-Token': postLoginCsrf },
      json: { url: 'https://portal.nexgen-campus.org/register' },
    });
    assert.strictEqual(regenRes.status, 200);
    const regenBody = await regenRes.json();
    assert.strictEqual(regenBody.url, 'https://portal.nexgen-campus.org/register');
    assert.strictEqual(regenBody.isLocalhost, false);

    console.log('11. Testing all 30 host accounts, simultaneous multi-host QR race safety, & per-account rate limit...');
    // Log out primary admin first
    const logoutRes = await apiFetch('/api/admin/logout', {
      method: 'POST',
      headers: { 'X-CSRF-Token': postLoginCsrf },
    });
    assert.strictEqual(logoutRes.status, 200);

    const afterLogoutMe = await apiFetch('/api/admin/me');
    assert.strictEqual(afterLogoutMe.status, 401);

    // Helper for independent host cookie sessions
    async function loginAsHost(email, password) {
      const hJar = new CookieJar();
      const cRes = await fetch(`${baseUrl}/api/csrf-token`);
      hJar.capture(cRes);
      const { csrfToken: cTok } = await cRes.json();
      const lRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: hJar.header(),
          'X-CSRF-Token': cTok,
        },
        body: JSON.stringify({ email, password }),
      });
      hJar.capture(lRes);
      assert.strictEqual(lRes.status, 200, `Expected 200 login for ${email}`);
      const lJson = await lRes.json();
      return { jar: hJar, csrf: lJson.csrfToken, email };
    }

    // Verify all 30 unique host accounts authenticate cleanly
    const hostSessions = [];
    for (let i = 1; i <= 30; i += 1) {
      const num = String(i).padStart(2, '0');
      const session = await loginAsHost(`host${i}@nxgen.edu`, `NxgenHost${num}@2026`);
      hostSessions.push(session);
    }

    // Race test: Host 1 and Host 2 scan & accept the exact same student QR pass simultaneously
    const raceSubmit = await apiFetch('/api/registrations', {
      method: 'POST',
      json: {
        fullName: 'Race Test Student',
        rollNumber: '53',
        email: 'race@example.com',
        section: 'A',
        branch: 'CSE',
      },
    });
    assert.strictEqual(raceSubmit.status, 201);
    const racePass = await raceSubmit.json();

    const [r1, r2] = await Promise.all(
      [hostSessions[0], hostSessions[1]].map((hs) =>
        fetch(`${baseUrl}/api/admin/scan/accept`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: hs.jar.header(),
            'X-CSRF-Token': hs.csrf,
          },
          body: JSON.stringify({ passToken: racePass.passToken }),
        })
      )
    );
    const raceStatuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepStrictEqual(raceStatuses, [201, 409], 'Only one host may accept the same QR pass');

    // Concurrent multi-host accept: All 30 hosts simultaneously accept 30 distinct student QR passes into one unified 1.xlsx
    const thirtyPasses = await Promise.all(
      hostSessions.map((_, idx) =>
        fetch(`${baseUrl}/api/registrations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: `MultiHost Student ${idx + 1}`,
            rollNumber: `MH-${idx + 1}`,
            email: `mh${idx + 1}@nxgen.edu`,
            section: 'A',
            branch: 'CSE',
          }),
        }).then((r) => r.json())
      )
    );

    const acceptAll = await Promise.all(
      hostSessions.map((hs, idx) =>
        fetch(`${baseUrl}/api/admin/scan/accept`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: hs.jar.header(),
            'X-CSRF-Token': hs.csrf,
          },
          body: JSON.stringify({ passToken: thirtyPasses[idx].passToken }),
        })
      )
    );
    for (const res of acceptAll) {
      assert.strictEqual(res.status, 201);
    }

    await syncExcelWorkbook();
    const unifiedParsed = parseXlsxFromBuffer(fs.readFileSync(testExcelPath));
    // 1 header + 5 earlier + 1 race winner + 30 multi-host = 37 rows
    assert.strictEqual(unifiedParsed.rows.length, 37);

    // Rate limiting keyed per IP+email (8 failed attempts for admin@nexgen.edu -> 429, while host30 can still log in!)
    for (let i = 0; i < 7; i += 1) {
      const attempt = await apiFetch('/api/admin/login', {
        method: 'POST',
        headers: { 'X-CSRF-Token': jar.get('nx_csrf') },
        json: { email: 'admin@nexgen.edu', password: 'WrongPassword!' },
      });
      assert.strictEqual(attempt.status, 401);
    }
    const rateLimited = await apiFetch('/api/admin/login', {
      method: 'POST',
      headers: { 'X-CSRF-Token': jar.get('nx_csrf') },
      json: { email: 'admin@nexgen.edu', password: 'WrongPassword!' },
    });
    assert.strictEqual(rateLimited.status, 429);

    // Host 30 on same IP is NOT blocked by admin@nexgen.edu's failed attempts
    await loginAsHost('host30@nxgen.edu', 'NxgenHost30@2026');

    console.log('12. Testing HTTPS cookie flags, CORS, expired sessions, and multi-instance serverless CSRF persistence...');
    const vercelHost = 'nxgen-preview-check.vercel.app';
    const vercelOrigin = `https://${vercelHost}`;
    const preflightRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: vercelOrigin,
        'X-Forwarded-Host': vercelHost,
        'X-Forwarded-Proto': 'https',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, X-CSRF-Token',
      },
    });
    assert.ok(preflightRes.status === 200 || preflightRes.status === 204);
    assert.strictEqual(preflightRes.headers.get('access-control-allow-origin'), vercelOrigin);
    assert.strictEqual(preflightRes.headers.get('access-control-allow-credentials'), 'true');
    assert.ok(
      (preflightRes.headers.get('access-control-allow-headers') || '').toLowerCase().includes('x-csrf-token')
    );

    const blockedCors = await fetch(`${baseUrl}/api/csrf-token`, {
      headers: {
        Origin: 'https://unauthorized-site.example.com',
        'X-Forwarded-Host': vercelHost,
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.strictEqual(blockedCors.status, 403);

    const httpsCsrfRes = await fetch(`${baseUrl}/api/csrf-token`, {
      headers: { Origin: vercelOrigin, 'X-Forwarded-Host': vercelHost, 'X-Forwarded-Proto': 'https' },
    });
    assert.strictEqual(httpsCsrfRes.status, 200);
    assert.ok((httpsCsrfRes.headers.get('cache-control') || '').includes('no-store'));
    const httpsCsrfCookieRaw = httpsCsrfRes.headers.getSetCookie().find((c) => c.startsWith('nx_csrf='));
    assert.ok(httpsCsrfCookieRaw && httpsCsrfCookieRaw.includes('HttpOnly') && httpsCsrfCookieRaw.includes('Secure') && httpsCsrfCookieRaw.includes('SameSite=Lax'));
    const httpsCsrfBody = await httpsCsrfRes.json();

    // Tampered CSRF token must return CSRF_INVALID
    const forgedCsrfRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'nx_csrf=deadbeef.0000000000000000000000000000000000000000000000000000000000000000',
        'X-CSRF-Token': 'deadbeef.0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: JSON.stringify({ email: 'host1@nxgen.edu', password: 'NxgenHost01@2026' }),
    });
    assert.strictEqual(forgedCsrfRes.status, 403);
    assert.strictEqual((await forgedCsrfRes.json()).code, 'CSRF_INVALID');

    // Valid HTTPS login sets Secure + HttpOnly + SameSite=Lax session cookie
    const httpsLoginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: vercelOrigin,
        'X-Forwarded-Host': vercelHost,
        'X-Forwarded-Proto': 'https',
        Cookie: `nx_csrf=${httpsCsrfBody.csrfToken}`,
        'X-CSRF-Token': httpsCsrfBody.csrfToken,
      },
      body: JSON.stringify({ email: 'host1@nxgen.edu', password: 'NxgenHost01@2026' }),
    });
    assert.strictEqual(httpsLoginRes.status, 200);
    const httpsSessionCookieRaw = httpsLoginRes.headers.getSetCookie().find((c) => c.startsWith('nx_admin_session='));
    assert.ok(httpsSessionCookieRaw && httpsSessionCookieRaw.includes('HttpOnly') && httpsSessionCookieRaw.includes('Secure') && httpsSessionCookieRaw.includes('SameSite=Lax'));

    // Multi-instance Vercel serverless simulation via api/index.js WITHOUT explicit SESSION_SECRET
    const serverlessDbPath = path.join(tmpDir, 'serverless-shared.db');
    const serverlessExcelPath = path.join(tmpDir, 'serverless-1.xlsx');
    const serverlessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_URL: 'nxgen-serverless-test.vercel.app',
      SESSION_SECRET: '',
      SQLITE_DB_PATH: serverlessDbPath,
      EXCEL_EXPORT_PATH: serverlessExcelPath,
    };
    const invokeServerless = (scriptBody) =>
      JSON.parse(
        execFileSync(process.execPath, ['-e', scriptBody], {
          cwd: path.resolve(__dirname, '..', '..'),
          env: serverlessEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
      );

    // Instance 1 issues CSRF token with SESSION_SECRET unset
    const s1 = invokeServerless(`
      const http = require('http');
      const handler = require('./api/index');
      (async () => {
        const srv = http.createServer((req, res) => handler(req, res));
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const r1 = await fetch('http://127.0.0.1:' + srv.address().port + '/api/csrf-token', {
          headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'nxgen-serverless-test.vercel.app' }
        });
        const setCookie = r1.headers.getSetCookie();
        const body = await r1.json();
        srv.close();
        console.log(JSON.stringify({ status: r1.status, csrfToken: body.csrfToken, setCookie }));
      })();
    `);
    assert.strictEqual(s1.status, 200);
    assert.ok(s1.csrfToken);

    // Separate cold-started Instance 2 verifies Instance 1's CSRF token and creates session
    const s2 = invokeServerless(`
      const http = require('http');
      const handler = require('./api/index');
      (async () => {
        const srv = http.createServer((req, res) => handler(req, res));
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const r2 = await fetch('http://127.0.0.1:' + srv.address().port + '/api/admin/login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'nxgen-serverless-test.vercel.app',
            origin: 'https://nxgen-serverless-test.vercel.app',
            cookie: 'nx_csrf=${s1.csrfToken}',
            'x-csrf-token': '${s1.csrfToken}'
          },
          body: JSON.stringify({ email: 'host2@nxgen.edu', password: 'NxgenHost02@2026' })
        });
        const cookies = r2.headers.getSetCookie();
        const body = await r2.json();
        srv.close();
        console.log(JSON.stringify({ status: r2.status, body, cookies }));
      })();
    `);
    assert.strictEqual(s2.status, 200, `Serverless instance 2 login failed: ${JSON.stringify(s2)}`);
    const sessionPair = s2.cookies.find((c) => c.startsWith('nx_admin_session=')).split(';')[0];

    // Separate cold-started Instance 3 verifies persisted session, then expires it and confirms 401
    const s3 = invokeServerless(`
      const http = require('http');
      const { DatabaseSync } = require('node:sqlite');
      const handler = require('./api/index');
      (async () => {
        const srv = http.createServer((req, res) => handler(req, res));
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const port = srv.address().port;
        const me1 = await fetch('http://127.0.0.1:' + port + '/api/admin/me', {
          headers: { cookie: '${sessionPair}' }
        });
        const db = new DatabaseSync(process.env.SQLITE_DB_PATH);
        db.exec('UPDATE sessions SET expires_at = 0');
        db.close();
        const meExpired = await fetch('http://127.0.0.1:' + port + '/api/admin/me', {
          headers: { cookie: '${sessionPair}' }
        });
        srv.close();
        console.log(JSON.stringify({ validStatus: me1.status, expiredStatus: meExpired.status }));
      })();
    `);
    assert.strictEqual(s3.validStatus, 200);
    assert.strictEqual(s3.expiredStatus, 401);

    console.log('13. Testing lazy node:sqlite loading, Postgres SSL/init SQL safety, & serverless JSON error recovery...');
    const pgCheck = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '-e',
          `
          const assert = require('assert');
          const http = require('http');
          const path = require('path');
          const pg = require(require.resolve('pg', { paths: [path.resolve('backend', 'database')] }));
          const calls = [];
          let shouldFail = true;
          pg.Pool = class FakePool {
            constructor(opts) { calls.push({ type: 'pool', opts }); this.opts = opts; }
            async connect() {
              if (shouldFail) { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNREFUSED'; throw e; }
              return {
                async query(sql, params) {
                  calls.push({ type: 'query', sql: String(sql).trim().slice(0, 60), hasBadSyntax: String(sql).includes('ON CONFLICT ((LOWER') });
                  if (String(sql).includes("runtime_signing_secret'") && String(sql).startsWith('SELECT')) return { rows: [{ value: 'persisted-pg-secret-hex-value' }] };
                  return { rows: [] };
                },
                release() {}
              };
            }
            async query(sql) {
              calls.push({ type: 'poolQuery', sql: String(sql).trim().slice(0, 40) });
              return { rows: [] };
            }
            async end() {}
          };
          const handler = require('./api/index');
          const loadedSqlite = process.moduleLoadList.some((m) => m.includes('sqlite'));
          (async () => {
            const srv = http.createServer((req, res) => handler(req, res));
            await new Promise((r) => srv.listen(0, '127.0.0.1', r));
            const p = srv.address().port;
            const rFail = await fetch('http://127.0.0.1:' + p + '/api/csrf-token');
            const failBody = await rFail.json();
            shouldFail = false;
            const rOk = await fetch('http://127.0.0.1:' + p + '/api/csrf-token');
            const okBody = await rOk.json();
            srv.close();
            console.log(JSON.stringify({
              loadedSqlite,
              failStatus: rFail.status,
              failCode: failBody.code,
              okStatus: rOk.status,
              hasCsrf: Boolean(okBody.csrfToken),
              poolOpts: calls.find((c) => c.type === 'pool')?.opts,
              badSql: calls.some((c) => c.hasBadSyntax),
            }));
          })();
          `,
        ],
        {
          cwd: path.resolve(__dirname, '..', '..'),
          env: {
            ...process.env,
            VERCEL: '1',
            POSTGRES_URL: 'postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require&options=project%3Dep-cool',
            SESSION_SECRET: '',
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      ).trim()
    );
    assert.strictEqual(pgCheck.loadedSqlite, false, 'node:sqlite must not be loaded when POSTGRES_URL is used');
    assert.strictEqual(pgCheck.failStatus, 500);
    assert.strictEqual(pgCheck.failCode, 'SERVER_INIT_ERROR');
    assert.strictEqual(pgCheck.okStatus, 200, 'Serverless handler must recover cleanly once DB comes online');
    assert.strictEqual(pgCheck.hasCsrf, true);
    assert.strictEqual(pgCheck.poolOpts.ssl.rejectUnauthorized, false);
    assert.strictEqual(pgCheck.poolOpts.options, 'project=ep-cool');
    assert.strictEqual(pgCheck.badSql, false);

    console.log('14. Verifying vercel.json rewrite order, /api isolation, and api/index.js POST/GET handling...');
    const vercelCfg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', '..', 'vercel.json'), 'utf8')
    );
    assert.strictEqual(vercelCfg.rewrites.length, 2);
    assert.deepStrictEqual(vercelCfg.rewrites[0], {
      source: '/api/(.*)',
      destination: '/api/index.js',
    });
    assert.deepStrictEqual(vercelCfg.rewrites[1], {
      source: '/((?!api/).*)',
      destination: '/index.html',
    });
    assert.ok(fs.existsSync(path.resolve(__dirname, '..', '..', 'api', 'index.js')));

    const apiIndexCheck = invokeServerless(`
      const http = require('http');
      const handler = require('./api/index');
      (async () => {
        const srv = http.createServer((req, res) => handler(req, res));
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const p = srv.address().port;
        const rPost = await fetch('http://127.0.0.1:' + p + '/api/registrations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: 'Vercel Rewrite User',
            rollNumber: 'VR-1',
            email: 'vr1@example.com',
            section: 'A',
            branch: 'CSE',
          }),
        });
        const rCsrf = await fetch('http://127.0.0.1:' + p + '/api/csrf-token');
        const csrfJson = await rCsrf.json();
        srv.close();
        console.log(JSON.stringify({ postStatus: rPost.status, csrfStatus: rCsrf.status, hasCsrf: Boolean(csrfJson.csrfToken) }));
      })();
    `);
    assert.strictEqual(apiIndexCheck.postStatus, 201);
    assert.strictEqual(apiIndexCheck.csrfStatus, 200);
    assert.strictEqual(apiIndexCheck.hasCsrf, true);

    console.log('15. Testing full Supabase REST API (/rest/v1/) flow, auth, RPC accept, students table & Excel export...');
    const httpMod = require('http');
    const sbStore = {
      settings: new Map(),
      admins: [],
      sessions: [],
      pending_registrations: [],
      students: [],
      nextAdminId: 1,
      nextPendingId: 1,
      nextStudentId: 1,
    };
    const supabaseMockSrv = httpMod.createServer(async (req, res) => {
      if (
        req.headers.apikey !== 'test-supabase-service-role-key' ||
        req.headers.authorization !== 'Bearer test-supabase-service-role-key'
      ) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'Invalid API key' }));
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) : null;
      const u = new URL(req.url, 'http://127.0.0.1');
      const rel = u.pathname.replace(/^\/rest\/v1/, '');
      const prefer = String(req.headers.prefer || '');

      const sendJson = (code, data, extraHeaders = {}) => {
        res.writeHead(code, { 'Content-Type': 'application/json', ...extraHeaders });
        return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data));
      };

      if (rel === '/settings') {
        if (req.method === 'GET') {
          const keyEq = u.searchParams.get('key');
          let rows = Array.from(sbStore.settings.entries()).map(([key, value]) => ({ key, value }));
          if (keyEq && keyEq.startsWith('eq.')) rows = rows.filter((r) => r.key === keyEq.slice(3));
          if (keyEq && keyEq.startsWith('in.(')) {
            const keys = keyEq.slice(4, -1).split(',');
            rows = rows.filter((r) => keys.includes(r.key));
          }
          return sendJson(200, rows);
        }
        if (req.method === 'POST') {
          const items = Array.isArray(body) ? body : [body];
          for (const item of items) {
            const exists = sbStore.settings.has(item.key);
            if (!exists || prefer.includes('resolution=merge-duplicates')) {
              sbStore.settings.set(item.key, item.value);
            }
          }
          return sendJson(201, []);
        }
      }

      if (rel === '/admins') {
        if (req.method === 'GET') {
          const emailEq = u.searchParams.get('email');
          let rows = sbStore.admins;
          if (emailEq && emailEq.startsWith('eq.')) {
            rows = rows.filter((r) => r.email.toLowerCase() === emailEq.slice(3).toLowerCase());
          }
          return sendJson(200, rows);
        }
        if (req.method === 'POST') {
          const items = Array.isArray(body) ? body : [body];
          for (const item of items) {
            if (!sbStore.admins.some((a) => a.email.toLowerCase() === item.email.toLowerCase())) {
              sbStore.admins.push({ id: sbStore.nextAdminId++, ...item });
            }
          }
          return sendJson(201, []);
        }
      }

      if (rel === '/sessions') {
        if (req.method === 'GET') {
          const th = (u.searchParams.get('token_hash') || '').replace(/^eq\./, '');
          const exp = Number((u.searchParams.get('expires_at') || 'gt.0').replace(/^gt\./, ''));
          return sendJson(
            200,
            sbStore.sessions.filter((s) => s.token_hash === th && s.expires_at > exp)
          );
        }
        if (req.method === 'POST') {
          sbStore.sessions.push({ ...body });
          return sendJson(201, []);
        }
        if (req.method === 'DELETE') {
          const th = u.searchParams.get('token_hash');
          const exp = u.searchParams.get('expires_at');
          if (th?.startsWith('eq.')) {
            sbStore.sessions = sbStore.sessions.filter((s) => s.token_hash !== th.slice(3));
          } else if (exp?.startsWith('lte.')) {
            const cut = Number(exp.slice(4));
            sbStore.sessions = sbStore.sessions.filter((s) => s.expires_at > cut);
          }
          return sendJson(200, []);
        }
      }

      if (rel === '/pending_registrations') {
        if (req.method === 'HEAD' || (req.method === 'GET' && prefer.includes('count=exact'))) {
          const exp = Number((u.searchParams.get('expires_at') || 'gt.0').replace(/^gt\./, ''));
          const count = sbStore.pending_registrations.filter(
            (p) => p.status === 'pending' && p.expires_at > exp
          ).length;
          return sendJson(200, [], { 'Content-Range': `0-0/${count}` });
        }
        if (req.method === 'GET') {
          const pt = (u.searchParams.get('pass_token') || '').replace(/^eq\./, '');
          return sendJson(200, sbStore.pending_registrations.filter((p) => p.pass_token === pt));
        }
        if (req.method === 'POST') {
          const rec = { id: sbStore.nextPendingId++, accepted_student_id: null, accepted_by: '', resolved_at: null, ...body };
          sbStore.pending_registrations.push(rec);
          return sendJson(201, [rec]);
        }
        if (req.method === 'DELETE') {
          return sendJson(200, []);
        }
      }

      if (rel === '/rpc/accept_pending_registration' && req.method === 'POST') {
        const p = sbStore.pending_registrations.find((r) => r.pass_token === body.p_pass_token);
        if (!p) return sendJson(200, { ok: false, status: 404, error: 'Student QR pass not found.' });
        if (p.status === 'accepted') {
          return sendJson(200, { ok: false, status: 409, error: `This student QR pass has already been accepted and saved by ${p.accepted_by}.` });
        }
        const stu = {
          id: sbStore.nextStudentId++,
          full_name: p.full_name,
          roll_number: p.roll_number,
          email: p.email,
          section: p.section,
          branch: p.branch,
          accepted_by: body.p_host_email,
          registered_at: new Date().toISOString(),
        };
        sbStore.students.push(stu);
        p.status = 'accepted';
        p.accepted_student_id = stu.id;
        p.accepted_by = body.p_host_email;
        return sendJson(200, { ok: true, student: { serial_number: sbStore.students.length, ...stu } });
      }

      if (rel === '/students') {
        if (req.method === 'HEAD') {
          const br = u.searchParams.get('branch');
          const rows = br?.startsWith('eq.')
            ? sbStore.students.filter((s) => s.branch === br.slice(3))
            : sbStore.students;
          return sendJson(200, [], { 'Content-Range': `0-0/${rows.length}` });
        }
        return sendJson(200, sbStore.students);
      }

      if (rel === '/students_numbered') {
        const idEq = u.searchParams.get('id');
        let rows = sbStore.students.map((s, idx) => ({ serial_number: idx + 1, ...s }));
        if (idEq?.startsWith('eq.')) rows = rows.filter((r) => r.id === Number(idEq.slice(3)));
        const orParam = u.searchParams.get('or');
        if (orParam) {
          const m = orParam.match(/ilike\.\*([^*]+)\*/);
          if (m) {
            const q = m[1].toLowerCase();
            rows = rows.filter(
              (r) =>
                r.full_name.toLowerCase().includes(q) ||
                r.roll_number.toLowerCase().includes(q) ||
                r.email.toLowerCase().includes(q)
            );
          }
        }
        return sendJson(200, rows, { 'Content-Range': `0-${Math.max(0, rows.length - 1)}/${rows.length}` });
      }

      return sendJson(404, { error: `Unhandled mock route: ${rel}` });
    });
    await new Promise((r) => supabaseMockSrv.listen(0, '127.0.0.1', r));
    try {
      const sbPort = supabaseMockSrv.address().port;
      const { stdout: sbOut } = await execFileAsync(
        process.execPath,
        [
          '-e',
          `
          const assert = require('assert');
          const http = require('http');
          const handler = require('./api/index');
          (async () => {
            const srv = http.createServer((req, res) => handler(req, res));
            await new Promise((r) => srv.listen(0, '127.0.0.1', r));
            const base = 'http://127.0.0.1:' + srv.address().port;

            const regRes = await fetch(base + '/api/registrations', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                fullName: 'Supabase Student',
                rollNumber: '53',
                email: 'sb53@example.com',
                section: 'A',
                branch: 'CSE',
              }),
            });
            const regJson = await regRes.json();

            const csrfRes = await fetch(base + '/api/csrf-token');
            const csrfCookie = csrfRes.headers.getSetCookie().find((c) => c.startsWith('nx_csrf=')).split(';')[0];
            const { csrfToken } = await csrfRes.json();

            const loginRes = await fetch(base + '/api/admin/login', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                cookie: csrfCookie,
                'x-csrf-token': csrfToken,
              },
              body: JSON.stringify({ email: 'host1@nxgen.edu', password: 'NxgenHost01@2026' }),
            });
            const loginJson = await loginRes.json();
            const sessionCookie = loginRes.headers.getSetCookie().find((c) => c.startsWith('nx_admin_session=')).split(';')[0];
            const postCsrfCookie = loginRes.headers.getSetCookie().find((c) => c.startsWith('nx_csrf=')).split(';')[0];
            const authHeaders = {
              'Content-Type': 'application/json',
              cookie: sessionCookie + '; ' + postCsrfCookie,
              'x-csrf-token': loginJson.csrfToken,
            };

            const acceptRes = await fetch(base + '/api/admin/scan/accept', {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ passToken: regJson.passToken }),
            });
            const dupAcceptRes = await fetch(base + '/api/admin/scan/accept', {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ passToken: regJson.passToken }),
            });
            const passStatusRes = await fetch(base + '/api/registrations/status/' + regJson.passToken);
            const passStatusJson = await passStatusRes.json();
            const dashRes = await fetch(base + '/api/admin/students?search=sb53@example.com', {
              headers: { cookie: sessionCookie },
            });
            const dashJson = await dashRes.json();
            const excelRes = await fetch(base + '/api/admin/excel/download', {
              headers: { cookie: sessionCookie },
            });
            srv.close();
            console.log(JSON.stringify({
              regStatus: regRes.status,
              loginStatus: loginRes.status,
              acceptStatus: acceptRes.status,
              dupAcceptStatus: dupAcceptRes.status,
              passStatus: passStatusJson.status,
              serial: passStatusJson.serialNumber,
              dashTotal: dashJson.stats.totalStudents,
              storageMode: dashJson.excelSync.storageMode,
              excelStatus: excelRes.status,
            }));
          })();
          `,
        ],
        {
          cwd: path.resolve(__dirname, '..', '..'),
          env: {
            ...process.env,
            VERCEL: '1',
            POSTGRES_URL: '',
            DATABASE_URL: '',
            SESSION_SECRET: '',
            SUPABASE_URL: `http://127.0.0.1:${sbPort}/rest/v1/`,
            SUPABASE_SERVICE_ROLE_KEY: 'test-supabase-service-role-key',
            EXCEL_EXPORT_PATH: path.join(tmpDir, 'sb-1.xlsx'),
          },
          encoding: 'utf8',
          timeout: 15000,
        }
      );
      const sbResult = JSON.parse(sbOut.trim());
      assert.strictEqual(sbResult.regStatus, 201);
      assert.strictEqual(sbResult.loginStatus, 200);
      assert.strictEqual(sbResult.acceptStatus, 201);
      assert.strictEqual(sbResult.dupAcceptStatus, 409);
      assert.strictEqual(sbResult.passStatus, 'accepted');
      assert.strictEqual(sbResult.serial, 1);
      assert.strictEqual(sbResult.dashTotal, 1);
      assert.strictEqual(sbResult.storageMode, 'supabase');
      assert.strictEqual(sbResult.excelStatus, 200);
    } finally {
      await new Promise((r) => supabaseMockSrv.close(r));
    }

    console.log('ALL BACKEND INTEGRATION TESTS PASSED!');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('INTEGRATION TEST FAILED:', err);
  process.exit(1);
});
