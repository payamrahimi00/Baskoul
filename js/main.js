// ===== STATE MANAGEMENT =====
const APP_BASE_PATH = window.APP_BASE_PATH || '';
const apiFetch = (url, options) => fetch(`${APP_BASE_PATH}${url}`, options);
const DB_KEYS = {
    CUSTOMERS: 'weighbridge_customers',
    PRODUCTS: 'weighbridge_products',
    VEHICLES: 'weighbridge_vehicles',
    RECEIPTS: 'weighbridge_receipts',
    LOGO: 'weighbridge_logo'
};

let db = {
    customers: ['شرکت نمونه', 'فولاد مبارکه'],
    products: ['سنگ آهن', 'قراضه', 'میلگرد'],
    vehicles: [{ plate: '93ع523', tare: 14500, driver: 'سلمان ناصری' }],
    receipts: [],
    transactions: [],
    logo: ''
};

let currentPaperSize = 'a4';
let accountingEntries = [];
let systemUsers = [];
let batchingState = { grades: [], entries: [], openingCementKg: 0, capacityCementKg: 0, capacityConfigured: false, stats: {} };
let batchingConcreteReceipts = [];
let workbookData = {};
let activeWorkbookDataset = '';
let workbookDirty = false;
const CONCRETE_DENSITY_KG_PER_M3 = 2350;
const isConcreteProduct = product => /بتن/.test(String(product || ''));
const receiptDisplayAmount = receipt => isConcreteProduct(receipt.product)
    ? `${Number(receipt.net || 0).toLocaleString('fa-IR')} kg (${(Number(receipt.net || 0) / CONCRETE_DENSITY_KG_PER_M3).toLocaleString('fa-IR', { maximumFractionDigits: 3 })} m³)`
    : `${Number(receipt.net || 0).toLocaleString('fa-IR')} kg`;
let activeReceiptProductFilter = 'all';

// ===== AUTHENTICATION & INITIALIZATION =====
let currentUser = null;
document.addEventListener('DOMContentLoaded', async () => {
    document.getElementById('loginForm').addEventListener('submit', loginUser);
    document.getElementById('receiptProductFilters')?.addEventListener('click', event => {
        const button = event.target.closest('button[data-receipt-product]');
        if (!button) return;
        activeReceiptProductFilter = button.dataset.receiptProduct;
        searchReceipts();
    });
    const ticketPreviewDialog = document.getElementById('ticketPreviewDialog');
    ticketPreviewDialog.addEventListener('click', event => {
        if (event.target === ticketPreviewDialog) closeTicketPreview();
    });
    try {
        const response = await apiFetch('/api/session', { cache: 'no-store' });
        const session = await response.json();
        if (session.authenticated) { currentUser = session.user; await initializeApp(); }
    } catch (e) { console.error(e); }
});

async function loginUser(event) {
    event.preventDefault();
    const errorBox = document.getElementById('loginError');
    errorBox.textContent = '';
    try {
        const response = await apiFetch('/api/login', { method:'POST', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({username:document.getElementById('loginUsername').value.trim(),password:document.getElementById('loginPassword').value}) });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || 'ورود ناموفق بود.');
        currentUser = result.user;
        document.getElementById('loginPassword').value = '';
        await initializeApp();
    } catch (e) { errorBox.textContent = e.message; }
}

async function logoutUser() {
    await apiFetch('/api/logout', {method:'POST'});
    location.reload();
}

async function initializeApp() {
    document.getElementById('loginGate').style.display = 'none';
    document.getElementById('accountBar').hidden = false;
    const roleLabels = { admin: 'مدیر سیستم', viewer: 'کاربر مشاهده‌گر', batching: 'اپراتور بچینگ' };
    document.getElementById('accountLabel').textContent = `${currentUser.username} | ${roleLabels[currentUser.role] || 'کاربر'}`;
    document.body.classList.toggle('role-viewer', currentUser.role !== 'admin');
    document.body.classList.toggle('role-batching', currentUser.role === 'batching');
    document.body.classList.toggle('role-admin', currentUser.role === 'admin');
    if (currentUser.role === 'batching') {
        window.location.replace(`${APP_BASE_PATH}/batching`);
        return;
    }
    try {
        const response = await apiFetch('/api/get-recovery', { cache: 'no-store' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const saved = await response.json();
        db = { customers:Array.isArray(saved.customers)?saved.customers:db.customers, products:Array.isArray(saved.products)?saved.products:db.products,
            vehicles:Array.isArray(saved.vehicles)?saved.vehicles:db.vehicles, receipts:Array.isArray(saved.receipts)?saved.receipts:[], transactions:Array.isArray(saved.transactions)?saved.transactions:[], logo:typeof saved.logo==='string'?saved.logo:'' };
    } catch (error) { console.error('دریافت اطلاعات از سرور ناموفق بود:', error); showToast('دریافت اطلاعات از سرور ناموفق بود.', 'error'); }
    initDefaults(); renderDropdowns(); renderVehicleDatalists(); renderReceiptsList(db.receipts); renderLogoPreview(); setupCalculations(); generateNextTicketNumber(); updateDatabaseStats();
    document.getElementById('accountingDate').value = getTodayJalali();
    if (!await loadAccounting()) throw new Error('اطلاعات دفتر حسابداری بازیابی نشد.');
    if (currentUser.role === 'admin') {
        await loadSystemUsers();
        await loadBatching();
        await loadWorkbookDataset();
    }
}

function initDefaults() {
    const ticketDateInput = document.getElementById('ticketDate');
    if (ticketDateInput && !ticketDateInput.value) {
        ticketDateInput.value = getTodayJalali();
    }
}

// تاریخ شمسی (آفلاین)
function getTodayJalali() {
    const today = new Date();
    const formatter = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    });
    
    const parts = formatter.formatToParts(today);
    let year = '', month = '', day = '';
    
    parts.forEach(p => {
        if (p.type === 'year') year = p.value;
        if (p.type === 'month') month = p.value;
        if (p.type === 'day') day = p.value;
    });

    return `${year}/${month}/${day}`;
}

// دریافت ساعت فعلی
function getCurrentTime() {
    const now = new Date();
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
}

async function saveData(key, value) {
    updateDatabaseStats();
    const recoveryData = {
        version: '2.1',
        lastUpdated: new Date().toISOString(),
        customers: db.customers,
        products: db.products,
        vehicles: db.vehicles,
        receipts: db.receipts,
        transactions: db.transactions || [],
        logo: db.logo
    };

    try {
        const response = await apiFetch('/api/save-recovery', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(recoveryData)
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.success) throw new Error(result.message || 'خطای سرور');
        return true;
    } catch (err) {
        console.error('ذخیره‌سازی روی سرور ناموفق بود:', err);
        showToast('ذخیره روی سرور انجام نشد؛ اتصال را بررسی کنید.', 'error');
        return false;
    }
}

function escapeHtml(value) { return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

async function createCustomerShare() {
    const customer = document.getElementById('shareCustomer')?.value;
    const resultBox = document.getElementById('shareResult');
    resultBox.textContent = 'در حال ساخت لینک...';
    try {
        const response = await apiFetch('/api/share-links', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({customer}) });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || 'ساخت لینک ناموفق بود.');
        resultBox.innerHTML = `<strong>${escapeHtml(result.customer)}</strong><br><a href="${escapeHtml(result.url)}" target="_blank" rel="noopener">${escapeHtml(result.url)}</a><br><button class="btn btn-outline btn-sm" type="button" onclick="navigator.clipboard.writeText(this.previousElementSibling.href)">کپی لینک</button>`;
    } catch (e) { resultBox.textContent = e.message; }
}

function showToast(message, type = 'success') {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.className = `toast show ${type}`;
    setTimeout(() => {
        toast.className = 'toast';
    }, 3000);
}

// ===== LOGO MANAGEMENT =====
function handleLogoUpload(event) {
    const file = event.target.files[0];
    if (file) {
        const reader = new FileReader();
        reader.onload = async function(e) {
            db.logo = e.target.result;
            saveData(DB_KEYS.LOGO, db.logo);
            renderLogoPreview();
            showToast('لوگو با موفقیت آپلود شد.');
        };
        reader.readAsDataURL(file);
    }
}

