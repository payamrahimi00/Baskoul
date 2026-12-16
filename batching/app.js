'use strict';

const APP_BASE_PATH = window.APP_BASE_PATH || '';
const state = { grades: [], entries: [], stats: {}, capacityCementKg: 0, openingCementKg: 0 };
const apiFetch = (url, options = {}) => fetch(`${APP_BASE_PATH}${url}`, {
  ...options,
  credentials: 'same-origin'
});
let refreshTimer;

const byId = id => document.getElementById(id);
const number = value => new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 2 }).format(Number(value) || 0);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[character]));

async function request(url, options) {
  const response = await apiFetch(url, options);
  const data = await response.json();
  if (!response.ok || data.success === false) {
    throw new Error(data.message || `درخواست ناموفق بود (${response.status}).`);
  }
  return data;
}

function showNotice(message, isError = false) {
  const notice = byId('notice');
  notice.textContent = message;
  notice.classList.toggle('success', !isError && Boolean(message));
}

function showLoginMessage(message) {
  byId('loginMessage').textContent = message;
}

function todayJalali() {
  try {
    return new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function showDashboard(username) {
  byId('loginGate').hidden = true;
  byId('dashboard').hidden = false;
  byId('accountLabel').textContent = `${username} | اپراتور بچینگ`;
  if (!byId('entryDate').value) byId('entryDate').value = todayJalali();
}

async function signIn(event) {
  event.preventDefault();
  showLoginMessage('');
  try {
    const data = await request('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: byId('username').value.trim(),
        password: byId('password').value
      })
    });
    if (data.user?.role !== 'batching') {
      showLoginMessage('این صفحه فقط برای حساب کاربری اپراتور بچینگ است.');
      return;
    }
    byId('password').value = '';
    showDashboard(data.user.username);
    await refreshDashboard();
  } catch (error) {
    showLoginMessage(error.message);
  }
}

async function restoreSession() {
  try {
    const data = await request('/api/session', { cache: 'no-store' });
    if (!data.authenticated) return;
    if (data.user?.role !== 'batching') {
      showLoginMessage('حساب واردشده دسترسی صفحه بچینگ را ندارد.');
      return;
    }
    showDashboard(data.user.username);
    await refreshDashboard();
  } catch (error) {
    showLoginMessage(error.message);
  }
}

async function refreshDashboard() {
  try {
    const [batching, receipts] = await Promise.all([
      request('/api/batching', { cache: 'no-store' }),
      request('/api/batching/concrete-receipts', { cache: 'no-store' })
    ]);
    if (!Array.isArray(batching.grades) || !Array.isArray(batching.entries) || !Array.isArray(receipts.receipts)) {
      throw new Error('ساختار اطلاعات دریافتی از سرور معتبر نیست.');
    }
    state.grades = batching.grades;
    state.entries = batching.entries;
    state.stats = batching.stats || {};
    state.capacityCementKg = Number(batching.capacityCementKg) || 0;
    state.openingCementKg = Number(batching.openingCementKg) || 0;
    renderDashboard(receipts);
    showNotice('اطلاعات از سرور اصلی دریافت شد.');
  } catch (error) {
    showNotice(error.message, true);
  }
}

function renderDashboard(receiptData) {
  const stats = state.stats;
  const stock = Number(stats.cementStockKg) || 0;
  const fillPercent = state.capacityCementKg > 0
    ? Math.max(0, Math.min(100, stock / state.capacityCementKg * 100))
    : null;

  byId('cementStock').textContent = `${number(stock)} kg`;
  byId('cementCapacity').textContent = fillPercent === null
    ? 'ظرفیت بونکر ثبت نشده است'
    : `${number(fillPercent)}٪ از ${number(state.capacityCementKg)} kg`;
  byId('cementFill').style.width = `${fillPercent || 0}%`;
  byId('cementFlow').textContent = `${number(stats.cementReceivedKg)} / ${number(stats.cementConsumedKg)} kg`;
  byId('concreteFlow').textContent = `${number(stats.concreteOutM3)} / ${number(stats.concreteInM3)} m³`;
  byId('capacity').value = state.capacityCementKg || '';
  byId('openingStock').value = state.openingCementKg;

  renderGrades();
  renderGradeTotals();
  renderEntries();
  renderReceipts(receiptData);
  updateEntryFields();
}

