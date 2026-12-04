const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const config = require('../config/env');

function buildRestEndpoint(pathAndQuery) {
  const cleanPath = pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`;
  return `${config.supabaseRestUrl}${cleanPath}`;
}

function parseContentRangeTotal(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return 0;
  const slashIdx = headerValue.lastIndexOf('/');
  if (slashIdx === -1) return 0;
  const rawTotal = headerValue.slice(slashIdx + 1).trim();
  if (rawTotal === '*') return 0;
  const parsed = Number.parseInt(rawTotal, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function formatSupabaseError(status, payload, rawText) {
  const code = payload?.code || '';
  const msg = payload?.message || payload?.error || rawText || `Supabase HTTP ${status}`;
  if (code === 'PGRST205' || code === '42P01' || /could not find the table/i.test(msg)) {
    const err = new Error(
      'Supabase schema tables not found. Run supabase/schema.sql in Supabase Dashboard -> SQL Editor first.'
    );
    err.status = 500;
    err.code = code || 'SUPABASE_SCHEMA_MISSING';
    return err;
  }
  if (status === 401 || status === 403 || /invalid api key|jwt/i.test(msg)) {
    const err = new Error(
      'Supabase authentication failed. Verify SUPABASE_SERVICE_ROLE_KEY in your environment variables.'
    );
    err.status = 500;
    err.code = 'SUPABASE_AUTH_FAILED';
    return err;
  }
  const err = new Error(msg);
  err.status = status >= 500 ? 500 : status;
  err.code = code || 'SUPABASE_ERROR';
  return err;
}

async function restRequest(pathAndQuery, options = {}) {
  const {
    method = 'GET',
    headers: extraHeaders = {},
    body,
    parseCount = false,
  } = options;

  const headers = {
    apikey: config.supabaseServiceRoleKey,
    Authorization: `Bearer ${config.supabaseServiceRoleKey}`,
    Accept: 'application/json',
    ...extraHeaders,
  };

  let serializedBody;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(body);
  }

  const res = await fetch(buildRestEndpoint(pathAndQuery), {
    method,
    headers,
    body: serializedBody,
    signal: AbortSignal.timeout(15000),
    cache: 'no-store',
  });

  const rawText = method === 'HEAD' ? '' : await res.text();
  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch (_) {
      data = null;
    }
  }

  if (!res.ok) {
    throw formatSupabaseError(res.status, data, rawText);
  }

  const totalCount = parseCount
    ? parseContentRangeTotal(res.headers.get('content-range'))
    : null;

  return { data, totalCount };
}

function sanitizePostgrestPattern(raw) {
  return String(raw || '')
    .trim()
    .replace(/[%*(),\\"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function initSupabase({ accounts, publicUserUrl, computeFingerprint }) {
  // Probe settings table first to confirm connectivity and schema readiness
  await restRequest('/settings?select=key&limit=1');

  if (!config.hasExplicitSessionSecret) {
    const candidate = crypto.randomBytes(32).toString('hex');
    await restRequest('/settings?on_conflict=key', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: {
        key: 'runtime_signing_secret',
        value: candidate,
        updated_at: new Date().toISOString(),
      },
    });
    const { data } = await restRequest(
      '/settings?key=eq.runtime_signing_secret&select=value&limit=1'
    );
    if (data?.[0]?.value) {
      config.setRuntimeSessionSecret(data[0].value);
    }
  }

  if (accounts.length > 0) {
    const { data: existingRows } = await restRequest(
      '/admins?select=id,email,env_fingerprint'
    );
    const existingMap = new Map(
      (existingRows || []).map((r) => [String(r.email || '').toLowerCase(), r])
    );

    const toInsert = [];
    for (const acc of accounts) {
      const material = acc.passwordHash || acc.passwordPlain;
      const fingerprint = computeFingerprint(acc.email, material);
      const existing = existingMap.get(acc.email.toLowerCase());

      if (existing && existing.env_fingerprint === fingerprint) {
        continue;
      }

      const hash = acc.passwordHash || bcrypt.hashSync(acc.passwordPlain, 12);
      if (existing) {
        await restRequest(`/admins?id=eq.${encodeURIComponent(existing.id)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: {
            email: acc.email,
            password_hash: hash,
            env_fingerprint: fingerprint,
            updated_at: new Date().toISOString(),
          },
        });
        await restRequest(`/sessions?admin_id=eq.${encodeURIComponent(existing.id)}`, {
          method: 'DELETE',
        });
      } else {
        toInsert.push({
          email: acc.email,
          password_hash: hash,
          env_fingerprint: fingerprint,
        });
      }
    }

    if (toInsert.length > 0) {
      await restRequest('/admins?on_conflict=email', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: toInsert,
      });
    }
  }

  const { data: urlSettings } = await restRequest(
    '/settings?key=in.(public_user_url,last_env_public_url)&select=key,value'
  );
  const urlMap = new Map((urlSettings || []).map((r) => [r.key, r.value]));
  if (!urlMap.has('public_user_url') || urlMap.get('last_env_public_url') !== publicUserUrl) {
    const nowIso = new Date().toISOString();
    await restRequest('/settings?on_conflict=key', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: [
        { key: 'public_user_url', value: publicUserUrl, updated_at: nowIso },
        { key: 'last_env_public_url', value: publicUserUrl, updated_at: nowIso },
      ],
    });
  }

  await restRequest(`/sessions?expires_at=lte.${Date.now()}`, {
    method: 'DELETE',
  });
}