function renderLogoPreview() {
    const img = document.getElementById('logoPreview');
    if (img) {
        if (db.logo) {
            img.src = db.logo;
            img.style.display = 'block';
        } else {
            img.src = '';
            img.style.display = 'none';
        }
    }
    renderTicketPreview();
}

function removeLogo() {
    db.logo = '';
    saveData(DB_KEYS.LOGO, db.logo);
    const logoInput = document.getElementById('logoUpload');
    if (logoInput) logoInput.value = '';
    renderLogoPreview();
    showToast('لوگو حذف شد.', 'error');
}

// ===== MASTER DATA MANAGEMENT =====
function getReceiptProducts() {
    const products = Array.isArray(db.products) ? db.products : [];
    const receipts = Array.isArray(db.receipts) ? db.receipts : [];
    return [...new Set([
        ...products.map(product => String(product || '').trim()).filter(Boolean),
        ...receipts.filter(receipt => receipt && typeof receipt === 'object' && !Array.isArray(receipt))
            .map(receipt => String(receipt.product || '').trim() || 'بدون کالا')
    ])];
}

function renderDropdowns() {
    const customerSelect = document.getElementById('customerSelect');
    const productSelect = document.getElementById('productSelect');

    if (customerSelect) {
        customerSelect.innerHTML = db.customers.map(c => `<option value="${c}">${c}</option>`).join('');
    }
    if (productSelect) {
        productSelect.innerHTML = db.products.map(p => `<option value="${p}">${p}</option>`).join('');
    }
    const shareSelect = document.getElementById('shareCustomer');
    if (shareSelect) shareSelect.innerHTML = db.customers.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
}

function addCustomer() {
    if (currentUser?.role !== 'admin') return;
    const input = document.getElementById('newCustomer');
    const err = document.getElementById('customerError');
    const val = input.value.trim();

    if (!val) return;
    if (db.customers.includes(val)) {
        if (err) err.classList.add('visible');
        return;
    }

    if (err) err.classList.remove('visible');
    db.customers.push(val);
    saveData(DB_KEYS.CUSTOMERS, db.customers);
    renderDropdowns();
    input.value = '';
    showToast('شرکت جدید اضافه شد.');
}

function addProduct() {
    if (currentUser?.role !== 'admin') return;
    const input = document.getElementById('newProduct');
    const err = document.getElementById('productError');
    const val = input.value.trim();

    if (!val) return;
    if (db.products.includes(val)) {
        if (err) err.classList.add('visible');
        return;
    }

    if (err) err.classList.remove('visible');
    db.products.push(val);
    saveData(DB_KEYS.PRODUCTS, db.products);
    renderDropdowns();
    renderReceiptsList(db.receipts);
    input.value = '';
    showToast('کالای جدید اضافه شد.');
}

function addVehicle() {
    if (currentUser?.role !== 'admin') return;
    const plate = document.getElementById('newPlate').value.trim();
    const tare = parseFloat(document.getElementById('newTare').value);
    const driver = document.getElementById('newDriver').value.trim();
    const err = document.getElementById('vehicleError');

    if (!plate || isNaN(tare)) return;

    if (db.vehicles.some(v => v.plate === plate)) {
        if (err) err.classList.add('visible');
        return;
    }

    if (err) err.classList.remove('visible');
    db.vehicles.push({ plate, tare, driver });
    saveData(DB_KEYS.VEHICLES, db.vehicles);

    renderVehicleDatalists();

    document.getElementById('newPlate').value = '';
    document.getElementById('newTare').value = '';
    document.getElementById('newDriver').value = '';
    showToast('اطلاعات خودرو ثبت شد.');
}

function renderVehicleDatalists() {
    const vehicleList = document.getElementById('vehiclesDatalist');
    const driverList = document.getElementById('driversDatalist');

    if (vehicleList) {
        vehicleList.innerHTML = db.vehicles
            .map(v => `<option value="${v.plate}">${v.driver ? v.driver + ' | ' : ''}وزن خالی: ${v.tare}kg</option>`)
            .join('');
    }

    if (driverList) {
        driverList.innerHTML = db.vehicles
            .filter(v => v.driver)
            .map(v => `<option value="${v.driver}">پلاک: ${v.plate} | وزن خالی: ${v.tare}kg</option>`)
            .join('');
    }
}

function fetchVehicleByPlate(plate) {
    const err = document.getElementById('vehicleNotFound');
    const found = db.vehicles.find(v => v.plate.trim() === plate.trim());

    if (found) {
        if (err) err.classList.remove('visible');
        document.getElementById('tareWeight').value = found.tare;
        if (found.driver) document.getElementById('driverName').value = found.driver;
        calculateNetWeight();
    } else {
        if (plate.trim().length > 2 && err) {
            err.classList.add('visible');
        } else if (err) {
            err.classList.remove('visible');
        }
    }
}

function fetchVehicleByDriver(driverName) {
    const found = db.vehicles.find(v => v.driver && v.driver.trim() === driverName.trim());

    if (found) {
        document.getElementById('plateInput').value = found.plate;
        document.getElementById('tareWeight').value = found.tare;
        const err = document.getElementById('vehicleNotFound');
        if (err) err.classList.remove('visible');
        calculateNetWeight();
    }
}

// ===== TICKET LOGIC & CALCULATIONS =====
function setupCalculations() {
    const grossInput = document.getElementById('grossWeight');
    const tareInput = document.getElementById('tareWeight');

    if (grossInput) grossInput.addEventListener('input', calculateNetWeight);
    if (tareInput) tareInput.addEventListener('input', calculateNetWeight);
}

function calculateNetWeight() {
    const gross = parseFloat(document.getElementById('grossWeight').value) || 0;
    const tare = parseFloat(document.getElementById('tareWeight').value) || 0;
    const netInput = document.getElementById('netWeight');

    const net = gross - tare;
    if (netInput) netInput.value = net >= 0 ? net : 0;
    renderTicketPreview();
}

function generateNextTicketNumber() {
    const maxNo = db.receipts.reduce((max, r) => r.ticketNo > max ? r.ticketNo : max, 1000);
    const ticketNoInput = document.getElementById('ticketNo');
    if (ticketNoInput) ticketNoInput.value = maxNo + 1;
}

// ===== EDIT TICKET LOGIC =====
function loadReceiptForEdit(ticketNoInput) {
    const ticketNo = parseInt(ticketNoInput);
    if (isNaN(ticketNo)) {
        showToast('لطفاً شماره قبض معتبری وارد کنید.', 'error');
        return;
    }

    const receipt = db.receipts.find(r => r.ticketNo === ticketNo);
    if (!receipt) {
        showToast(`قبض شماره #${ticketNo} یافت نشد.`, 'error');
        return;
    }

    // پر کردن فرم با اطلاعات قبض جهت ویرایش
    document.getElementById('ticketNo').value = receipt.ticketNo;
    document.getElementById('ticketDate').value = receipt.date || getTodayJalali();
    if (document.getElementById('productSelect')) document.getElementById('productSelect').value = receipt.product || '';
    if (document.getElementById('customerSelect')) document.getElementById('customerSelect').value = receipt.customer || '';
    document.getElementById('destination').value = receipt.destination || 'طول خط';
    document.getElementById('plateInput').value = receipt.plate || '';
    document.getElementById('driverName').value = receipt.driver || '';
    document.getElementById('tareWeight').value = receipt.tare || 0;
    document.getElementById('grossWeight').value = receipt.gross || 0;
    document.getElementById('netWeight').value = receipt.net || 0;

    // تغییر وضعیت فرم به ویرایش
    const editModeInput = document.getElementById('editTicketMode');
    if (editModeInput) editModeInput.value = "true";

    const saveBtn = document.getElementById('saveBtn');
    if (saveBtn) {
        saveBtn.textContent = "✏️ بروزرسانی قبض";
        saveBtn.className = "btn btn-success";
    }

    const formTitle = document.getElementById('formTitle');
    if (formTitle) formTitle.textContent = `✏️ ویرایش قبض #${receipt.ticketNo}`;

    renderTicketCard(receipt);
    showToast(`اطلاعات قبض #${receipt.ticketNo} برای ویرایش بارگذاری شد.`);
}