function renderGrades() {
  const selected = byId('entryGrade').value;
  const activeGrades = state.grades.filter(grade => grade.active !== false);
  byId('entryGrade').innerHTML = activeGrades.map(grade =>
    `<option value="${escapeHtml(grade.id)}">${escapeHtml(grade.name)} · ${number(grade.cementKgPerM3)} kg/m³</option>`
  ).join('') || '<option value="">ابتدا عیار بتن تعریف کنید</option>';
  if (activeGrades.some(grade => grade.id === selected)) byId('entryGrade').value = selected;

  byId('gradesTable').innerHTML = state.grades.map(grade =>
    `<tr><td>${escapeHtml(grade.name)}</td><td>${number(grade.cementKgPerM3)}</td><td><button class="button secondary" type="button" data-edit-grade="${escapeHtml(grade.id)}">ویرایش</button></td></tr>`
  ).join('') || '<tr><td class="empty" colspan="3">هنوز عیاری ثبت نشده است.</td></tr>';
}

function renderGradeTotals() {
  const rows = (state.stats.byGrade || []).map(grade =>
    `<tr><td>${escapeHtml(grade.name)}</td><td>${number(grade.inM3)}</td><td>${number(grade.outM3)}</td><td>${number(Number(grade.inM3) - Number(grade.outM3))}</td></tr>`
  );
  byId('gradeTotalsTable').innerHTML = rows.join('') ||
    '<tr><td class="empty" colspan="4">هنوز گردش متراژی ثبت نشده است.</td></tr>';
}

function renderEntries() {
  const labels = {
    'concrete-in': 'ورود بتن',
    'concrete-out': 'تولید بتن',
    'cement-in': 'ورودی سیمان'
  };
  byId('entriesTable').innerHTML = state.entries.map(entry =>
    `<tr>
      <td>${escapeHtml(entry.date)}</td>
      <td>${labels[entry.type] || '—'}</td>
      <td>${escapeHtml(entry.gradeName || '—')}</td>
      <td>${entry.volumeM3 ? `${number(entry.volumeM3)} m³` : '—'}</td>
      <td>${entry.cementKg ? `${number(entry.cementKg)} kg` : '—'}</td>
      <td>${escapeHtml(entry.reference || '—')}</td>
      <td>${escapeHtml(entry.createdBy || '—')}</td>
      <td><button class="button secondary" type="button" data-edit-entry="${escapeHtml(entry.id)}">ویرایش</button></td>
    </tr>`
  ).join('') || '<tr><td class="empty" colspan="8">هنوز عملیاتی ثبت نشده است.</td></tr>';
}

function renderReceipts(data) {
  byId('receiptSummary').textContent = `${number(data.total ?? data.receipts.length)} قبض بتن از سرور اصلی دریافت شد.`;
  byId('receiptsTable').innerHTML = data.receipts.map(receipt =>
    `<tr>
      <td>${escapeHtml(receipt.ticketNo)}</td>
      <td>${escapeHtml(receipt.date || '—')}</td>
      <td>${escapeHtml(receipt.time || '—')}</td>
      <td>${escapeHtml(receipt.customer || '—')}</td>
      <td>${escapeHtml(receipt.product || '—')}</td>
      <td>${number(receipt.net)} kg</td>
      <td>${number(receipt.volumeM3)} m³</td>
    </tr>`
  ).join('') || '<tr><td class="empty" colspan="7">قبض بتن خروجی ثبت نشده است.</td></tr>';
}

function updateEntryFields() {
  const cementInput = byId('entryType').value === 'cement-in';
  byId('cementFields').hidden = !cementInput;
  byId('concreteFields').hidden = cementInput;
  byId('entryGrade').required = !cementInput;
  byId('entryVolume').required = !cementInput;
  byId('entryCement').required = cementInput;
}

