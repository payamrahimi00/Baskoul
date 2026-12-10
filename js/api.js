'use strict';

const pagePath = window.location.pathname.replace(/\/+$/, '');
const sharePath = pagePath.indexOf('/share/');
const inferredBasePath = sharePath >= 0
    ? pagePath.slice(0, sharePath)
    : pagePath.replace(/\/Index\.html$/i, '');
const apiBasePath = String(window.APP_BASE_PATH || inferredBasePath).replace(/\/+$/, '');

window.apiFetch = (path, options = {}) => fetch(`${apiBasePath}${path}`, {
    credentials: 'same-origin',
    ...options
});