// ===== SAVE / UPDATE RECEIPT =====
function saveReceipt() {
    if (currentUser?.role !== 'admin') return showToast('دسترسی فقط برای مدیر مجاز است.', 'error');
    const ticketNo = parseInt(document.getElementById('ticketNo').value);
    const err = document.getElementById('ticketNoError');
    const editModeInput = document.getElementById('editTicketMode');
    const isEditMode = editModeInput ? editModeInput.value === "true" : false;

    if (isNaN(ticketNo)) {
        showToast('شماره قبض معتبر نیست.', 'error');
        return;
    }

    // کنترل تکراری نبودن (فقط موقع ایجاد قبض جدید)
    if (!isEditMode && db.receipts.some(r => r.ticketNo === ticketNo)) {
        if (err) err.classList.add('visible');
        return;
    }
    if (err) err.classList.remove('visible');

    const receiptData = {
        ticketNo,
        date: document.getElementById('ticketDate').value,
        time: getCurrentTime(),
        customer: document.getElementById('customerSelect')?.value || '',
        product: document.getElementById('productSelect')?.value || '',
        destination: document.getElementById('destination').value,
        plate: document.getElementById('plateInput').value,
        driver: document.getElementById('driverName').value,
        tare: parseFloat(document.getElementById('tareWeight').value) || 0,
        gross: parseFloat(document.getElementById('grossWeight').value) || 0,
        net: parseFloat(document.getElementById('netWeight').value) || 0
    };

    if (isEditMode) {
        const index = db.receipts.findIndex(r => r.ticketNo === ticketNo);
        if (index !== -1) {
            db.receipts[index] = receiptData;
            showToast(`قبض شماره #${ticketNo} با موفقیت بروزرسانی شد.`);
        }
    } else {
        db.receipts.unshift(receiptData);
        showToast('قبض جدید با موفقیت ذخیره شد.');
    }

    saveData(DB_KEYS.RECEIPTS, db.receipts);
    renderReceiptsList(db.receipts);
    resetForm();
}

function resetForm() {
    const form = document.getElementById('receiptForm');
    if (form) form.reset();
    
    // خروج از حالت ویرایش
    const editModeInput = document.getElementById('editTicketMode');
    if (editModeInput) editModeInput.value = "false";

    const saveBtn = document.getElementById('saveBtn');
    if (saveBtn) {
        saveBtn.textContent = "💾 ذخیره قبض";
        saveBtn.className = "btn btn-primary";
    }

    const formTitle = document.getElementById('formTitle');
    if (formTitle) formTitle.textContent = "🧾 صدور / ویرایش قبض توزین";

    const ticketErr = document.getElementById('ticketNoError');
    const vehicleErr = document.getElementById('vehicleNotFound');
    if (ticketErr) ticketErr.classList.remove('visible');
    if (vehicleErr) vehicleErr.classList.remove('visible');

    initDefaults();
    generateNextTicketNumber();
    renderTicketPreview();
}

// ===== SEARCH & LISTING =====
function searchReceipts() {
    const query = String(document.getElementById('searchInput')?.value || '').trim().toLocaleLowerCase();
    const receipts = Array.isArray(db.receipts) ? db.receipts : [];
    const filtered = receipts.filter(receipt => {
        if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return false;
        const product = String(receipt.product || '').trim() || 'بدون کالا';
        if (activeReceiptProductFilter !== 'all' && product !== activeReceiptProductFilter) return false;
        const searchable = [receipt.ticketNo, receipt.date, receipt.time, receipt.driver, receipt.plate, receipt.customer, product, receipt.destination]
            .map(value => String(value ?? '').toLocaleLowerCase())
            .join(' ');
        return !query || searchable.includes(query);
    });
    renderReceiptsList(filtered);
}

function renderReceiptsList(list) {
    const container = document.getElementById('receiptsList');
    const productFilters = document.getElementById('receiptProductFilters');
    const totalCountEl = document.getElementById('totalCount');
    const receipts = Array.isArray(list) ? list.filter(receipt => receipt && typeof receipt === 'object' && !Array.isArray(receipt)) : [];
    if (totalCountEl) totalCountEl.textContent = receipts.length.toLocaleString('fa-IR');

    if (!container) return;

    const allReceipts = Array.isArray(db.receipts) ? db.receipts.filter(receipt => receipt && typeof receipt === 'object' && !Array.isArray(receipt)) : [];
    const productCounts = new Map();
    allReceipts.forEach(receipt => {
        const product = String(receipt.product || '').trim() || 'بدون کالا';
        productCounts.set(product, (productCounts.get(product) || 0) + 1);
    });
    const products = getReceiptProducts();
    if (productCounts.has('بدون کالا') && !products.includes('بدون کالا')) products.push('بدون کالا');
    if (activeReceiptProductFilter !== 'all' && !products.includes(activeReceiptProductFilter)) activeReceiptProductFilter = 'all';
    if (productFilters) {
        const buttons = [
            `<button class="receipt-product-chip${activeReceiptProductFilter === 'all' ? ' is-active' : ''}" type="button" data-receipt-product="all" aria-pressed="${activeReceiptProductFilter === 'all'}">همه قبض‌ها <small>${allReceipts.length.toLocaleString('fa-IR')}</small></button>`,
            ...products.map(product => `<button class="receipt-product-chip${activeReceiptProductFilter === product ? ' is-active' : ''}" type="button" data-receipt-product="${escapeHtml(product)}" aria-pressed="${activeReceiptProductFilter === product}">${escapeHtml(product)} <small>${(productCounts.get(product) || 0).toLocaleString('fa-IR')}</small></button>`)
        ];
        productFilters.innerHTML = buttons.join('');
    }

    const grouped = new Map();
    receipts.forEach(receipt => {
        const product = String(receipt.product || '').trim() || 'بدون کالا';
        if (!grouped.has(product)) grouped.set(product, []);
        grouped.get(product).push(receipt);
    });

    if (receipts.length === 0) {
        container.innerHTML = '<div class="empty-state">هیچ قبضی یافت نشد.</div>';
        return;
    }

    const productOrder = getReceiptProducts();
    container.innerHTML = [...grouped.entries()]
        .sort(([first], [second]) => productOrder.indexOf(first) - productOrder.indexOf(second))
        .map(([product, productReceipts]) => `
        <details class="receipt-product-group"${activeReceiptProductFilter === product ? ' open' : ''}>
            <summary>${escapeHtml(product)} <small>${productReceipts.length.toLocaleString('fa-IR')} قبض</small></summary>
            <div class="receipt-product-items">
            ${productReceipts.map(r => {
                return `<div class="db-item" onclick="loadReceiptToPreview(${Number(r.ticketNo)})">
                    <div><strong>قبض #${escapeHtml(r.ticketNo)}</strong> - ${escapeHtml(r.driver || 'بدون نام')} (${escapeHtml(r.plate || '---')})<br>
                    <small style="color:#64748b;">خالص: ${receiptDisplayAmount(r)}</small></div>
                    <div class="item-actions">
                        ${currentUser?.role === 'admin' ? `<button class="btn btn-outline btn-sm" title="ویرایش" onclick="event.stopPropagation(); loadReceiptForEdit(${Number(r.ticketNo)})">✏️</button>` : ''}
                        <button class="btn btn-print btn-sm" title="چاپ 3 نسخه‌ای" onclick="event.stopPropagation(); reprintByTicketNo(${Number(r.ticketNo)})">🖨️</button>
                        ${currentUser?.role === 'admin' ? `<button class="btn btn-danger btn-sm" title="حذف" onclick="event.stopPropagation(); deleteReceipt(${Number(r.ticketNo)})">🗑️</button>` : ''}
                    </div>
                </div>`;
            }).join('')}
            </div>
        </details>
    `).join('');
}

function deleteReceipt(ticketNo) {
    if (currentUser?.role !== 'admin') return showToast('دسترسی فقط برای مدیر مجاز است.', 'error');
    if (confirm(`آیا از حذف قبض شماره ${ticketNo} اطمینان دارید؟`)) {
        db.receipts = db.receipts.filter(r => r.ticketNo !== ticketNo);
        saveData(DB_KEYS.RECEIPTS, db.receipts);
        renderReceiptsList(db.receipts);
        showToast('قبض حذف شد.', 'error');
    }
}