async function getSetting(key, fallback = null) {
  const { data } = await restRequest(
    `/settings?key=eq.${encodeURIComponent(key)}&select=value&limit=1`
  );
  return data?.[0]?.value ?? fallback;
}

async function setSetting(key, value) {
  await restRequest('/settings?on_conflict=key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: {
      key,
      value: String(value),
      updated_at: new Date().toISOString(),
    },
  });
}

async function getAllStudentsForExport() {
  const all = [];
  const batchSize = 1000;
  let offset = 0;

  while (true) {
    const { data } = await restRequest(
      `/students?select=id,full_name,roll_number,email,section,branch,accepted_by,registered_at&order=id.asc&limit=${batchSize}&offset=${offset}`
    );
    const rows = Array.isArray(data) ? data : [];
    for (const row of rows) {
      all.push({
        serial_number: all.length + 1,
        ...row,
      });
    }
    if (rows.length < batchSize) {
      break;
    }
    offset += batchSize;
  }

  return all;
}

async function getDashboardStats() {
  const [totalRes, cseRes, aimlRes] = await Promise.all([
    restRequest('/students?select=id', {
      method: 'HEAD',
      headers: { Prefer: 'count=exact' },
      parseCount: true,
    }),
    restRequest('/students?branch=eq.CSE&select=id', {
      method: 'HEAD',
      headers: { Prefer: 'count=exact' },
      parseCount: true,
    }),
    restRequest('/students?branch=eq.AI%2FML&select=id', {
      method: 'HEAD',
      headers: { Prefer: 'count=exact' },
      parseCount: true,
    }),
  ]);

  const totalStudents = Number(totalRes.totalCount || 0);
  const cseStudents = Number(cseRes.totalCount || 0);
  const aimlStudents = Number(aimlRes.totalCount || 0);
  return {
    totalStudents,
    cseStudents,
    aimlStudents,
    otherBranchStudents: Math.max(0, totalStudents - cseStudents - aimlStudents),
  };
}

