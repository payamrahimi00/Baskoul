'use strict';

(function (root) {
  function normalizeBasePath(value) {
    const path = String(value || '').trim();
    if (!path || path === '/') return '';
    return `/${path.split('/').filter(Boolean).join('/')}`;
  }

  function inferBasePath() {
    const configured = root.APP_BASE_PATH;
    if (typeof configured === 'string' && configured.trim()) {
      return normalizeBasePath(configured);
    }

    const pathname = root.location?.pathname || '/';
    const sharePath = pathname.indexOf('/share/');
    if (sharePath >= 0) return normalizeBasePath(pathname.slice(0, sharePath));
    if (/\/Index\.html$/i.test(pathname)) {
      return normalizeBasePath(pathname.replace(/\/Index\.html$/i, ''));
    }
    return normalizeBasePath(pathname);
  }

  const basePath = inferBasePath();
  const API_ROUTE_NOT_FOUND = 'API_ROUTE_NOT_FOUND';

  function resolveUrl(path) {
    const value = String(path || '');
    if (!value.startsWith('/') || value.startsWith('//')) {
      throw new TypeError('API paths must be origin-relative paths beginning with /.');
    }
    if (value !== '/api' && !value.startsWith('/api/')) {
      throw new TypeError('API paths must start with /api/.');
    }
    return `${basePath}${value}`;
  }

  function requestUrl(path, query) {
    const url = new URL(resolveUrl(path), root.location?.origin || 'http://localhost');
    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    return root.location?.origin ? `${url.pathname}${url.search}` : url.toString();
  }

  class ApiError extends Error {
    constructor(message, options) {
      super(message);
      this.name = 'ApiError';
      this.status = options.status;
      this.code = options.code;
      this.method = options.method;
      this.url = options.url;
      this.data = options.data;
    }
  }

  async function fetchResponse(path, options) {
    const settings = { ...options };
    const url = requestUrl(path, settings.query);
    delete settings.query;
    const method = String(settings.method || 'GET').toUpperCase();
    const headers = new Headers(settings.headers || {});
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    if (settings.body !== undefined && settings.body !== null &&
        typeof settings.body === 'object' &&
        !(settings.body instanceof FormData) &&
        !(settings.body instanceof Blob) &&
        !(settings.body instanceof ArrayBuffer) &&
        !ArrayBuffer.isView(settings.body)) {
      settings.body = JSON.stringify(settings.body);
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    }
    settings.headers = headers;
    settings.credentials = settings.credentials || 'same-origin';
    return root.fetch(url, settings);
  }

  async function readResponse(response, responseType) {
    if (responseType === 'response') return response;
    if (responseType === 'blob') return response.blob();
    if (responseType === 'text') return response.text();
    if (response.status === 204) return null;
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('json')) return response.text();
    return response.json();
  }

  async function request(path, options) {
    const settings = { ...options };
    const responseType = settings.responseType || 'json';
    const timeoutMs = Number(settings.timeoutMs) || 0;
    delete settings.responseType;
    delete settings.timeoutMs;

    let timer;
    if (timeoutMs > 0) {
      const controller = new AbortController();
      if (settings.signal) {
        if (settings.signal.aborted) controller.abort(settings.signal.reason);
        else settings.signal.addEventListener('abort', () => controller.abort(settings.signal.reason), { once: true });
      }
      settings.signal = controller.signal;
      timer = setTimeout(() => controller.abort(new Error('API request timed out.')), timeoutMs);
    }

    try {
      const response = await fetchResponse(path, settings);
      const data = await readResponse(response, response.ok ? responseType : 'json');
      if (!response.ok) {
        const method = String(settings.method || 'GET').toUpperCase();
        const code = response.status === 404 ? API_ROUTE_NOT_FOUND : 'API_REQUEST_FAILED';
        const message = response.status === 404
          ? `API route not found: ${method} ${new URL(response.url).pathname}. Check the API route and APP_BASE_PATH.`
          : data?.message || `API request failed with status ${response.status}.`;
        throw new ApiError(message, { status: response.status, code, method, url: response.url, data });
      }
      return data;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function withMethod(method) {
    return (path, body, options) => {
      const settings = { ...options, method };
      if (body !== undefined) settings.body = body;
      return request(path, settings);
    };
  }

  root.BaskoulAPI = Object.freeze({
    basePath,
    ApiError,
    fetch: fetchResponse,
    request,
    get: (path, options) => request(path, options),
    post: withMethod('POST'),
    put: withMethod('PUT'),
    patch: withMethod('PATCH'),
    delete: (path, options) => request(path, { ...options, method: 'DELETE' })
  });
})(typeof window !== 'undefined' ? window : globalThis);