function loadReceiptToPreview(ticketNo) {
    const receipt = db.receipts.find(r => r.ticketNo === ticketNo);
    if (receipt) {
        renderTicketCard(receipt);
    }
}

// ===== TICKET RENDERING & PRINTING =====
function changePaperSize(size) {
    currentPaperSize = size;
    if (window.lastReceiptData) {
        renderTicketCard(window.lastReceiptData);
    }
}

function applyPrintStyle() {
    let styleEl = document.getElementById('dynamicPrintStyle');
    if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'dynamicPrintStyle';
        document.head.appendChild(styleEl);
    }

    if (currentPaperSize === 'a5') {
        document.body.classList.add('paper-a5');
        document.body.classList.remove('paper-a4');
        styleEl.innerHTML = `@page { size: A5 portrait; margin: 0; }`;
    } else {
        document.body.classList.add('paper-a4');
        document.body.classList.remove('paper-a5');
        styleEl.innerHTML = `@page { size: A4 portrait; margin: 0; }`;
    }
}

function getCurrentFormData() {
    return {
        ticketNo: document.getElementById('ticketNo')?.value || '---',
        date: document.getElementById('ticketDate')?.value || '---',
        time: getCurrentTime(),
        customer: document.getElementById('customerSelect')?.value || '---',
        product: document.getElementById('productSelect')?.value || '---',
        destination: document.getElementById('destination')?.value || '---',
        plate: document.getElementById('plateInput')?.value || '---',
        driver: document.getElementById('driverName')?.value || '---',
        tare: parseFloat(document.getElementById('tareWeight')?.value) || 0,
        gross: parseFloat(document.getElementById('grossWeight')?.value) || 0,
        net: parseFloat(document.getElementById('netWeight')?.value) || 0
    };
}

function renderTicketPreview() {
    const data = getCurrentFormData();
    renderTicketCard(data);
}

function renderTicketCard(data) {
    window.lastReceiptData = data;
    const output = document.getElementById('ticketsOutput');
    if (!output) return;

    applyPrintStyle();

    const receiptTime = data.time || getCurrentTime();
    const copyTitles = [
        'نسخه راننده / حمل‌کننده',
        'نسخه خریدار / حسابداری',
        'نسخه بایگانی / نگهبانی'
    ];

    output.innerHTML = copyTitles.map(title => `
        <div class="ticket">
            <div class="ticket-head">
                <span>⚖️ قبض توزین باسکول (${title})</span>
                <span>شماره: ${data.ticketNo}</span>
                <span>تاریخ: ${data.date} | ساعت: ${receiptTime}</span>
            </div>
            
            <div class="ticket-grid">
                <div><strong>صاحب کالا:</strong> ${data.customer}</div>
                <div><strong>نوع کالا:</strong> ${data.product}</div>
                <div><strong>راننده:</strong> ${data.driver}</div>
                <div><strong>پلاک:</strong> ${data.plate}</div>
                <div><strong>مقصد:</strong> ${data.destination}</div>
            </div>

            <table class="weight-table">
                <thead>
                    <tr>
                        <th>وزن پر (Gross)</th>
                        <th>وزن خالی (Tare)</th>
                        <th>وزن خالص (Net)</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td>${Number(data.gross).toLocaleString()} kg</td>
                        <td>${Number(data.tare).toLocaleString()} kg</td>
                        <td><strong>${receiptDisplayAmount(data)}</strong></td>
                    </tr>
                </tbody>
            </table>

            <div class="signatures">
                <span>امضاء راننده</span>
                <span>امضاء تحویل‌گیرنده</span>
                <span>امضاء متصدی باسکول</span>
            </div>

            ${db.logo ? `
                <div class="ticket-footer">
                    <div>سامانه مدیریت توزین</div>
                    <img src="${db.logo}" alt="Logo">
                </div>
            ` : ''}
        </div>
    `).join('');
}

function openTicketPreview() {
    const dialog = document.getElementById('ticketPreviewDialog');
    renderTicketPreview();
    if (!dialog.open) dialog.showModal();
}

function closeTicketPreview() {
    const dialog = document.getElementById('ticketPreviewDialog');
    if (dialog.open) dialog.close();
}

function printTickets() {
    renderTicketPreview();
    window.print();
}

function reprintByTicketNo(ticketNoInput = null) {
    const targetNo = ticketNoInput || parseInt(document.getElementById('reprintTicketNo').value);

    if (isNaN(targetNo)) {
        showToast('لطفاً شماره قبض معتبر وارد کنید.', 'error');
        return;
    }

    const receipt = db.receipts.find(r => r.ticketNo === targetNo);

    if (!receipt) {
        showToast(`قبض شماره #${targetNo} در سیستم پیدا نشد.`, 'error');
        return;
    }

    renderTicketCard(receipt);
    showToast(`در حال آماده‌سازی نسخه چاپ برای قبض #${targetNo}...`);
    
    setTimeout(() => {
        window.print();
    }, 300);
}

// ===== DATABASE STATS & BACKUP =====
function updateDatabaseStats() {
    const countEl = document.getElementById('statReceiptsCount');
    const sizeEl = document.getElementById('statStorageSize');

    if (countEl) countEl.textContent = db.receipts.length;

    const totalBytes = new Blob([JSON.stringify(db)]).size;
    const totalKB = (totalBytes / 1024).toFixed(2);
    if (sizeEl) sizeEl.textContent = `${totalKB} KB`;
}

async function exportBackupJSON() {
    try {
        const backupData = {
            version: "4.0",
            exportDate: new Date().toISOString(),
            customers: db.customers,
            products: db.products,
            vehicles: db.vehicles,
            receipts: db.receipts,
            transactions: db.transactions || [],
            logo: db.logo
        };
        const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(backupData, null, 2));
        const downloadAnchor = document.createElement('a');
        downloadAnchor.setAttribute("href", dataStr);
        downloadAnchor.setAttribute("download", `Weighbridge_Backup_${new Date().toISOString().split('T')[0]}.json`);
        document.body.appendChild(downloadAnchor);
        downloadAnchor.click();
        downloadAnchor.remove();
        showToast('پشتیبان باسکول و حسابداری دانلود شد؛ جزئیات خصوصی بچینگ در فایل نیست.');
    } catch (error) {
        showToast(error.message, 'error');
    }
}

function importBackupJSON(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async function(e) {
        try {
            const importedData = JSON.parse(e.target.result);

            if (!importedData.receipts || !importedData.customers) {
                throw new Error('فایل پشتیبان معتبر نیست.');
            }

            if (confirm('آیا مطمئن هستید؟ اطلاعات فعلی با اطلاعات فایل پشتیبان جایگزین خواهند شد.')) {
                db.customers = importedData.customers || [];
                db.products = importedData.products || [];
                db.vehicles = importedData.vehicles || [];
                db.receipts = importedData.receipts || [];
                db.transactions = importedData.transactions || [];
                db.logo = importedData.logo || '';

                if (!await saveData('all', null)) throw new Error('ذخیره اطلاعات بازیابی‌شده ناموفق بود.');
                if (importedData.batching) {
                    const response = await apiFetch('/api/batching/restore', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({batching:importedData.batching}) });
                    const result = await response.json();
                    if (!response.ok || !result.success) throw new Error(result.message || 'بازیابی اطلاعات بچینگ ناموفق بود.');
                }

                renderDropdowns();
                renderVehicleDatalists();
                renderReceiptsList(db.receipts);
                await loadAccounting();
                if (!await loadBatching()) throw new Error('اطلاعات باسکول بازیابی شد، اما دریافت اطلاعات بچینگ ناموفق بود.');
                renderLogoPreview();
                updateDatabaseStats();

                showToast('اطلاعات با موفقیت بازگردانی شدند.');
            }
        } catch (err) {
            showToast(err.message || 'خطا در خواندن فایل بکاپ! فرمت نامعتبر است.', 'error');
        }
    };
    reader.readAsText(file);
    event.target.value = '';
}

function exportReceiptsExcel() { return downloadExcel('receipts'); }