async function queryStudents({
  search = '',
  branch = '',
  section = '',
  sortBy = 'serial_number',
  sortOrder = 'desc',
  page = 1,
  limit = 10,
}) {
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
  const safeDir = String(sortOrder).toLowerCase() === 'asc' ? 'asc' : 'desc';
  const sortMap = {
    serial_number: 'serial_number',
    full_name: 'full_name',
    roll_number: 'roll_number',
    email: 'email',
    section: 'section',
    branch: 'branch',
    accepted_by: 'accepted_by',
    registered_at: 'registered_at',
  };
  const sortCol = sortMap[sortBy] || 'serial_number';

  const params = new URLSearchParams();
  params.set(
    'select',
    'serial_number,id,full_name,roll_number,email,section,branch,accepted_by,registered_at'
  );

  const cleanSearch = sanitizePostgrestPattern(search);
  if (cleanSearch) {
    const pattern = `*${cleanSearch}*`;
    params.set(
      'or',
      `(full_name.ilike.${pattern},roll_number.ilike.${pattern},email.ilike.${pattern},accepted_by.ilike.${pattern})`
    );
  }
  if (branch && branch !== 'ALL') {
    params.set('branch', `eq.${branch}`);
  }
  if (section && section !== 'ALL') {
    params.set('section', `eq.${section}`);
  }

  params.set('order', `${sortCol}.${safeDir},id.${safeDir}`);

  const requestedPage = Math.max(1, Number.parseInt(page, 10) || 1);
  const fetchPage = async (targetPage) => {
    const p = new URLSearchParams(params);
    p.set('limit', String(safeLimit));
    p.set('offset', String((targetPage - 1) * safeLimit));
    return restRequest(`/students_numbered?${p.toString()}`, {
      headers: { Prefer: 'count=exact' },
      parseCount: true,
    });
  };

  let res = await fetchPage(requestedPage);
  const filteredTotal = Number(res.totalCount || 0);
  const totalPages = Math.max(1, Math.ceil(filteredTotal / safeLimit));
  const safePage = Math.min(totalPages, requestedPage);

  if (safePage !== requestedPage) {
    res = await fetchPage(safePage);
  }

  return {
    students: Array.isArray(res.data) ? res.data : [],
    pagination: {
      page: safePage,
      limit: safeLimit,
      totalItems: filteredTotal,
      totalPages,
    },
  };
}

async function findAdminByEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  const { data } = await restRequest(
    `/admins?email=eq.${encodeURIComponent(normalized)}&select=id,email,password_hash&limit=1`
  );
  return data?.[0] ? { ...data[0] } : null;
}

async function createSession({ tokenHash, adminId, email, csrfSecret, ipAddress, userAgent, expiresAt }) {
  await restRequest('/sessions', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: {
      token_hash: tokenHash,
      admin_id: adminId,
      email,
      csrf_secret: csrfSecret,
      ip_address: ipAddress || '',
      user_agent: userAgent || '',
      expires_at: expiresAt,
    },
  });
}

async function findValidSession(tokenHash) {
  const { data } = await restRequest(
    `/sessions?token_hash=eq.${encodeURIComponent(tokenHash)}&expires_at=gt.${Date.now()}&select=token_hash,admin_id,email,csrf_secret,expires_at&limit=1`
  );
  return data?.[0] ? { ...data[0], expires_at: Number(data[0].expires_at) } : null;
}

async function deleteSession(tokenHash) {
  await restRequest(`/sessions?token_hash=eq.${encodeURIComponent(tokenHash)}`, {
    method: 'DELETE',
  });
}

async function purgeExpiredSessions() {
  const now = Date.now();
  const cutoffIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  await Promise.all([
    restRequest(`/sessions?expires_at=lte.${now}`, { method: 'DELETE' }),
    restRequest(
      `/pending_registrations?status=eq.pending&expires_at=lte.${now}`,
      { method: 'DELETE' }
    ),
    restRequest(
      `/pending_registrations?status=in.(superseded,rejected)&created_at=lt.${encodeURIComponent(cutoffIso)}`,
      { method: 'DELETE' }
    ),
  ]);
}

