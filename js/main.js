// ===== STATE MANAGEMENT =====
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

// ===== AUTHENTICATION & INITIALIZATION =====
let currentUser = null;
document.addEventListener('DOMContentLoaded', async () => {
    document.getElementById('loginForm').addEventListener('submit', loginUser);
    try {
        const response = await fetch('/api/session', { cache: 'no-store' });
        const session = await response.json();
        if (session.authenticated) { currentUser = session.user; await initializeApp(); }
    } catch (e) { console.error(e); }
});

async function loginUser(event) {
    event.preventDefault();
    const errorBox = document.getElementById('loginError');
    errorBox.textContent = '';
    try {
        const response = await fetch('/api/login', { method:'POST', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({username:document.getElementById('loginUsername').value.trim(),password:document.getElementById('loginPassword').value}) });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || 'ورود ناموفق بود.');
        currentUser = result.user;
        document.getElementById('loginPassword').value = '';
        await initializeApp();
    } catch (e) { errorBox.textContent = e.message; }
}

async function logoutUser() {
    await fetch('/api/logout', {method:'POST'});
    location.reload();
}

async function initializeApp() {
    document.getElementById('loginGate').style.display = 'none';
    document.getElementById('accountBar').hidden = false;
    document.getElementById('accountLabel').textContent = `${currentUser.username} | ${currentUser.role === 'admin' ? 'مدیر سیستم' : 'کاربر مشاهده‌گر'}`;
    if (currentUser.role !== 'admin') document.body.classList.add('role-viewer');
    else document.body.classList.remove('role-viewer');
    try {
        const response = await fetch('/api/get-recovery', { cache: 'no-store' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const saved = await response.json();
        db = { customers:Array.isArray(saved.customers)?saved.customers:db.customers, products:Array.isArray(saved.products)?saved.products:db.products,
            vehicles:Array.isArray(saved.vehicles)?saved.vehicles:db.vehicles, receipts:Array.isArray(saved.receipts)?saved.receipts:[], transactions:Array.isArray(saved.transactions)?saved.transactions:[], logo:typeof saved.logo==='string'?saved.logo:'' };
    } catch (error) { console.error('دریافت اطلاعات از سرور ناموفق بود:', error); showToast('دریافت اطلاعات از سرور ناموفق بود.', 'error'); }
    initDefaults(); renderDropdowns(); renderVehicleDatalists(); renderReceiptsList(db.receipts); renderLogoPreview(); setupCalculations(); generateNextTicketNumber(); updateDatabaseStats();
    document.getElementById('accountingDate').value = getTodayJalali();
    await loadAccounting();
    if (currentUser.role === 'admin') await loadSystemUsers();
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
        const response = await fetch('/api/save-recovery', {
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
        const response = await fetch('/api/share-links', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({customer}) });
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
    document.getElementById('receiptDirection').value = receipt.direction || 'inbound';
    if (document.getElementById('customerSelect')) document.getElementById('customerSelect').value = receipt.customer || '';
    if (document.getElementById('productSelect')) document.getElementById('productSelect').value = receipt.product || '';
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
        direction: document.getElementById('receiptDirection')?.value || 'inbound',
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
    const query = document.getElementById('searchInput').value.trim().toLowerCase();
    const filtered = db.receipts.filter(r => 
        r.ticketNo.toString().includes(query) ||
        (r.driver && r.driver.toLowerCase().includes(query)) ||
        (r.plate && r.plate.toLowerCase().includes(query)) ||
        (r.customer && r.customer.toLowerCase().includes(query)) ||
        ((r.direction === 'outbound' ? 'خروج خروجی outbound' : 'ورود ورودی inbound').includes(query))
    );
    renderReceiptsList(filtered);
}

function renderReceiptsList(list) {
    const container = document.getElementById('receiptsList');
    const totalCountEl = document.getElementById('totalCount');
    if (totalCountEl) totalCountEl.textContent = list.length;

    if (!container) return;

    if (list.length === 0) {
        container.innerHTML = '<div class="empty-state">هیچ قبضی یافت نشد.</div>';
        return;
    }

    container.innerHTML = list.map(r => `
        <div class="db-item" onclick="loadReceiptToPreview(${r.ticketNo})">
            <div>
                <strong>قبض #${r.ticketNo}</strong> - ${r.driver || 'بدون نام'} (${r.plate || '---'})
                <br>
                <small style="color: #64748b;">${r.direction === 'outbound' ? 'خروج کالا' : 'ورود کالا'} | ${r.product} | خالص: ${Number(r.net).toLocaleString()} kg</small>
            </div>
            <div class="item-actions">
                ${currentUser?.role === 'admin' ? `<button class="btn btn-outline btn-sm" title="ویرایش" onclick="event.stopPropagation(); loadReceiptForEdit(${r.ticketNo})">✏️</button>` : ''}
                <button class="btn btn-print btn-sm" title="چاپ 3 نسخه‌ای" onclick="event.stopPropagation(); reprintByTicketNo(${r.ticketNo})">🖨️</button>
                ${currentUser?.role === 'admin' ? `<button class="btn btn-danger btn-sm" title="حذف" onclick="event.stopPropagation(); deleteReceipt(${r.ticketNo})">🗑️</button>` : ''}
            </div>
        </div>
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
        styleEl.innerHTML = `@page { size: A5 portrait; margin: 0 !important; }`;
    } else {
        document.body.classList.add('paper-a4');
        document.body.classList.remove('paper-a5');
        styleEl.innerHTML = `@page { size: A4 portrait; margin: 0 !important; }`;
    }
}

function getCurrentFormData() {
    return {
        ticketNo: document.getElementById('ticketNo')?.value || '---',
        date: document.getElementById('ticketDate')?.value || '---',
        time: getCurrentTime(),
        direction: document.getElementById('receiptDirection')?.value || 'inbound',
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
                <div><strong>نوع عملیات:</strong> ${data.direction === 'outbound' ? 'خروج کالا' : 'ورود کالا'}</div>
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
                        <td><strong>${Number(data.net).toLocaleString()} kg</strong></td>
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

function printTickets() {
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

function exportBackupJSON() {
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
    const fileName = `Weighbridge_Backup_${new Date().toISOString().split('T')[0]}.json`;

    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", fileName);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();

    showToast('فایل پشتیبان با موفقیت دانلود شد.');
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

                saveData(DB_KEYS.CUSTOMERS, db.customers);
                saveData(DB_KEYS.PRODUCTS, db.products);
                saveData(DB_KEYS.VEHICLES, db.vehicles);
                saveData(DB_KEYS.RECEIPTS, db.receipts);
                saveData(DB_KEYS.LOGO, db.logo);

                renderDropdowns();
                renderVehicleDatalists();
                renderReceiptsList(db.receipts);
                await loadAccounting();
                renderLogoPreview();
                updateDatabaseStats();

                showToast('اطلاعات با موفقیت بازگردانی شدند.');
            }
        } catch (err) {
            showToast('خطا در خواندن فایل بکاپ! فرمت نامعتبر است.', 'error');
        }
    };
    reader.readAsText(file);
    event.target.value = '';
}

function exportToCSV() {
    if (db.receipts.length === 0) {
        showToast('هیچ قبض ثبت‌شده‌ای برای خروجی وجود ندارد.', 'error');
        return;
    }

    let csvContent = "\uFEFF";
    csvContent += "شماره قبض,تاریخ,ساعت,نوع عملیات,صاحب کالا/شرکت,نوع کالا,نام راننده,پلاک,مقصد,وزن خالی (kg),وزن پر (kg),وزن خالص (kg)\n";

    db.receipts.forEach(r => {
        const row = [
            r.ticketNo,
            `"${r.date || ''}"`,
            `"${r.time || ''}"`,
            `"${r.direction === 'outbound' ? 'خروج کالا' : 'ورود کالا'}"`,
            `"${r.customer || ''}"`,
            `"${r.product || ''}"`,
            `"${r.driver || ''}"`,
            `"${r.plate || ''}"`,
            `"${r.destination || ''}"`,
            r.tare,
            r.gross,
            r.net
        ];
        csvContent += row.join(",") + "\n";
    });

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    
    link.setAttribute("href", url);
    link.setAttribute("download", `Weighbridge_Report_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    showToast('فایل اکسل با موفقیت ایجاد شد.');
}

function resetDatabase() {
    const confirmMessage = '⚠️ هشدار: با این کار تمامی اطلاعات پاک خواهند شد!\n\nآیا از بازنشانی کامل اطمینان دارید؟';
    if (confirm(confirmMessage)) {
        db = { customers: [], products: [], vehicles: [], receipts: [], transactions: [], logo: '' };
        saveData('all', null).then((ok) => {
            if (ok) location.reload();
        });
    }
}

// ===== MULTI-USER ADMINISTRATION =====
async function loadSystemUsers(){
    try{const r=await fetch('/api/users',{cache:'no-store'});const d=await r.json();if(!r.ok)throw new Error(d.message||'خطا در دریافت کاربران');systemUsers=d.users||[];renderSystemUsers();}catch(e){showToast(e.message,'error');}
}
function renderSystemUsers(){
    const el=document.getElementById('usersList');if(!el)return;
    el.innerHTML=systemUsers.map(u=>`<div class="accounting-row"><span><b>${escapeHtml(u.username)}</b><small>${u.role==='admin'?'مدیر':'مشاهده‌گر'} · ${u.active?'فعال':'غیرفعال'}</small></span><button class="btn btn-outline btn-sm" onclick="toggleSystemUser('${u.id}',${!u.active})">${u.active?'غیرفعال‌سازی':'فعال‌سازی'}</button></div>`).join('')||'<small>کاربر ساخته‌شده‌ای وجود ندارد.</small>';
}
async function createSystemUser(){
    const username=document.getElementById('newUsername').value.trim(),password=document.getElementById('newUserPassword').value,role=document.getElementById('newUserRole').value;
    try{const r=await fetch('/api/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password,role})});const d=await r.json();if(!r.ok)throw new Error(d.message||'ایجاد کاربر ناموفق بود');document.getElementById('newUsername').value='';document.getElementById('newUserPassword').value='';await loadSystemUsers();showToast('حساب کاربری ایجاد شد.');}catch(e){showToast(e.message,'error');}
}
async function toggleSystemUser(id,active){
    try{const r=await fetch('/api/users/'+encodeURIComponent(id),{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({active})});const d=await r.json();if(!r.ok)throw new Error(d.message||'عملیات ناموفق بود');await loadSystemUsers();}catch(e){showToast(e.message,'error');}
}

// ===== ACCOUNTING LEDGER =====
async function loadAccounting(){
    try{const r=await fetch('/api/accounting',{cache:'no-store'});const d=await r.json();if(!r.ok)throw new Error(d.message||'خطا در دریافت دفتر حسابداری');accountingEntries=d.transactions||[];renderAccounting();}catch(e){showToast(e.message,'error');}
}
function formatMoney(value){return new Intl.NumberFormat('fa-IR').format(Number(value)||0)+' ریال';}
function renderAccounting(){
    const inbound=accountingEntries.filter(x=>x.type==='inbound').reduce((a,x)=>a+Number(x.amount||0),0),outbound=accountingEntries.filter(x=>x.type==='outbound').reduce((a,x)=>a+Number(x.amount||0),0);
    document.getElementById('accountingInTotal').textContent=formatMoney(inbound);document.getElementById('accountingOutTotal').textContent=formatMoney(outbound);document.getElementById('accountingBalance').textContent=formatMoney(inbound-outbound);
    const el=document.getElementById('accountingEntries');if(!el)return;
    el.innerHTML=accountingEntries.map(x=>`<div class="accounting-row"><span><b>${x.type==='inbound'?'⬆ ورودی':'⬇ خروجی'} · ${escapeHtml(x.title)}</b><small>${escapeHtml(x.date)} · ${escapeHtml(x.counterparty||'بدون طرف حساب')} · ${formatMoney(x.amount)}</small></span>${currentUser?.role==='admin'?`<button class="btn btn-danger btn-sm" onclick="deleteAccountingEntry('${x.id}')">حذف</button>`:''}</div>`).join('')||'<small>هنوز سندی ثبت نشده است.</small>';
}
async function addAccountingEntry(){
    const payload={type:document.getElementById('accountingType').value,date:document.getElementById('accountingDate').value.trim(),title:document.getElementById('accountingTitle').value.trim(),amount:Number(document.getElementById('accountingAmount').value),counterparty:document.getElementById('accountingCounterparty').value.trim(),description:document.getElementById('accountingDescription').value.trim()};
    try{const r=await fetch('/api/accounting',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const d=await r.json();if(!r.ok)throw new Error(d.message||'ثبت سند ناموفق بود');document.getElementById('accountingTitle').value='';document.getElementById('accountingAmount').value='';document.getElementById('accountingCounterparty').value='';document.getElementById('accountingDescription').value='';await loadAccounting();showToast('سند حسابداری ثبت شد.');}catch(e){showToast(e.message,'error');}
}
async function deleteAccountingEntry(id){if(!confirm('سند حسابداری حذف شود؟'))return;try{const r=await fetch('/api/accounting/'+encodeURIComponent(id),{method:'DELETE'});const d=await r.json();if(!r.ok)throw new Error(d.message||'حذف ناموفق بود');await loadAccounting();}catch(e){showToast(e.message,'error');}}