async function resetDatabase() {
    const confirmMessage = '⚠️ هشدار: با این کار تمامی اطلاعات پاک خواهند شد!\n\nآیا از بازنشانی کامل اطمینان دارید؟';
    if (confirm(confirmMessage)) {
        db = { customers: [], products: [], vehicles: [], receipts: [], transactions: [], logo: '' };
        try {
            const recoverySaved = await saveData('all', null);
            if (!recoverySaved) throw new Error('بازنشانی اطلاعات باسکول ناموفق بود؛ موجودی بچینگ تغییری نکرد.');
            const response = await apiFetch('/api/batching', { method:'DELETE' });
            const result = await response.json();
            if (!response.ok || !result.success) throw new Error(result.message || 'بازنشانی کامل انجام نشد.');
            location.reload();
        } catch (error) {
            showToast(error.message, 'error');
        }
    }
}

// ===== MULTI-USER ADMINISTRATION =====
async function loadSystemUsers(){
    try{const r=await apiFetch('/api/users',{cache:'no-store'});const d=await r.json();if(!r.ok)throw new Error(d.message||'خطا در دریافت کاربران');systemUsers=d.users||[];renderSystemUsers();}catch(e){showToast(e.message,'error');}
}
function renderSystemUsers(){
    const el=document.getElementById('usersList');if(!el)return;
    const roleLabels={admin:'مدیر',viewer:'مشاهده‌گر',batching:'بچینگ'};
    el.innerHTML=systemUsers.map(u=>`<div class="accounting-row"><span><b>${escapeHtml(u.username)}</b><small>${roleLabels[u.role]||'کاربر'} · ${u.active?'فعال':'غیرفعال'}</small></span><button class="btn btn-outline btn-sm" onclick="toggleSystemUser('${u.id}',${!u.active})">${u.active?'غیرفعال‌سازی':'فعال‌سازی'}</button></div>`).join('')||'<small>کاربر ساخته‌شده‌ای وجود ندارد.</small>';
}
async function createSystemUser(){
    const username=document.getElementById('newUsername').value.trim(),password=document.getElementById('newUserPassword').value,role=document.getElementById('newUserRole').value;
    try{const r=await apiFetch('/api/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password,role})});const d=await r.json();if(!r.ok)throw new Error(d.message||'ایجاد کاربر ناموفق بود');document.getElementById('newUsername').value='';document.getElementById('newUserPassword').value='';await loadSystemUsers();showToast('حساب کاربری ایجاد شد.');}catch(e){showToast(e.message,'error');}
}
async function toggleSystemUser(id,active){
    try{const r=await apiFetch('/api/users/'+encodeURIComponent(id),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({active})});const d=await r.json();if(!r.ok)throw new Error(d.message||'عملیات ناموفق بود');await loadSystemUsers();}catch(e){showToast(e.message,'error');}
}

// ===== INTERNAL WORKBOOK =====
const workbookSchemas={
    customers:{label:'مشتری‌ها',columns:[['نام مشتری','value','text']]},
    products:{label:'کالاها',columns:[['نام کالا','value','text']]},
    vehicles:{label:'خودروها',columns:[['پلاک','plate','text'],['وزن خالی (kg)','tare','number'],['راننده','driver','text']]},
    receipts:{label:'قبض‌ها',columns:[['شماره قبض','ticketNo','number'],['تاریخ','date','text'],['ساعت','time','text'],['صاحب کالا','customer','text'],['کالا','product','text'],['پلاک','plate','text'],['راننده','driver','text'],['مقصد','destination','text'],['وزن خالی (kg)','tare','number'],['وزن پر (kg)','gross','number'],['وزن خالص (kg)','net','number']]},
    transactions:{label:'اسناد حسابداری',columns:[['تاریخ','date','text'],['نوع سند','type','transactionType'],['شرح','title','text'],['طرف حساب','counterparty','text'],['مبلغ (ریال)','amount','number'],['توضیحات','description','text']]}
};
async function loadWorkbookDataset(){
    const selector=document.getElementById('workbookDataset'),dataset=selector.value;
    const status=document.getElementById('workbookStatus');
    if(workbookDirty&&!confirm('تغییرات ذخیره‌نشده کنار گذاشته شوند؟')){
        selector.value=activeWorkbookDataset;
        return;
    }
    status.textContent='در حال بارگذاری جدول...';
    try{
        const response=await apiFetch('/api/workbook',{cache:'no-store'}),data=await response.json();
        if(!response.ok)throw new Error(data.message||'دریافت جدول ناموفق بود.');
        workbookData=data;
        activeWorkbookDataset=dataset;
        workbookDirty=false;
        renderWorkbook(dataset);
        status.textContent=`${workbookSchemas[dataset].label} · ${(dataset==='transactions'?data.transactions:data[dataset]||[]).length} ردیف`;
    }catch(error){status.textContent=error.message;showToast(error.message,'error');}
}
function renderWorkbook(dataset){
    const schema=workbookSchemas[dataset],source=dataset==='transactions'?workbookData.transactions||[]:workbookData[dataset]||[];
    const body=document.getElementById('workbookBody');
    document.getElementById('workbookHead').innerHTML=`<tr><th></th>${schema.columns.map(([label])=>`<th>${escapeHtml(label)}</th>`).join('')}</tr>`;
    body.innerHTML=source.map((row,index)=>{
        const values=dataset==='customers'||dataset==='products'?{value:row}:row;
        const cells=schema.columns.map(([,key,type])=>{
            const value=values[key]??'';
            if(type==='transactionType'){
                const options=[['inbound','ورودی'],['outbound','خروجی']];
                return `<td><select data-field="${key}">${options.map(([v,label])=>`<option value="${v}" ${v===value?'selected':''}>${label}</option>`).join('')}</select></td>`;
            }
            return `<td><input data-field="${key}" type="${type==='number'?'number':'text'}" ${type==='number'?'step="any"':''} value="${escapeHtml(value)}"></td>`;
        }).join('');
        return `<tr data-index="${index}" onclick="selectWorkbookRow(this)"><td><input type="radio" name="workbookRow" aria-label="انتخاب ردیف ${index+1}"></td>${cells}</tr>`;
    }).join('')||`<tr><td class="table-empty" colspan="${schema.columns.length+1}">جدولی برای نمایش وجود ندارد.</td></tr>`;
    const markDirty=()=>{workbookDirty=true;document.getElementById('workbookStatus').textContent='تغییرات ذخیره‌نشده';};
    body.oninput=markDirty;
    body.onchange=markDirty;
}
function selectWorkbookRow(row){
    document.querySelectorAll('#workbookBody tr').forEach(item=>item.classList.toggle('workbook-selected',item===row));
    const radio=row.querySelector('input[type="radio"]');if(radio)radio.checked=true;
}
function addWorkbookRow(){
    const dataset=document.getElementById('workbookDataset').value;
    const rows=dataset==='transactions'?workbookData.transactions:workbookData[dataset];
    if(dataset==='customers'||dataset==='products')rows.push('');
    else if(dataset==='vehicles')rows.push({plate:'',tare:0,driver:''});
    else if(dataset==='receipts'){
        const next=Math.max(1000,...rows.map(row=>Number(row.ticketNo)||0))+1;
        rows.unshift({ticketNo:next,date:getTodayJalali(),time:getCurrentTime(),customer:'',product:'',plate:'',driver:'',destination:'',tare:0,gross:0,net:0});
    }else rows.unshift({id:`workbook-${Date.now()}`,date:getTodayJalali(),type:'inbound',title:'',counterparty:'',amount:0,description:''});
    renderWorkbook(dataset);
    const last=dataset==='customers'||dataset==='products'?document.querySelector('#workbookBody tr:last-child'):document.querySelector('#workbookBody tr:first-child');
    if(last)selectWorkbookRow(last);
    workbookDirty=true;
    document.getElementById('workbookStatus').textContent='تغییرات ذخیره‌نشده';
}
function removeWorkbookRow(){
    const selected=document.querySelector('#workbookBody tr.workbook-selected');
    if(!selected)return showToast('ابتدا یک ردیف را انتخاب کنید.','error');
    const dataset=document.getElementById('workbookDataset').value,rows=dataset==='transactions'?workbookData.transactions:workbookData[dataset];
    rows.splice(Number(selected.dataset.index),1);
    renderWorkbook(dataset);
    workbookDirty=true;
    document.getElementById('workbookStatus').textContent='تغییرات ذخیره‌نشده';
}
async function saveWorkbookDataset(){
    const dataset=document.getElementById('workbookDataset').value,body=document.getElementById('workbookBody');
    const oldRows=dataset==='transactions'?workbookData.transactions:workbookData[dataset];
    const rows=Array.from(body.querySelectorAll('tr[data-index]')).map(row=>{
        const original=oldRows[Number(row.dataset.index)];
        if(dataset==='customers'||dataset==='products')return row.querySelector('[data-field="value"]').value.trim();
        const item={...original};
        row.querySelectorAll('[data-field]').forEach(input=>{item[input.dataset.field]=input.type==='number'?Number(input.value):input.value.trim();});
        return item;
    });
    try{
        const response=await apiFetch('/api/workbook/'+encodeURIComponent(dataset),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({rows})});
        const result=await response.json();
        if(!response.ok)throw new Error(result.message||'ذخیره جدول ناموفق بود.');
        if(dataset==='transactions'){workbookData.transactions=rows;db.transactions=rows;await loadAccounting();}
        else {workbookData[dataset]=rows;db[dataset]=rows;if(dataset==='customers'||dataset==='products')renderDropdowns();if(dataset==='products'||dataset==='receipts')renderReceiptsList(db.receipts);if(dataset==='vehicles')renderVehicleDatalists();if(dataset==='receipts')updateDatabaseStats();}
        workbookDirty=false;
        renderWorkbook(dataset);
        document.getElementById('workbookStatus').textContent=`جدول ${workbookSchemas[dataset].label} ذخیره شد. (${rows.length} ردیف)`;
        showToast('تغییرات جدول ذخیره شد.');
    }catch(error){showToast(error.message,'error');}
}