async function createPendingRegistration({
  passToken,
  fullName,
  rollNumber,
  email,
  section,
  branch,
  createdAt,
  expiresAt,
}) {
  const { data } = await restRequest(
    '/pending_registrations?select=id,pass_token,full_name,roll_number,email,section,branch,status,created_at,expires_at',
    {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: {
        pass_token: passToken,
        full_name: fullName,
        roll_number: rollNumber,
        email: email || '',
        section,
        branch,
        status: 'pending',
        created_at: createdAt,
        expires_at: expiresAt,
      },
    }
  );
  return data?.[0] ? { ...data[0], expires_at: Number(data[0].expires_at) } : null;
}

async function findPendingRegistrationByToken(passToken) {
  const { data } = await restRequest(
    `/pending_registrations?pass_token=eq.${encodeURIComponent(passToken)}&select=id,pass_token,full_name,roll_number,email,section,branch,status,accepted_student_id,accepted_by,created_at,expires_at,resolved_at&limit=1`
  );
  return data?.[0] ? { ...data[0], expires_at: Number(data[0].expires_at) } : null;
}

async function getPendingRegistrationStatus(passToken) {
  const pending = await findPendingRegistrationByToken(passToken);
  if (!pending) return null;

  let serialNumber = null;
  if (pending.status === 'accepted' && pending.accepted_student_id) {
    const { data } = await restRequest(
      `/students_numbered?id=eq.${encodeURIComponent(pending.accepted_student_id)}&select=serial_number&limit=1`
    );
    serialNumber = data?.[0]?.serial_number ?? null;
  }

  const isExpired = pending.status === 'pending' && Number(pending.expires_at) <= Date.now();
  return {
    status: isExpired ? 'expired' : pending.status,
    serialNumber,
    acceptedBy: pending.accepted_by || '',
    resolvedAt: pending.resolved_at,
  };
}

async function acceptPendingRegistration(passToken, hostEmail = '') {
  const { data } = await restRequest('/rpc/accept_pending_registration', {
    method: 'POST',
    body: {
      p_pass_token: passToken,
      p_host_email: hostEmail,
    },
  });

  if (!data || data.ok !== true || !data.student) {
    const err = new Error(data?.error || 'Unable to accept student QR pass.');
    err.status = Number(data?.status) || 500;
    throw err;
  }

  return data.student;
}

async function rejectPendingRegistration(passToken, hostEmail = '') {
  const now = new Date().toISOString();
  const pending = await findPendingRegistrationByToken(passToken);

  if (!pending) {
    const err = new Error('Student QR pass not found.');
    err.status = 404;
    throw err;
  }
  if (pending.status !== 'pending') {
    const err = new Error(`This QR pass has already been ${pending.status}.`);
    err.status = 400;
    throw err;
  }

  await restRequest(
    `/pending_registrations?pass_token=eq.${encodeURIComponent(passToken)}&status=eq.pending`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: {
        status: 'rejected',
        accepted_by: hostEmail,
        resolved_at: now,
      },
    }
  );

  return { passToken, status: 'rejected', resolvedAt: now };
}

async function getPendingCount() {
  const { totalCount } = await restRequest(
    `/pending_registrations?status=eq.pending&expires_at=gt.${Date.now()}&select=id`,
    {
      method: 'HEAD',
      headers: { Prefer: 'count=exact' },
      parseCount: true,
    }
  );
  return Number(totalCount || 0);
}

module.exports = {
  initSupabase,
  getSetting,
  setSetting,
  getAllStudentsForExport,
  getDashboardStats,
  queryStudents,
  findAdminByEmail,
  createSession,
  findValidSession,
  deleteSession,
  purgeExpiredSessions,
  createPendingRegistration,
  findPendingRegistrationByToken,
  getPendingRegistrationStatus,
  acceptPendingRegistration,
  rejectPendingRegistration,
  getPendingCount,
};