async function saveEntry(event) {
  event.preventDefault();
  const id = byId('entryId').value;
  const type = byId('entryType').value;
  const payload = {
    date: byId('entryDate').value.trim(),
    reference: byId('entryReference').value.trim()
  };
  if (!id) payload.type = type;
  if (type === 'cement-in') {
    payload.cementKg = Number(byId('entryCement').value);
  } else {
    payload.gradeId = byId('entryGrade').value;
    payload.volumeM3 = Number(byId('entryVolume').value);
  }

  try {
    await request(id ? `/api/batching/entries/${encodeURIComponent(id)}` : '/api/batching/entries', {
      method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    resetEntryForm();
    await refreshDashboard();
  } catch (error) {
    showNotice(error.message, true);
  }
}

function editEntry(id) {
  const entry = state.entries.find(item => item.id === id);
  if (!entry) return showNotice('رکورد بچینگ پیدا نشد.', true);
  byId('entryId').value = entry.id;
  byId('entryType').value = entry.type;
  byId('entryType').disabled = true;
  byId('entryDate').value = entry.date || '';
  byId('entryReference').value = entry.reference || '';
  byId('entryGrade').value = entry.gradeId || '';
  byId('entryVolume').value = entry.volumeM3 || '';
  byId('entryCement').value = entry.type === 'cement-in' ? entry.cementKg : '';
  byId('entrySubmit').textContent = 'ذخیره ویرایش';
  byId('entryCancel').hidden = false;
  updateEntryFields();
  byId('entryDate').focus();
}

function resetEntryForm() {
  byId('entryForm').reset();
  byId('entryId').value = '';
  byId('entryType').disabled = false;
  byId('entryType').value = 'concrete-out';
  byId('entryDate').value = todayJalali();
  byId('entrySubmit').textContent = 'ثبت عملیات';
  byId('entryCancel').hidden = true;
  updateEntryFields();
}

async function saveGrade(event) {
  event.preventDefault();
  const id = byId('gradeId').value;
  const payload = {
    name: byId('gradeName').value.trim(),
    cementKgPerM3: Number(byId('cementRate').value)
  };
  try {
    await request(id ? `/api/batching/grades/${encodeURIComponent(id)}` : '/api/batching/grades', {
      method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    resetGradeForm();
    await refreshDashboard();
  } catch (error) {
    showNotice(error.message, true);
  }
}

function editGrade(id) {
  const grade = state.grades.find(item => item.id === id);
  if (!grade) return showNotice('عیار پیدا نشد.', true);
  byId('gradeId').value = grade.id;
  byId('gradeName').value = grade.name;
  byId('cementRate').value = grade.cementKgPerM3;
  byId('gradeSubmit').textContent = 'ذخیره ویرایش';
  byId('gradeCancel').hidden = false;
  byId('gradeName').focus();
}

function resetGradeForm() {
  byId('gradeForm').reset();
  byId('gradeId').value = '';
  byId('gradeSubmit').textContent = 'ثبت عیار';
  byId('gradeCancel').hidden = true;
}

async function updateCapacity(event) {
  event.preventDefault();
  try {
    await request('/api/batching/capacity', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capacityCementKg: Number(byId('capacity').value) })
    });
    await refreshDashboard();
  } catch (error) {
    showNotice(error.message, true);
  }
}

async function updateOpeningStock(event) {
  event.preventDefault();
  try {
    await request('/api/batching/opening-stock', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openingCementKg: Number(byId('openingStock').value) })
    });
    await refreshDashboard();
  } catch (error) {
    showNotice(error.message, true);
  }
}

async function signOut() {
  try {
    await request('/api/logout', { method: 'POST' });
    clearInterval(refreshTimer);
    window.location.reload();
  } catch (error) {
    showNotice(error.message, true);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  byId('loginForm').addEventListener('submit', signIn);
  byId('entryForm').addEventListener('submit', saveEntry);
  byId('gradeForm').addEventListener('submit', saveGrade);
  byId('capacityForm').addEventListener('submit', updateCapacity);
  byId('openingStockForm').addEventListener('submit', updateOpeningStock);
  byId('entryType').addEventListener('change', updateEntryFields);
  byId('entryCancel').addEventListener('click', resetEntryForm);
  byId('gradeCancel').addEventListener('click', resetGradeForm);
  byId('refreshButton').addEventListener('click', refreshDashboard);
  byId('logoutButton').addEventListener('click', signOut);
  byId('gradesTable').addEventListener('click', event => {
    const button = event.target.closest('[data-edit-grade]');
    if (button) editGrade(button.dataset.editGrade);
  });
  byId('entriesTable').addEventListener('click', event => {
    const button = event.target.closest('[data-edit-entry]');
    if (button) editEntry(button.dataset.editEntry);
  });

  restoreSession();
  refreshTimer = setInterval(() => {
    if (!byId('dashboard').hidden && document.visibilityState === 'visible') refreshDashboard();
  }, 30000);
});