// ===== ACCOUNTING LEDGER =====
async function loadAccounting(){
    try{const r=await apiFetch('/api/accounting',{cache:'no-store'});const d=await r.json();if(!r.ok)throw new Error(d.message||'خطا در دریافت دفتر حسابداری');accountingEntries=d.transactions||[];renderAccounting();return true;}catch(e){showToast(e.message,'error');return false;}
}
function formatMoney(value){return new Intl.NumberFormat('fa-IR').format(Number(value)||0)+' ریال';}
function renderAccounting(){
    const filtered=getFilteredAccountingEntries();
    const inbound=filtered.filter(x=>x.type==='inbound').reduce((a,x)=>a+Number(x.amount||0),0),outbound=filtered.filter(x=>x.type==='outbound').reduce((a,x)=>a+Number(x.amount||0),0);
    document.getElementById('accountingInTotal').textContent=formatMoney(inbound);document.getElementById('accountingOutTotal').textContent=formatMoney(outbound);document.getElementById('accountingBalance').textContent=formatMoney(inbound-outbound);
    const el=document.getElementById('accountingEntries');if(!el)return;
    el.innerHTML=filtered.map((entry,index)=>`<tr><td>${new Intl.NumberFormat('fa-IR').format(index+1)}</td><td>${escapeHtml(entry.date)}</td><td><span class="ledger-type ${entry.type==='inbound'?'ledger-in':'ledger-out'}">${entry.type==='inbound'?'ورودی':'خروجی'}</span></td><td>${escapeHtml(entry.title)}</td><td>${escapeHtml(entry.counterparty||'—')}</td><td class="ledger-amount">${formatMoney(entry.amount)}</td><td>${escapeHtml(entry.description||'—')}</td><td>${currentUser?.role==='admin'?`<button class="btn btn-danger btn-sm" onclick="deleteAccountingEntry('${escapeHtml(entry.id)}')">حذف</button>`:'—'}</td></tr>`).join('')||'<tr><td class="table-empty" colspan="8">سندی با این فیلترها پیدا نشد.</td></tr>';
    const count=document.getElementById('accountingResultCount');if(count)count.textContent=`نمایش ${new Intl.NumberFormat('fa-IR').format(filtered.length)} از ${new Intl.NumberFormat('fa-IR').format(accountingEntries.length)} سند`;
}
function normalizeAccountingDate(value){return String(value||'').replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/\D/g,'');}
function getFilteredAccountingEntries(){const typeFilter=document.getElementById('accountingFilterType')?.value||'all';const query=(document.getElementById('accountingSearch')?.value||'').trim().toLocaleLowerCase();const fromDate=normalizeAccountingDate(document.getElementById('accountingFromDate')?.value);const toDate=normalizeAccountingDate(document.getElementById('accountingToDate')?.value);return accountingEntries.filter(entry=>{if(typeFilter!=='all'&&entry.type!==typeFilter)return false;const date=normalizeAccountingDate(entry.date);if((fromDate||toDate)&&!date)return false;if(fromDate&&date<fromDate)return false;if(toDate&&date>toDate)return false;if(query){const searchable=[entry.date,entry.type==='inbound'?'ورودی':'خروجی',entry.title,entry.counterparty,entry.description,entry.amount].join(' ').toLocaleLowerCase();if(!searchable.includes(query))return false;}return true;});}
function exportAccountingExcel(){
    return downloadExcel('accounting',{
        type:document.getElementById('accountingFilterType').value,
        search:document.getElementById('accountingSearch').value.trim(),
        from:document.getElementById('accountingFromDate').value.trim(),
        to:document.getElementById('accountingToDate').value.trim()
    });
}
async function downloadSectionBackup(dataset){
    try{
        const response=await apiFetch('/api/backups/'+encodeURIComponent(dataset),{cache:'no-store'});
        if(!response.ok){
            const error=await response.json().catch(()=>({}));
            throw new Error(error.message||'تهیهٔ بکاپ ناموفق بود.');
        }
        const blob=await response.blob(),url=URL.createObjectURL(blob),link=document.createElement('a');
        link.href=url;link.download=`baskoul_${dataset}_${new Date().toISOString().slice(0,10)}.json`;
        document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
        showToast('بکاپ JSON دانلود شد.');
    }catch(error){showToast(error.message,'error');}
}
async function downloadExcel(dataset,filters={}){
    try{
        const query=new URLSearchParams(Object.entries(filters).filter(([,value])=>value));
        const queryString=query.toString(),suffix=queryString?`?${queryString}`:'';
        const response=await apiFetch('/api/exports/'+encodeURIComponent(dataset)+suffix,{cache:'no-store'});
        if(!response.ok){
            const error=await response.json().catch(()=>({}));
            throw new Error(error.message||'ساخت فایل اکسل ناموفق بود.');
        }
        const blob=await response.blob(),url=URL.createObjectURL(blob),link=document.createElement('a');
        link.href=url;link.download=`${dataset}_${new Date().toISOString().slice(0,10)}.xlsx`;
        document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
        showToast('فایل اکسل با موفقیت دانلود شد.');
    }catch(error){showToast(error.message,'error');}
}
async function addAccountingEntry(){
    const payload={type:document.getElementById('accountingType').value,date:document.getElementById('accountingDate').value.trim(),title:document.getElementById('accountingTitle').value.trim(),amount:Number(document.getElementById('accountingAmount').value),counterparty:document.getElementById('accountingCounterparty').value.trim(),description:document.getElementById('accountingDescription').value.trim()};
    try{const r=await apiFetch('/api/accounting',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const d=await r.json();if(!r.ok)throw new Error(d.message||'ثبت سند ناموفق بود');document.getElementById('accountingTitle').value='';document.getElementById('accountingAmount').value='';document.getElementById('accountingCounterparty').value='';document.getElementById('accountingDescription').value='';if(!await loadAccounting())return;showToast('سند حسابداری ثبت شد.');}catch(e){showToast(e.message,'error');}
}
async function deleteAccountingEntry(id){if(!confirm('سند حسابداری حذف شود؟'))return;try{const r=await apiFetch('/api/accounting/'+encodeURIComponent(id),{method:'DELETE'});const d=await r.json();if(!r.ok)throw new Error(d.message||'حذف ناموفق بود');await loadAccounting();}catch(e){showToast(e.message,'error');}}

// ===== BATCHING OPERATIONS =====
function formatBatchNumber(value){return new Intl.NumberFormat('fa-IR',{maximumFractionDigits:2}).format(Number(value)||0);}
async function loadBatching(){
    try{
        const response=await apiFetch('/api/batching',{cache:'no-store'});
        const data=await response.json();
        if(!response.ok)throw new Error(data.message||'دریافت اطلاعات بچینگ ناموفق بود.');
        batchingState={grades:data.grades||[],entries:data.entries||[],openingCementKg:data.openingCementKg||0,capacityCementKg:data.capacityCementKg||0,capacityConfigured:data.capacityConfigured||false,stats:data.stats||{}};
        const dateInput=document.getElementById('batchDate');
        if(dateInput&&!dateInput.value)dateInput.value=getTodayJalali();
        renderBatching();
        updateBatchingEntryFields();
        if(currentUser?.role==='batching')await loadBatchingConcreteReceipts();
        return true;
    }catch(error){showToast(error.message,'error');return false;}
}
async function loadBatchingConcreteReceipts(){
    const status=document.getElementById('batchConcreteReceiptsStatus');
    try{
        const response=await apiFetch('/api/batching/concrete-receipts',{cache:'no-store'});
        const data=await response.json();
        if(!response.ok||!data.success)throw new Error(data.message||'دریافت قبض‌های بتن ناموفق بود.');
        if(!Array.isArray(data.receipts))throw new Error('ساختار قبض‌های بتن دریافتی معتبر نیست.');
        batchingConcreteReceipts=data.receipts;
        if(status){
            status.textContent=`${formatBatchNumber(data.total ?? data.receipts.length)} قبض بتن از اطلاعات سرور دریافت شد.`;
            status.hidden=false;
        }
        renderBatchingConcreteReceipts();
        return true;
    }catch(error){
        if(status){status.textContent=error.message;status.hidden=false;}
        showToast(error.message,'error');
        return false;
    }
}
function renderBatchingConcreteReceipts(){
    const body=document.getElementById('batchConcreteReceipts');
    if(!body)return;
    body.innerHTML=batchingConcreteReceipts.map(receipt=>`<tr><td>${escapeHtml(receipt.ticketNo)}</td><td>${escapeHtml(receipt.date||'—')}</td><td>${escapeHtml(receipt.time||'—')}</td><td>${escapeHtml(receipt.customer||'—')}</td><td>${escapeHtml(receipt.product||'—')}</td><td>${formatBatchNumber(receipt.net)} kg</td><td>${formatBatchNumber(receipt.volumeM3)} m³</td></tr>`).join('')||'<tr><td class="table-empty" colspan="7">قبض بتن خروجی ثبت نشده است.</td></tr>';
}
function renderBatching(){
    const stats=batchingState.stats||{};
    const isAdmin=currentUser?.role==='admin';
    const isBatching=currentUser?.role==='batching';
    const fillPercent=isAdmin?stats.cementFillPercent:(batchingState.capacityCementKg>0?Math.min(100,Math.max(0,Number(stats.cementStockKg||0)/batchingState.capacityCementKg*100)):null);
    const values={
        batchCementReceived:`${formatBatchNumber(stats.cementReceivedKg)} kg`,
        batchCementConsumed:`${formatBatchNumber(stats.cementConsumedKg)} kg`,
        batchCementFill:fillPercent===null?'ظرفیت ثبت نشده':`${formatBatchNumber(fillPercent)}٪`,
        batchConcreteIn:`${formatBatchNumber(stats.concreteInM3)} m³`,
        batchConcreteOut:`${formatBatchNumber(stats.concreteOutM3)} m³`
    };
    for(const [id,value] of Object.entries(values)){const element=document.getElementById(id);if(element)element.textContent=value;}
    const percentage=fillPercent===null?0:Math.min(100,Math.max(0,Number(fillPercent)||0));
    const fillHeight=159*percentage/100;
    const fillY=203-fillHeight;
    const siloFill=document.getElementById('batchSiloFill');
    const siloSurface=document.getElementById('batchSiloSurface');
    const siloGraphic=document.querySelector('.batch-silo-illustration svg');
    if(siloFill){siloFill.setAttribute('y',String(fillY));siloFill.setAttribute('height',String(fillHeight));}
    if(siloSurface)siloSurface.setAttribute('transform',`translate(0 ${fillY})`);
    if(siloGraphic){
        siloGraphic.setAttribute('aria-valuenow',String(percentage));
        siloGraphic.setAttribute('aria-valuetext',fillPercent===null?'ظرفیت ثبت نشده':`${formatBatchNumber(percentage)} درصد`);
    }
    const siloStatus=document.getElementById('batchSiloStatus');
    if(siloStatus)siloStatus.textContent=fillPercent===null?'برای نمایش سطح، ظرفیت مخزن را تنظیم کنید.':percentage===0?'مخزن خالی است.':percentage>=95?'مخزن نزدیک ظرفیت است.':'سطح سیمان بر اساس موجودی محاسبه شده است.';
    const siloStock=document.getElementById('batchSiloStock');
    if(siloStock)siloStock.textContent=`${formatBatchNumber(stats.cementStockKg)} kg`;
    document.querySelectorAll('.batch-private-metric').forEach(element=>element.hidden=isAdmin);
    document.getElementById('batchConcreteIn').parentElement.hidden=isAdmin;
    document.querySelectorAll('.batch-operator-config').forEach(element=>element.hidden=isAdmin);
    document.querySelectorAll('.batch-admin-config').forEach(element=>element.hidden=!isAdmin);
    document.querySelectorAll('.batch-operator-only').forEach(element=>element.hidden=isAdmin);
    const concreteReceiptsPanel=document.getElementById('batchConcreteReceiptsPanel');
    if(concreteReceiptsPanel)concreteReceiptsPanel.hidden=!isBatching;
    const batchType=document.getElementById('batchType');
    if(isAdmin)batchType.innerHTML='<option value="concrete-out">تولید بتن / خروجی</option><option value="cement-in">ورودی سیمان به بونکر</option>';

    const gradeSelect=document.getElementById('batchGrade');
    const selectedGrade=gradeSelect.value;
    gradeSelect.innerHTML=batchingState.grades.filter(grade=>grade.active!==false).map(grade=>`<option value="${escapeHtml(grade.id)}">${escapeHtml(grade.name)}${isAdmin?'':` · ${formatBatchNumber(grade.cementKgPerM3)} kg/m³`}</option>`).join('')||'<option value="">ابتدا اپراتور بچینگ عیار بتن را تعریف کند</option>';
    if(batchingState.grades.some(grade=>grade.id===selectedGrade&&grade.active!==false))gradeSelect.value=selectedGrade;

    const totals=document.getElementById('batchGradeTotals');
    const gradeTotals=(stats.byGrade||[]).map(item=>`<tr><td>${escapeHtml(item.name)}</td><td>${formatBatchNumber(item.inM3)}</td><td>${formatBatchNumber(item.outM3)}</td><td>${formatBatchNumber(Number(item.inM3)-Number(item.outM3))}</td></tr>`).join('');
    totals.innerHTML=gradeTotals||'<tr><td class="table-empty" colspan="4">هنوز گردش متراژی ثبت نشده است.</td></tr>';

    const grades=document.getElementById('batchGrades');
    if(grades)grades.innerHTML=batchingState.grades.map(grade=>`<tr><td>${escapeHtml(grade.name)}</td><td>${formatBatchNumber(grade.cementKgPerM3)}</td><td><button class="btn btn-outline btn-sm" type="button" onclick="editBatchingGrade('${escapeHtml(grade.id)}')">ویرایش</button></td></tr>`).join('')||'<tr><td class="table-empty" colspan="3">هنوز عیاری ثبت نشده است.</td></tr>';

    const entries=document.getElementById('batchEntries');
    const labels={'concrete-in':'ورود بتن','concrete-out':'تولید بتن','cement-in':'ورودی سیمان'};
    const head=document.getElementById('batchEntriesHead');
    if(head)head.innerHTML=isAdmin?'<tr><th>تاریخ</th><th>خروجی (m³)</th><th>عملیات</th></tr>':'<tr><th>تاریخ</th><th>عملیات</th><th>عیار</th><th>متراژ</th><th>سیمان</th><th>حواله / توضیح</th><th>کاربر</th><th>عملیات</th></tr>';
    entries.innerHTML=batchingState.entries.map(entry=>isAdmin?`<tr><td>${escapeHtml(entry.date)}</td><td>${formatBatchNumber(entry.volumeM3)} m³</td><td><button class="btn btn-danger btn-sm" type="button" onclick="deleteBatchingEntry('${escapeHtml(entry.id)}')">حذف</button></td></tr>`:`<tr><td>${escapeHtml(entry.date)}</td><td>${labels[entry.type]||'—'}</td><td>${escapeHtml(entry.gradeName||'—')}</td><td>${entry.volumeM3?`${formatBatchNumber(entry.volumeM3)} m³`:'—'}</td><td>${entry.cementKg?`${formatBatchNumber(entry.cementKg)} kg`:'—'}</td><td>${escapeHtml(entry.reference||'—')}</td><td>${escapeHtml(entry.createdBy||'—')}</td><td><button class="btn btn-outline btn-sm" type="button" onclick="editBatchingEntry('${escapeHtml(entry.id)}')">ویرایش</button></td></tr>`).join('')||`<tr><td class="table-empty" colspan="${isAdmin?3:8}">هنوز عملیاتی ثبت نشده است.</td></tr>`;
    const openingInput=document.getElementById('batchOpeningCement');
    if(openingInput&&!isAdmin)openingInput.value=batchingState.openingCementKg;
    const capacityInput=document.getElementById('batchCapacity');
    if(capacityInput)capacityInput.value=batchingState.capacityCementKg||'';
    const capacityStatus=document.getElementById('batchCapacityStatus');
    if(capacityStatus)capacityStatus.textContent=batchingState.capacityConfigured?'ظرفیت بونکر تنظیم شده است.':'برای نمایش درصد پرشدگی، ظرفیت بونکر را ثبت کنید.';
}
function updateBatchingEntryFields(){
    const isCement=document.getElementById('batchType').value==='cement-in';
    document.querySelectorAll('.batch-concrete-fields').forEach(element=>element.hidden=isCement);
    document.querySelectorAll('.batch-cement-fields').forEach(element=>element.hidden=!isCement);
}
async function addBatchingEntry(){
    const type=document.getElementById('batchType').value;
    const id=document.getElementById('batchEditingEntryId').value;
    const payload={type,date:document.getElementById('batchDate').value.trim(),reference:document.getElementById('batchReference').value.trim()};
    if(type==='cement-in')payload.cementKg=Number(document.getElementById('batchCementAmount').value);
    else {payload.gradeId=document.getElementById('batchGrade').value;payload.volumeM3=Number(document.getElementById('batchVolume').value);}
    try{
        const response=await apiFetch(id?'/api/batching/entries/'+encodeURIComponent(id):'/api/batching/entries',{method:id?'PATCH':'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        const data=await response.json();
        if(!response.ok)throw new Error(data.message||(id?'ویرایش':'ثبت')+' عملیات بچینگ ناموفق بود.');
        document.getElementById('batchVolume').value='';
        document.getElementById('batchCementAmount').value='';
        document.getElementById('batchReference').value='';
        cancelBatchingEntryEdit();
        if(!await loadBatching())return;
        showToast(id?'عملیات بچینگ ویرایش شد.':'عملیات بچینگ ثبت شد.');
    }catch(error){showToast(error.message,'error');}
}
function editBatchingEntry(id){
    const entry=batchingState.entries.find(item=>item.id===id);
    if(!entry)return showToast('رکورد بچینگ پیدا نشد.','error');
    document.getElementById('batchEditingEntryId').value=entry.id;
    const typeInput=document.getElementById('batchType');
    typeInput.value=entry.type;
    typeInput.disabled=true;
    document.getElementById('batchDate').value=entry.date||'';
    document.getElementById('batchReference').value=entry.reference||'';
    document.getElementById('batchGrade').value=entry.gradeId||'';
    document.getElementById('batchVolume').value=entry.volumeM3||'';
    document.getElementById('batchCementAmount').value=entry.type==='cement-in'?entry.cementKg:'';
    document.getElementById('batchEntrySaveButton').textContent='ذخیره ویرایش';
    document.getElementById('batchEntryCancelButton').hidden=false;
    updateBatchingEntryFields();
    document.getElementById('batchDate').focus();
}
function cancelBatchingEntryEdit(){
    const id=document.getElementById('batchEditingEntryId');
    if(id)id.value='';
    const typeInput=document.getElementById('batchType');
    if(typeInput)typeInput.disabled=false;
    const saveButton=document.getElementById('batchEntrySaveButton');
    if(saveButton)saveButton.textContent='ثبت عملیات';
    const cancelButton=document.getElementById('batchEntryCancelButton');
    if(cancelButton)cancelButton.hidden=true;
    for(const inputId of ['batchVolume','batchCementAmount','batchReference']){const input=document.getElementById(inputId);if(input)input.value='';}
    updateBatchingEntryFields();
}
async function addBatchingGrade(){
    const id=document.getElementById('batchEditingGradeId').value;
    const payload={name:document.getElementById('batchNewGrade').value.trim(),cementKgPerM3:Number(document.getElementById('batchCementRate').value)};
    try{
        const response=await apiFetch(id?'/api/batching/grades/'+encodeURIComponent(id):'/api/batching/grades',{method:id?'PATCH':'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        const data=await response.json();
        if(!response.ok)throw new Error(data.message||(id?'ویرایش':'تعریف')+' عیار بتن ناموفق بود.');
        document.getElementById('batchNewGrade').value='';
        document.getElementById('batchCementRate').value='';
        cancelBatchingGradeEdit();
        if(!await loadBatching())return;
        showToast(id?'عیار بتن ویرایش شد.':data.updated?'نسبت سیمان این عیار به‌روزرسانی شد.':'عیار بتن ثبت شد.');
    }catch(error){showToast(error.message,'error');}
}
function editBatchingGrade(id){
    const grade=batchingState.grades.find(item=>item.id===id);
    if(!grade)return showToast('عیار پیدا نشد.','error');
    document.getElementById('batchEditingGradeId').value=grade.id;
    document.getElementById('batchNewGrade').value=grade.name;
    document.getElementById('batchCementRate').value=grade.cementKgPerM3;
    document.getElementById('batchGradeSaveButton').textContent='ذخیره ویرایش عیار';
    document.getElementById('batchGradeCancelButton').hidden=false;
    document.getElementById('batchNewGrade').focus();
}
function cancelBatchingGradeEdit(){
    const id=document.getElementById('batchEditingGradeId');
    if(id)id.value='';
    const saveButton=document.getElementById('batchGradeSaveButton');
    if(saveButton)saveButton.textContent='ثبت / به‌روزرسانی عیار';
    const cancelButton=document.getElementById('batchGradeCancelButton');
    if(cancelButton)cancelButton.hidden=true;
}
async function saveBatchingOpeningStock(){
    const openingCementKg=Number(document.getElementById('batchOpeningCement').value);
    try{
        const response=await apiFetch('/api/batching/opening-stock',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({openingCementKg})});
        const data=await response.json();
        if(!response.ok)throw new Error(data.message||'ذخیره موجودی اولیه ناموفق بود.');
        if(!await loadBatching())return;
        showToast('موجودی اولیه بونکر ذخیره شد.');
    }catch(error){showToast(error.message,'error');}
}
async function saveBatchingCapacity(){
    const capacityInput=document.getElementById('batchCapacity');
    const capacityCementKg=Number(capacityInput.value);
    try{
        const response=await apiFetch('/api/batching/capacity',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({capacityCementKg})});
        const data=await response.json();
        if(!response.ok)throw new Error(data.message||'ذخیره ظرفیت ناموفق بود.');
        if(!await loadBatching())return;
        capacityInput.value=String(capacityCementKg);
        showToast('ظرفیت بونکر ذخیره شد.');
    }catch(error){showToast(error.message,'error');}
}
async function deleteBatchingEntry(id){
    if(!confirm('این گردش بچینگ حذف شود؟ موجودی سیمان دوباره محاسبه می‌شود.'))return;
    try{
        const response=await apiFetch('/api/batching/entries/'+encodeURIComponent(id),{method:'DELETE'});
        const data=await response.json();
        if(!response.ok)throw new Error(data.message||'حذف گردش ناموفق بود.');
        if(!await loadBatching())return;
        showToast('گردش بچینگ حذف شد.');
    }catch(error){showToast(error.message,'error');}
}
