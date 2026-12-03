const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');

export function apiUrl(path) {
  return `${API_BASE}${path}`;
}

function readCookie(name) {
  const match = document.cookie
    .split('; ')
    .find((row) => row.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.split('=')[1]) : '';
}

let cachedCsrfToken = '';

export async function ensureCsrfToken(forceRefresh = false) {
  if (!forceRefresh) {
    const fromCookie = readCookie('nx_csrf');
    if (fromCookie) {
      cachedCsrfToken = fromCookie;
      return fromCookie;
    }
    if (cachedCsrfToken) {
      return cachedCsrfToken;
    }
  }

  const res = await fetch(apiUrl('/api/csrf-token'), {
    method: 'GET',
    credentials: 'include',
  });
  if (!res.ok) {
    throw new Error('Failed to initialize security token.');
  }
  const data = await res.json();
  cachedCsrfToken = data.csrfToken || '';
  return cachedCsrfToken;
}

async function request(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});

  if (options.body && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }

  if (options.csrf && method !== 'GET' && method !== 'HEAD') {
    const token = await ensureCsrfToken();
    if (token) {
      headers.set('X-CSRF-Token', token);
    }
  }

  const response = await fetch(apiUrl(path), {
    ...options,
    method,
    headers,
    credentials: 'include',
  });

  if (options.responseType === 'blob') {
    if (!response.ok) {
      let msg = 'Download failed.';
      try {
        const errJson = await response.json();
        msg = errJson.error || msg;
      } catch (_) {
        // ignore parse failure
      }
      const err = new Error(msg);
      err.status = response.status;
      throw err;
    }
    return response;
  }

  let data = null;
  try {
    data = await response.json();
  } catch (_) {
    data = null;
  }

  if (!response.ok) {
    const err = new Error(data?.error || 'Request failed.');
    err.status = response.status;
    err.errors = data?.errors || null;
    throw err;
  }

  return data;
}

export const api = {
  submitRegistration(payload) {
    return request('/api/registrations', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getPassStatus(passToken) {
    return request(`/api/registrations/status/${encodeURIComponent(passToken)}`, {
      method: 'GET',
    });
  },

  async adminLogin({ email, password }) {
    const res = await request('/api/admin/login', {
      method: 'POST',
      csrf: true,
      body: JSON.stringify({ email, password }),
    });
    if (res?.csrfToken) {
      cachedCsrfToken = res.csrfToken;
    }
    return res;
  },

  async adminLogout() {
    const res = await request('/api/admin/logout', {
      method: 'POST',
      csrf: true,
    });
    if (res?.csrfToken) {
      cachedCsrfToken = res.csrfToken;
    }
    return res;
  },

  getAdminSession() {
    return request('/api/admin/me', { method: 'GET' });
  },

  getDashboardData(params = {}) {
    const query = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        query.set(key, String(value));
      }
    });
    return request(`/api/admin/students?${query.toString()}`, { method: 'GET' });
  },

  async exportExcel() {
    const res = await request('/api/admin/excel/export', {
      method: 'POST',
      csrf: true,
      responseType: 'blob',
    });
    return res.blob();
  },

  async downloadRegistrationFile() {
    const res = await request('/api/admin/excel/download', {
      method: 'GET',
      responseType: 'blob',
    });
    return res.blob();
  },

  getQrCode() {
    return request('/api/admin/qr', { method: 'GET' });
  },

  regenerateQrCode(url) {
    return request('/api/admin/qr/regenerate', {
      method: 'POST',
      csrf: true,
      body: JSON.stringify({ url }),
    });
  },

  async downloadQrPng() {
    const res = await request('/api/admin/qr/download', {
      method: 'GET',
      responseType: 'blob',
    });
    return res.blob();
  },

  verifyScannedStudentQr(qrData) {
    return request('/api/admin/scan/verify', {
      method: 'POST',
      csrf: true,
      body: JSON.stringify({ qrData }),
    });
  },

  acceptScannedStudent(passToken) {
    return request('/api/admin/scan/accept', {
      method: 'POST',
      csrf: true,
      body: JSON.stringify({ passToken }),
    });
  },

  rejectScannedStudent(passToken) {
    return request('/api/admin/scan/reject', {
      method: 'POST',
      csrf: true,
      body: JSON.stringify({ passToken }),
    });
  },
};
