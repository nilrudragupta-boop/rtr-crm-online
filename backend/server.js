require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const path = require('path');
const crypto = require('crypto');
const { Customer, AdvancePayment, OrderSheet, AdvanceAuditEvent, CrmContact, CrmPlant, CrmActivity, CrmDocument, CrmEnquiry, CrmTechnicalReview, CrmNegotiation, Invoice, SalesRecord, Item, Supplier, Purchase, StockJournal, CreditDebitNote, BankAccount, BankTransaction, JournalVoucher, Scrap, Production, Bom, Expense, Employee, CustomField, CustomRecord, Message, ChatterGroup } = require('./index');
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const simpleParser = require('mailparser').simpleParser;
const registerCrmV2 = require('./routes/crm_v2');
const registerNancyRoutes = require('./routes/nancy');
const registerPermissionRoutes = require('./routes/permissionRoutes');
const createPermissionGuards = require('./middleware/permissionMiddleware');
const { COOKIE_NAME, SESSION_SECONDS, createNancySession, verifyTotp } = require('./services/nancyAuth');


const app = express();


// Render will supply process.env.PORT, otherwise it falls back to 5000 locally
const PORT = process.env.PORT || 5000;

// --- Middleware ---
// Allow cross-origin requests from your frontend
app.use(cors());
// Parse incoming JSON requests. Increased limit to 50mb to handle base64 attachments/images.
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Trust proxy to get accurate client IP addresses if hosted on platforms like Render or Heroku
app.set('trust proxy', true);

const frontendPath = path.join(__dirname, '../frontend');

// Serve all other static files (HTML, CSS, JS, Images) from the frontend directory.
app.use(express.static(frontendPath));

// Redirect the root URL to your login page
app.get('/', (req, res) => {
    res.sendFile(path.join(frontendPath, 'login.html'));
});

// --- Database Connection ---
// Create a .env file in your root folder and add your MongoDB Atlas connection string:
// MONGO_URI=mongodb+srv://<username>:<password>@cluster.mongodb.net/rtr_database

let invoiceOwnerIndexReady = false;

async function ensureInvoiceOwnerScopedIndex() {
    const collection = Invoice.collection;
    const ownerIndexName = 'createdBy_1_invoiceNo_1';

    // Build the safer tenant-scoped index before removing the legacy global
    // invoice-number index. The partial filter keeps older records without an
    // owner or invoice number usable during migration.
    await collection.createIndex(
        { createdBy: 1, invoiceNo: 1 },
        {
            name: ownerIndexName,
            unique: true,
            partialFilterExpression: {
                createdBy: { $type: 'string' },
                invoiceNo: { $type: 'string' }
            }
        }
    );

    const indexes = await collection.indexes();
    const legacyIndex = indexes.find(index => index.name === 'invoiceNo_1'
        && index.unique
        && index.key && index.key.invoiceNo === 1
        && Object.keys(index.key).length === 1);
    if (legacyIndex) await collection.dropIndex(legacyIndex.name);

    invoiceOwnerIndexReady = true;
}

mongoose.connect(process.env.MONGO_URI)
    .then(async () => {
        console.log('✅ Successfully connected to MongoDB');
        try {
            await ensureInvoiceOwnerScopedIndex();
            console.log('✅ Invoice numbers are unique within each account');
        } catch (err) {
            invoiceOwnerIndexReady = false;
            console.error('❌ Invoice index migration failed; invoice saves are paused:', err);
        }
    })
    .catch(err => {
        invoiceOwnerIndexReady = false;
        console.error('❌ MongoDB Connection Error:', err);
    });


// --- Admin Credentials Model ---
const adminCredsSchema = new mongoose.Schema({
    id: { type: String, default: 'global_creds', unique: true },
    adminUser: String,
    adminEmail: String,
    adminEmailPass: String,
    adminPass: String,
    adminUsers: { type: Array, default: [{ username: "Admin", password: "", role: "Admin" }] },
    emailProvider: String,
    smtpHost: String,
    smtpPort: String,
    imapHost: String,
    imapPort: String
});
const AdminCreds = mongoose.model('AdminCreds', adminCredsSchema);

let adminUsersCache = { users: [], expiresAt: 0 };

function normalizeAccountContacts(value) {
    return String(value || '').split(',')
        .map(contact => contact.replace(/\D/g, '').slice(-10))
        .filter(Boolean);
}

async function getConfiguredAdminUsers() {
    if (Date.now() < adminUsersCache.expiresAt) return adminUsersCache.users;

    const creds = await AdminCreds.findOne({ id: 'global_creds' }).select('adminUsers').lean();
    adminUsersCache = {
        users: creds && Array.isArray(creds.adminUsers) ? creds.adminUsers : [],
        expiresAt: Date.now() + 30000
    };
    return adminUsersCache.users;
}

async function verifyPermissionAdminPassword(username, password) {
    const enteredUser = String(username || '').trim();
    const enteredPassword = String(password || '');
    const creds = await AdminCreds.findOne({ id: 'global_creds' }).select('adminUsers adminPass').lean();
    const users = creds && Array.isArray(creds.adminUsers) ? creds.adminUsers : [];
    const account = users.find(user => String(user.username || '').trim().toLowerCase() === enteredUser.toLowerCase()) || null;
    if (!account || account.active === false || account.isActive === false || ['inactive', 'disabled', 'suspended'].includes(String(account.status || '').toLowerCase())) return null;

    const expectedPassword = String(account.password || creds?.adminPass || '');
    const entered = Buffer.from(enteredPassword);
    const expected = Buffer.from(expectedPassword);
    if (!expected.length || entered.length !== expected.length || !crypto.timingSafeEqual(entered, expected)) return null;
    return account;
}

const permissionManagerDeveloperOtpRate = new Map();

async function requestPermissionManagerDeveloperOtp(req, challengeId) {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const sentAt = permissionManagerDeveloperOtpRate.get(ip) || 0;
    if (Date.now() - sentAt < 60 * 1000) {
        return { success: false, status: 429, message: 'A Developer code was sent recently. Wait one minute before requesting another.' };
    }
    if (!/^[a-f0-9]{36}$/.test(String(challengeId || ''))) {
        return { success: false, status: 400, message: 'Developer verification request is invalid.' };
    }

    const scriptUrl = String(GOOGLE_SCRIPT_TARGET_URL || '');
    let target;
    try { target = new URL(scriptUrl); }
    catch (_) { return { success: false, status: 503, message: 'Google Apps Script service is not configured.' }; }
    if (target.protocol !== 'https:' || target.hostname !== 'script.google.com' || !target.pathname.startsWith('/macros/s/')) {
        return { success: false, status: 503, message: 'Google Apps Script service configuration is invalid.' };
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpKey = `PERMISSION_MANAGER_DEVELOPER_${challengeId}`;
    otpStore.set(otpKey, { otp, action: 'PERMISSION_MANAGER_DEVELOPER', ip, expires: Date.now() + 5 * 60 * 1000, attempts: 0 });
    permissionManagerDeveloperOtpRate.set(ip, Date.now());
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 50000);
    try {
        const response = await fetch(target, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({
                method: 'send_dev_login_otp',
                otp,
                machineId: `Permission Manager (${ip})`,
                companyName: 'Developer Verification',
                expiryDate: '5 minutes'
            }),
            redirect: 'follow',
            signal: controller.signal
        });
        const result = await response.json();
        if (!response.ok || result.success !== true) {
            otpStore.delete(otpKey);
            return { success: false, status: 502, message: result.message || 'Google Apps Script could not send the Developer OTP.' };
        }
        return { success: true, challengeId, message: 'Developer OTP sent.' };
    } catch (error) {
        otpStore.delete(otpKey);
        return {
            success: false,
            status: error.name === 'AbortError' ? 504 : 502,
            message: error.name === 'AbortError' ? 'Google Apps Script did not respond in time.' : 'Could not contact Google Apps Script to send the Developer OTP.'
        };
    } finally {
        clearTimeout(timeout);
    }
}

async function verifyPermissionManagerDeveloperOtp(req, challengeId, submittedOtp) {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const key = `PERMISSION_MANAGER_DEVELOPER_${challengeId}`;
    const record = otpStore.get(key);
    if (!record || record.action !== 'PERMISSION_MANAGER_DEVELOPER' || record.ip !== ip || Date.now() > record.expires) {
        otpStore.delete(key);
        return false;
    }
    record.attempts = Number(record.attempts || 0) + 1;
    if (record.attempts > 5) {
        otpStore.delete(key);
        return false;
    }
    const entered = Buffer.from(String(submittedOtp || ''));
    const expected = Buffer.from(String(record.otp));
    if (entered.length !== expected.length || !crypto.timingSafeEqual(entered, expected)) {
        if (record.attempts >= 5) otpStore.delete(key);
        else otpStore.set(key, record);
        return false;
    }
    otpStore.delete(key);
    return true;
}

app.use('/api', async (req, res, next) => {
    const bodyActor = req.body && !Array.isArray(req.body) ? req.body.createdBy : '';
    const actorUsername = String(req.query.user || bodyActor || '').trim();
    if (!actorUsername) return next();
    req.actorUsername = actorUsername;

    try {
        const users = await getConfiguredAdminUsers();
        const actor = users.find(account => String(account.username || '').trim() === actorUsername);
        if (!actor) return next();

        const actorContacts = normalizeAccountContacts(actor.contactNumber);
        if (actorContacts.length === 0) return next();

        const teamUsers = users.filter(account => {
            const contacts = normalizeAccountContacts(account.contactNumber);
            return actorContacts.some(contact => contacts.includes(contact));
        });
        if (teamUsers.length < 2) return next();

        const owner = teamUsers.find(account => account.isLicensedAdmin === true) ||
            teamUsers.find(account => String(account.role || '').trim().toLowerCase() === 'admin') ||
            teamUsers[0];
        const ownerUsername = String(owner.username || '').trim();
        if (!ownerUsername) return next();

        Object.defineProperty(req, 'query', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: { ...req.query, user: ownerUsername }
        });

        const normalizePayload = payload => {
            if (Array.isArray(payload)) {
                payload.forEach(normalizePayload);
            } else if (payload && typeof payload === 'object' && payload.createdBy) {
                payload.lastModifiedBy = actorUsername;
                payload.createdBy = ownerUsername;
            }
        };
        normalizePayload(req.body);
        next();
    } catch (err) {
        console.error('Failed to resolve shared account data scope:', err.message);
        next();
    }
});

// Centralized module enforcement uses the existing account registry and permission collection.
const permissionGuards = createPermissionGuards(getConfiguredAdminUsers);
app.use('/api', permissionGuards.enforceModulePermission);



// --- Marketing Visit Schema ---
const marketingVisitSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    visitNo: { type: String, required: true },
    visitDate: { type: String, required: true },
    customerName: { type: String, required: true },
    mainRemarks: { type: String, default: '' },
    purposeVisit: { type: String, default: '' },
    customerRequirement: { type: String, default: '' },
    contacts: { type: Array, default: [] },
    expenses: { type: Array, default: [] },
    createdBy: { type: String, default: 'System' }
}, { timestamps: true });
const MarketingVisit = mongoose.model('MarketingVisit', marketingVisitSchema);

// --- Quotation Schema ---
const quotationSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    refNo: { type: String },
    date: { type: String },
    custName: { type: String },
    status: { type: String },
    custContact: { type: String },
    custAddress: { type: String },
    items: { type: Array, default: [] },
    grandTotal: { type: String },
    terms: { type: String },
    createdBy: { type: String, default: 'System' }
}, { timestamps: true, strict: false });
const Quotation = mongoose.model('Quotation', quotationSchema);

// --- Medicine Models ---
const medicineSchema = new mongoose.Schema({ id: { type: String, required: true, unique: true } }, { strict: false, timestamps: true });
const Medicine = mongoose.model('Medicine', medicineSchema);

const medPaymentSchema = new mongoose.Schema({ id: { type: String, required: true, unique: true } }, { strict: false, timestamps: true });
const MedPayment = mongoose.model('MedPayment', medPaymentSchema);

const medPurchaseInvoiceSchema = new mongoose.Schema({ id: { type: String, required: true, unique: true } }, { strict: false, timestamps: true });
const MedPurchaseInvoice = mongoose.model('MedPurchaseInvoice', medPurchaseInvoiceSchema);

// --- API Routes ---
const godownMovementSchema = new mongoose.Schema({
    id: { type: String, required: true },
    createdBy: { type: String, default: 'System', index: true }
}, { strict: false, timestamps: true });
godownMovementSchema.index({ createdBy: 1, id: 1 }, { unique: true });
const GodownMovement = mongoose.model('GodownMovement', godownMovementSchema);

const godownProfileSchema = new mongoose.Schema({
    id: { type: String, required: true },
    createdBy: { type: String, default: 'System', index: true },
    profiles: { type: Array, default: [] }
}, { timestamps: true });
godownProfileSchema.index({ createdBy: 1, id: 1 }, { unique: true });
const GodownProfile = mongoose.model('GodownProfile', godownProfileSchema);

app.get('/api/godown/movements', async (req, res) => {
    try {
        const owner = String(req.query.user || 'System');
        const movements = await GodownMovement.find({ createdBy: owner }).sort({ date: -1, time: -1, createdAt: -1 }).lean();
        res.json({ success: true, data: movements });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/godown/movements', async (req, res) => {
    try {
        const owner = String(req.query.user || 'System');
        const payload = { ...req.body, createdBy: owner };
        if (!payload.id) return res.status(400).json({ success: false, message: 'Movement id is required.' });
        const movement = await GodownMovement.findOneAndUpdate(
            { createdBy: owner, id: String(payload.id) },
            payload,
            { new: true, upsert: true, setDefaultsOnInsert: true }
        ).lean();
        res.json({ success: true, data: movement });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/godown/movements/:id', async (req, res) => {
    try {
        const actorUsername = String(req.actorUsername || req.query.user || '').trim();
        const users = await getConfiguredAdminUsers();
        const actor = users.find(account => String(account.username || '').trim().toLowerCase() === actorUsername.toLowerCase());
        if (!actor || String(actor.role || '').trim().toLowerCase() !== 'admin') {
            return res.status(403).json({ success: false, message: 'Admin permission is required to delete godown movements.' });
        }

        const owner = String(req.query.user || 'System');
        const deleted = await GodownMovement.findOneAndUpdate(
            { createdBy: owner, id: String(req.params.id), deletedAt: null },
            { $set: { deletedAt: new Date(), deletedBy: actorUsername } },
            { new: true, strict: false }
        ).lean();
        if (!deleted) return res.status(404).json({ success: false, message: 'Movement not found.' });
        res.json({ success: true, data: deleted });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/godown/profiles', async (req, res) => {
    try {
        const owner = String(req.query.user || 'System');
        const record = await GodownProfile.findOne({ createdBy: owner, id: 'profiles' }).lean();
        res.json({ success: true, data: record && Array.isArray(record.profiles) ? record.profiles : [] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/godown/profiles', async (req, res) => {
    try {
        const owner = String(req.query.user || 'System');
        if (!Array.isArray(req.body.profiles)) {
            return res.status(400).json({ success: false, message: 'Profiles must be an array.' });
        }
        const record = await GodownProfile.findOneAndUpdate(
            { createdBy: owner, id: 'profiles' },
            { createdBy: owner, id: 'profiles', profiles: req.body.profiles },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        ).lean();
        res.json({ success: true, data: record.profiles });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.get('/api/status', (req, res) => {
    res.json({ success: true, message: 'RTR Backend API is running successfully!' });
});

// Keep the refresh service URL on the server instead of exposing it in the page.
const GOOGLE_SCRIPT_TARGET_URL = process.env.GOOGLE_SCRIPT_URL || process.env.CLIENT_REFRESH_SCRIPT_URL || 'https://script.google.com/macros/s/AKfycbxnbOTetUcmv22txVFGCb8pHkZI3snpimqMtcdZWvVRv-z2x4bHfVC0K2AxlOXvz8C4/exec';
app.get('/api/client-refresh', async (req, res) => {
    const identifier = typeof req.query.identifier === 'string' ? req.query.identifier.trim() : '';
    const scriptUrl = GOOGLE_SCRIPT_TARGET_URL;

    if (!identifier || identifier.length > 200) {
        return res.status(400).json({ success: false, message: 'A valid user identifier is required.' });
    }
    if (!scriptUrl || !scriptUrl.startsWith('https://')) {
        return res.status(503).json({ success: false, message: 'Refresh service is not configured.' });
    }

    try {
        const target = new URL(scriptUrl);
        target.searchParams.set('identifier', identifier);
        target.searchParams.set('_', String(Date.now()));

        const upstream = await fetch(target);
        if (!upstream.ok) {
            return res.status(502).json({ success: false, message: 'Refresh service request failed.' });
        }
        const data = await upstream.json();
        res.set('Cache-Control', 'no-store');
        return res.json({ success: true, data });
    } catch (error) {
        console.error('Client refresh request failed:', error.message);
        return res.status(502).json({ success: false, message: 'Refresh service is temporarily unavailable.' });
    }
});

// Proxy the browser's Apps Script calls through the backend so the deployment URL
// remains in the server environment instead of appearing in browser source/network URLs.
app.all('/api/google-script', express.text({ type: 'text/plain', limit: '50mb' }), async (req, res) => {
    const configuredUrl = GOOGLE_SCRIPT_TARGET_URL;
    if (!configuredUrl) {
        return res.status(503).json({ success: false, message: 'Apps Script service is not configured on the server.' });
    }

    let target;
    try {
        target = new URL(configuredUrl);
        if (target.protocol !== 'https:' || target.hostname !== 'script.google.com' || !target.pathname.startsWith('/macros/s/')) {
            return res.status(503).json({ success: false, message: 'Apps Script service configuration is invalid.' });
        }
    } catch (_) {
        return res.status(503).json({ success: false, message: 'Apps Script service configuration is invalid.' });
    }

    try {
        const incomingUrl = new URL(req.originalUrl, 'http://localhost');
        incomingUrl.searchParams.forEach((value, key) => target.searchParams.append(key, value));

        const headers = {};
        const contentType = req.get('content-type');
        if (contentType) headers['Content-Type'] = contentType;

        let body;
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
            if (typeof req.body === 'string') body = req.body;
            else if (contentType && contentType.includes('application/x-www-form-urlencoded')) body = new URLSearchParams(req.body).toString();
            else body = JSON.stringify(req.body);
        }

        const upstream = await fetch(target, { method: req.method, headers, body, redirect: 'follow' });
        const responseBody = await upstream.text();
        res.set('Cache-Control', 'no-store');
        const responseType = upstream.headers.get('content-type');
        if (responseType) res.set('Content-Type', responseType);
        return res.status(upstream.status).send(responseBody);
    } catch (error) {
        console.error('Apps Script proxy request failed:', error.message);
        return res.status(502).json({ success: false, message: 'Apps Script service is temporarily unavailable.' });
    }
});

// --- Admin Creds Routes (Login Validation) ---
app.get('/api/admin-creds', async (req, res) => {
    try {
        const creds = await AdminCreds.findOne({ id: 'global_creds' });
        if (creds) {
            res.json({ success: true, ...creds.toObject() });
        } else {
            // Fallback for new databases
            res.json({ success: true, adminUsers: [{ username: "Admin", password: "", role: "Admin" }] });
        }
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/admin-creds', async (req, res) => {
    try {
        const payload = req.body;
        const updated = await AdminCreds.findOneAndUpdate({ id: 'global_creds' }, payload, { new: true, upsert: true });
        adminUsersCache.expiresAt = 0;
        res.status(200).json({ success: true, data: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// --- General App Settings Schema ---
const settingSchema = new mongoose.Schema({
    id: { type: String, default: 'global_settings', unique: true },
    data: { type: mongoose.Schema.Types.Mixed }
}, { strict: false });
const Setting = mongoose.model('Setting', settingSchema);

// User-owned navigation definitions for the dynamic Custom Objects workspace.
const customPageSchema = new mongoose.Schema({
    pageId: { type: String, required: true },
    label: { type: String, required: true },
    icon: String,
    order: { type: Number, default: 0 },
    createdBy: { type: String, required: true, index: true }
}, { timestamps: true, strict: false });
customPageSchema.index({ pageId: 1, createdBy: 1 }, { unique: true });
const CustomPage = mongoose.model('CustomPage', customPageSchema);

// --- General App Settings Routes ---
const USER_BANK_DETAIL_FIELDS = ['invoiceBankDetails', 'invoiceBankDetailsRichHtml', 'invoiceQrCode'];

function bankDetailsOwnerKey(username) {
    const normalized = String(username || 'System').trim().toLowerCase();
    return crypto.createHash('sha256').update(normalized).digest('hex');
}

function maskGoogleScriptSettings(data, req) {
    const proxyUrl = `${req.protocol}://${req.get('host')}/api/google-script`;
    const visibleData = { ...(data || {}) };
    const bankDetailsByUser = visibleData.bankDetailsByUser;
    delete visibleData.bankDetailsByUser;
    USER_BANK_DETAIL_FIELDS.forEach(field => delete visibleData[field]);

    const username = String(req.query.user || '').trim();
    const userBankDetails = username && bankDetailsByUser && bankDetailsByUser[bankDetailsOwnerKey(username)];
    if (userBankDetails && typeof userBankDetails === 'object') {
        USER_BANK_DETAIL_FIELDS.forEach(field => {
            if (typeof userBankDetails[field] === 'string') visibleData[field] = userBankDetails[field];
        });
    }

    return { ...visibleData, cloudBackupUrl: proxyUrl, updateServerUrl: proxyUrl, googleScriptUrl: proxyUrl };
}

app.get('/api/settings', async (req, res) => {
    try {
        const settings = await Setting.findOne({ id: 'global_settings' });
        res.json({ success: true, data: maskGoogleScriptSettings(settings ? settings.data : {}, req) });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/settings', async (req, res) => {
    try {
        const current = await Setting.findOne({ id: 'global_settings' });
        const body = { ...(req.body || {}) };
        const bankFieldsProvided = USER_BANK_DETAIL_FIELDS.some(field => Object.prototype.hasOwnProperty.call(body, field));
        const bankDetailsByUser = { ...((current && current.data && current.data.bankDetailsByUser) || {}) };
        delete body.bankDetailsByUser;
        const userBankDetails = { ...(bankDetailsByUser[bankDetailsOwnerKey(req.query.user)] || {}) };
        USER_BANK_DETAIL_FIELDS.forEach(field => {
            if (Object.prototype.hasOwnProperty.call(body, field)) {
                userBankDetails[field] = String(body[field] ?? '');
                delete body[field];
            }
        });

        const mergedData = { ...(current ? current.data : {}), ...body };
        if (bankFieldsProvided) {
            bankDetailsByUser[bankDetailsOwnerKey(req.query.user)] = userBankDetails;
            mergedData.bankDetailsByUser = bankDetailsByUser;
        }
        const updated = await Setting.findOneAndUpdate(
            { id: 'global_settings' },
            { data: mergedData },
            { new: true, upsert: true }
        );
        res.json({ success: true, data: maskGoogleScriptSettings(updated.data, req) });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Per-user Quick Notes ---
app.get('/api/quick-notes', async (req, res) => {
    try {
        const user = req.query.user || 'System';
        const note = await Setting.findOne({ id: `quick_notes_${user}` }).lean();
        res.json({ success: true, exists: Boolean(note), data: note ? note.data : { notes: '', updatedAt: null } });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/quick-notes', async (req, res) => {
    try {
        const user = req.query.user || 'System';
        const data = {
            notes: typeof req.body.notes === 'string' ? req.body.notes : '',
            updatedAt: new Date().toISOString()
        };
        const updated = await Setting.findOneAndUpdate(
            { id: `quick_notes_${user}` },
            { $set: { data } },
            { new: true, upsert: true }
        ).lean();
        res.json({ success: true, data: updated.data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- User-owned Custom Object Pages ---
app.get('/api/custom-pages', async (req, res) => {
    try {
        const user = req.query.user || 'System';
        const pages = await CustomPage.find({ createdBy: user }).sort({ order: 1, createdAt: 1 });
        res.json({ success: true, data: pages });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/custom-pages', async (req, res) => {
    try {
        const payload = { ...req.body, createdBy: req.body.createdBy || req.query.user || 'System' };
        const page = await CustomPage.findOneAndUpdate(
            { pageId: payload.pageId, createdBy: payload.createdBy },
            payload,
            { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true }
        );
        res.json({ success: true, data: page });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

app.delete('/api/custom-pages/:pageId', async (req, res) => {
    try {
        await CustomPage.findOneAndDelete({ pageId: req.params.pageId, createdBy: req.query.user || 'System' });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/custom-pages/reorder', async (req, res) => {
    try {
        const user = req.query.user || 'System';
        const updates = Array.isArray(req.body) ? req.body : [];
        await Promise.all(updates.map((page, order) => CustomPage.updateOne(
            { pageId: page.pageId, createdBy: user },
            { $set: { order } }
        )));
        res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Shadow Ledger / Vault Routes ---
app.get('/api/shadow_ledger', async (req, res) => {
    try {
        const user = req.query.user || 'System';
        const doc = await Setting.findOne({ id: `shadow_ledger_${user}` });
        res.json({ success: true, data: doc ? doc.data : [] });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/shadow_ledger', async (req, res) => {
    try {
        const user = req.query.user || req.body.user || 'System';
        const data = req.body.shadow_ledger_data;
        const updated = await Setting.findOneAndUpdate(
            { id: `shadow_ledger_${user}` },
            { data: data },
            { new: true, upsert: true }
        );
        res.json({ success: true, message: 'Vault Ledger synced successfully' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Customer Routes ---
// Fetch all customers
app.get('/api/customers', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const customers = await Customer.find(query).sort({ createdAt: -1 }); // Newest first
        res.json({ success: true, data: customers });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Create a new customer
app.post('/api/customers', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.name === "ANONYMOUS") {
            const query = { name: "ANONYMOUS" };
            if (payload.createdBy) query.createdBy = payload.createdBy;
            const updated = await Customer.findOneAndUpdate(query, payload, { new: true, upsert: true });
            return res.status(200).json({ success: true, data: updated });
        }
        if (payload.id) {
            const updated = await Customer.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newCustomer = new Customer(payload);
            await newCustomer.save();
            res.status(201).json({ success: true, data: newCustomer });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/customers/:id', async (req, res) => {
    try {
        const query = { id: req.params.id, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const deleted = await Customer.findOneAndUpdate(query, { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } }, { new: true, strict: false });
        if (!deleted) return res.status(404).json({ success: false, message: 'Customer not found.' });
        res.json({ success: true, data: deleted });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/customers/recycle-bin', async (req, res) => {
    try {
        const query = { deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        res.json({ success: true, data: await Customer.find(query).sort({ deletedAt: -1 }) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/customers/:id/restore', async (req, res) => {
    try {
        const query = { id: req.params.id, deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        const restored = await Customer.findOneAndUpdate(query, { $set: { deletedAt: null, deletedBy: null, updatedAt: new Date() } }, { new: true, strict: false });
        if (!restored) return res.status(404).json({ success: false, message: 'Deleted customer not found.' });
        res.json({ success: true, data: restored });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Quotation Routes ---
app.get('/api/quotations', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const quotations = await Quotation.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: quotations });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/quotations', async (req, res) => {
    try {
        const payload = req.body;
        const updated = await Quotation.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
        res.status(200).json({ success: true, data: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/quotations/:id', async (req, res) => {
    try {
        await Quotation.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Advance Payment and Order Sheet Routes ---
app.get('/api/advance-payments/deleted', async (req, res) => {
    try {
        const query = { deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        res.json({ success: true, data: await AdvancePayment.find(query).sort({ deletedAt: -1 }) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
app.get('/api/advance-payments', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        res.json({ success: true, data: await AdvancePayment.find(query).sort({ paymentDate: -1, createdAt: -1 }) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/advance-payments', async (req, res) => {
    try {
        const payload = { ...req.body };
        if (!payload.id || !payload.entityType || !payload.partyName || !payload.voucherNo || !payload.paymentDate) {
            return res.status(400).json({ success: false, message: 'Advance ID, party, voucher number, and payment date are required.' });
        }
        const query = { id: payload.id };
        if (payload.createdBy) query.createdBy = payload.createdBy;
        const saved = await AdvancePayment.findOneAndUpdate(query, { $set: payload }, { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true });
        res.json({ success: true, data: saved });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

app.delete('/api/advance-payments/:id', async (req, res) => {
    try {
        const query = { id: req.params.id, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const deleted = await AdvancePayment.findOneAndUpdate(query, { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } }, { new: true, strict: false });
        if (!deleted) return res.json({ success: true, notFound: true });
        res.json({ success: true, data: deleted });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/order-sheets', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        res.json({ success: true, data: await OrderSheet.find(query).sort({ orderDate: -1, createdAt: -1 }) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/order-sheets', async (req, res) => {
    try {
        const payload = { ...req.body };
        if (!payload.orderNo) return res.status(400).json({ success: false, message: 'Order number is required.' });
        const query = { orderNo: payload.orderNo };
        if (payload.createdBy) query.createdBy = payload.createdBy;
        const saved = await OrderSheet.findOneAndUpdate(query, { $set: payload }, { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true });
        res.json({ success: true, data: saved });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

app.delete('/api/order-sheets/:orderNo', async (req, res) => {
    try {
        const query = { orderNo: req.params.orderNo, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const deleted = await OrderSheet.findOneAndUpdate(query, { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } }, { new: true, strict: false });
        if (!deleted) return res.json({ success: true, notFound: true });
        res.json({ success: true, data: deleted });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/advance-audit', async (req, res) => {
    try {
        const query = {};
        if (req.query.user) query.createdBy = req.query.user;
        if (req.query.advanceId) query.advanceId = req.query.advanceId;
        res.json({ success: true, data: await AdvanceAuditEvent.find(query).sort({ timestamp: -1, createdAt: -1 }) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/advance-audit', async (req, res) => {
    try {
        const payload = { ...req.body };
        if (!payload.id || !payload.advanceId || !payload.action || !payload.timestamp) {
            return res.status(400).json({ success: false, message: 'Audit event ID, advance ID, action, and timestamp are required.' });
        }
        const query = { id: payload.id };
        if (payload.createdBy) query.createdBy = payload.createdBy;
        const saved = await AdvanceAuditEvent.findOneAndUpdate(query, { $set: payload }, { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true });
        res.json({ success: true, data: saved });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// --- Invoice Routes ---
// Direct sales use their own collection so they never mix with formal invoices.
const getSalesOwnerScope = (user) => {
    if (!user) return null;
    const escapedUser = String(user).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const scope = [{ createdBy: 'System' }, { createdBy: null }];
    if (user !== 'System') {
        scope.unshift({ createdBy: { $regex: `^${escapedUser}$`, $options: 'i' } });
    }
    return scope;
};

app.get('/api/sales-records', async (req, res) => {
    try {
        const query = { deletedAt: null };
        // Older direct-sale records were created before account ownership was
        // attached and are stored as System (or without createdBy). Keep those
        // legacy records visible alongside the signed-in user's sales.
        const ownerScope = getSalesOwnerScope(req.query.user);
        if (ownerScope) query.$or = ownerScope;
        const sales = await SalesRecord.find(query).sort({ date: -1, createdAt: -1 });
        res.json({ success: true, data: sales });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/sales-records/recycle-bin', async (req, res) => {
    try {
        const query = { deletedAt: { $ne: null } };
        const ownerScope = getSalesOwnerScope(req.query.user);
        if (ownerScope) query.$or = ownerScope;
        const sales = await SalesRecord.find(query).sort({ deletedAt: -1, createdAt: -1 });
        res.json({ success: true, data: sales });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/sales-records', async (req, res) => {
    try {
        const payload = { ...req.body };
        const user = req.query.user || payload.createdBy || 'System';
        payload.createdBy = user;
        const invoiceNo = payload.invoiceNo || payload.invoice_no;
        if (!invoiceNo) return res.status(400).json({ success: false, message: 'Sales invoice number is required.' });
        payload.invoiceNo = invoiceNo;
        payload.invoice_no = payload.invoice_no || invoiceNo;
        payload.id = payload.id || invoiceNo;
        const ownerScope = getSalesOwnerScope(user);
        const sale = await SalesRecord.findOneAndUpdate(
            { invoiceNo, $or: ownerScope },
            { $set: payload },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );
        res.json({ success: true, data: sale });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/sales-records/:id', async (req, res) => {
    try {
        const id = decodeURIComponent(req.params.id);
        const query = { deletedAt: null, $or: [{ id }, { invoiceNo: id }, { invoice_no: id }] };
        const ownerScope = getSalesOwnerScope(req.query.user);
        if (ownerScope) query.$and = [{ $or: ownerScope }];
        const deleted = await SalesRecord.findOneAndUpdate(query, { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } }, { new: true, strict: false });
        if (!deleted) return res.status(404).json({ success: false, message: 'Sales record not found.' });
        res.json({ success: true, data: deleted });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Fetch all invoices
app.get('/api/invoices', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const invoices = await Invoice.find(query).sort({ date: -1 }); // Newest date first
        res.json({ success: true, data: invoices });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Create a new invoice
app.post('/api/invoices', async (req, res) => {
    try {
        if (!invoiceOwnerIndexReady) {
            return res.status(503).json({ success: false, message: 'Invoice saving is temporarily unavailable while invoice numbering is being prepared. Please retry shortly.' });
        }
        const payload = { ...req.body };
        const rawInvoiceNumber = payload.invoiceNo ?? payload.invoice_no;
        const invoiceNumber = String(rawInvoiceNumber ?? '').trim();
        if (invoiceNumber) {
            // Always populate both invoice number fields so older frontend
            // pages and the canonical account-scoped index stay in sync.
            payload.invoiceNo = invoiceNumber;
            payload.invoice_no = invoiceNumber;
            const invoiceTotal = Number(payload.invoice_total ?? payload.invoiceTotal ?? payload.total) || 0;
            const paymentRows = Array.isArray(payload.paymentHistory) ? payload.paymentHistory : null;
            const cashPaid = paymentRows && paymentRows.length
                ? paymentRows.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0)
                : Math.max(Number(payload.total_paid) || 0, Number(payload.paid_amount) || 0, Number(payload.paid) || 0, (Number(payload.paid_cash) || 0) + (Number(payload.paid_bank) || 0));
            const customerName = String(payload.customer_name || payload.customer?.name || '').trim().toLowerCase();
            let allocatedAdvance = 0;
            if (customerName) {
                const advances = await AdvancePayment.find({ entityType: 'Customer', deletedAt: null }).lean();
                allocatedAdvance = advances.reduce((sum, advance) => sum + (advance.allocations || [])
                    .filter(item => item && item.type === 'invoice_allocation' && item.documentType === 'sales_invoice' && item.status !== 'reversed'
                        && String(item.invoiceNo || '').trim().toLowerCase() === invoiceNumber.toLowerCase()
                        && String(item.partyName || advance.partyName || '').trim().toLowerCase() === customerName)
                    .reduce((part, item) => part + (Number(item.amount) || 0), 0), 0);
            }
            if (cashPaid + allocatedAdvance > invoiceTotal + 0.005) {
                return res.status(400).json({ success: false, message: 'Invoice payments and advance allocations cannot exceed the invoice total.' });
            }
            const owner = req.query.user || payload.createdBy || 'System';
            payload.createdBy = owner;
            const recycledInvoice = await Invoice.findOne({
                createdBy: owner,
                deletedAt: { $ne: null },
                $or: [{ invoiceNo: invoiceNumber }, { invoice_no: invoiceNumber }]
            }).lean();
            if (recycledInvoice) {
                return res.status(409).json({ success: false, message: 'This invoice number is already in the recycle bin for this account. Restore it before importing or saving it again.' });
            }
            const identity = [{ invoiceNo: invoiceNumber }, { invoice_no: invoiceNumber }];
            if (payload.id) identity.push({ id: payload.id });
            const updated = await Invoice.findOneAndUpdate({
                createdBy: owner,
                deletedAt: null,
                $or: identity
            }, { $set: payload }, { new: true, upsert: true, setDefaultsOnInsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            res.status(400).json({ success: false, message: 'Invoice number is required.' });
        }
    } catch (err) {
        if (err && err.code === 11000) {
            const owner = String(req.query.user || req.body.createdBy || 'System');
            const invoiceNumber = String(req.body.invoiceNo ?? req.body.invoice_no ?? '').trim();
            if (invoiceNumber) {
                try {
                    const existing = await Invoice.findOne({
                        createdBy: owner,
                        deletedAt: null,
                        $or: [{ invoiceNo: invoiceNumber }, { invoice_no: invoiceNumber }]
                    });
                    if (existing) {
                        const updated = await Invoice.findByIdAndUpdate(existing._id, { $set: { ...req.body, invoiceNo: invoiceNumber, invoice_no: invoiceNumber, createdBy: owner } }, { new: true, strict: false });
                        return res.status(200).json({ success: true, data: updated });
                    }
                    const recycled = await Invoice.findOne({
                        createdBy: owner,
                        deletedAt: { $ne: null },
                        $or: [{ invoiceNo: invoiceNumber }, { invoice_no: invoiceNumber }]
                    }).lean();
                    if (recycled) {
                        return res.status(409).json({ success: false, message: 'This invoice number is already in the recycle bin for this account. Restore it before importing or saving it again.' });
                    }
                } catch (lookupError) {
                    console.error('Could not resolve duplicate invoice number:', lookupError);
                }
            }
            return res.status(409).json({ success: false, message: 'This invoice number conflicts with an existing record. Refresh the invoice list and try again.' });
        }
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/invoices/:id', async (req, res) => {
    try {
        const invoiceId = decodeURIComponent(req.params.id);
        const query = {
            deletedAt: null,
            $or: [
                { id: invoiceId },
                { invoiceNo: invoiceId },
                { invoice_no: invoiceId }
            ]
        };
        if (req.query.user) query.createdBy = req.query.user;
        const deleted = await Invoice.findOneAndUpdate(query, {
            $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' }
        }, { new: true, strict: false });
        if (!deleted) {
            return res.status(404).json({ success: false, message: 'Invoice not found.' });
        }
        res.json({ success: true, data: deleted });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/invoices/recycle-bin', async (req, res) => {
    try {
        const query = { deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        res.json({ success: true, data: await Invoice.find(query).sort({ deletedAt: -1 }) });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/invoices/:id/restore', async (req, res) => {
    try {
        const invoiceId = decodeURIComponent(req.params.id);
        const query = {
            deletedAt: { $ne: null },
            $or: [{ id: invoiceId }, { invoiceNo: invoiceId }, { invoice_no: invoiceId }]
        };
        if (req.query.user) query.createdBy = req.query.user;
        const restored = await Invoice.findOneAndUpdate(query, {
            $set: { deletedAt: null, deletedBy: null, updatedAt: new Date() }
        }, { new: true, strict: false });
        if (!restored) return res.status(404).json({ success: false, message: 'Deleted invoice not found.' });
        res.json({ success: true, data: restored });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Supplier Routes ---
app.get('/api/suppliers', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const suppliers = await Supplier.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: suppliers });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/suppliers', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.name === "ANONYMOUS") {
            const query = { name: "ANONYMOUS" };
            if (payload.createdBy) query.createdBy = payload.createdBy;
            const updated = await Supplier.findOneAndUpdate(query, payload, { new: true, upsert: true });
            return res.status(200).json({ success: true, data: updated });
        }
        if (payload.id) {
            const updated = await Supplier.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newSupplier = new Supplier(payload);
            await newSupplier.save();
            res.status(201).json({ success: true, data: newSupplier });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/suppliers/:id', async (req, res) => {
    try {
        const query = { id: req.params.id, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const deleted = await Supplier.findOneAndUpdate(query, { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } }, { new: true, strict: false });
        if (!deleted) return res.status(404).json({ success: false, message: 'Supplier not found.' });
        res.json({ success: true, data: deleted });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/suppliers/recycle-bin', async (req, res) => {
    try {
        const query = { deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        res.json({ success: true, data: await Supplier.find(query).sort({ deletedAt: -1 }) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/suppliers/:id/restore', async (req, res) => {
    try {
        const query = { id: req.params.id, deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        const restored = await Supplier.findOneAndUpdate(query, { $set: { deletedAt: null, deletedBy: null, updatedAt: new Date() } }, { new: true, strict: false });
        if (!restored) return res.status(404).json({ success: false, message: 'Deleted supplier not found.' });
        res.json({ success: true, data: restored });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Medicine Routes ---
app.get('/api/medicines', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const medicines = await Medicine.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: medicines });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
app.post('/api/medicines', async (req, res) => {
    try {
        const updated = await Medicine.findOneAndUpdate({ id: req.body.id }, req.body, { new: true, upsert: true });
        res.json({ success: true, data: updated });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});
app.delete('/api/medicines/:id', async (req, res) => {
    try { await Medicine.findOneAndDelete({ id: req.params.id }); res.json({ success: true }); }
    catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Medicine Payments Routes ---
app.get('/api/med-payments', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const payments = await MedPayment.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: payments });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
app.post('/api/med-payments', async (req, res) => {
    try {
        const updated = await MedPayment.findOneAndUpdate({ id: req.body.id }, req.body, { new: true, upsert: true });
        res.json({ success: true, data: updated });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// --- Medicine Purchase Invoices Routes ---
app.get('/api/med-purchase-invoices', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const invoices = await MedPurchaseInvoice.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: invoices });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});
app.post('/api/med-purchase-invoices', async (req, res) => {
    try {
        const updated = await MedPurchaseInvoice.findOneAndUpdate({ id: req.body.id }, req.body, { new: true, upsert: true });
        res.json({ success: true, data: updated });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});
app.delete('/api/med-purchase-invoices/:id', async (req, res) => {
    try { await MedPurchaseInvoice.findOneAndDelete({ id: req.params.id }); res.json({ success: true }); }
    catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Database Maintenance Routes ---
app.post('/api/cleanup-anonymous', async (req, res) => {
    try {
        let deletedCustomerIds = [];
        let deletedSupplierIds = [];

        // Cleanup duplicate anonymous Customers (Keep the oldest one)
        const anonCustomers = await Customer.find({ name: "ANONYMOUS" }).sort({ createdAt: 1 });
        if (anonCustomers.length > 1) {
            const toDelete = anonCustomers.slice(1);
            deletedCustomerIds = toDelete.map(c => c.id);
            await Customer.deleteMany({ _id: { $in: toDelete.map(c => c._id) } });
        }

        // Cleanup duplicate anonymous Suppliers (Keep the oldest one)
        const anonSuppliers = await Supplier.find({ name: "ANONYMOUS" }).sort({ createdAt: 1 });
        if (anonSuppliers.length > 1) {
            const toDelete = anonSuppliers.slice(1);
            deletedSupplierIds = toDelete.map(s => s.id);
            await Supplier.deleteMany({ _id: { $in: toDelete.map(s => s._id) } });
        }

        res.json({
            success: true,
            message: `Cleaned up ${deletedCustomerIds.length} duplicate customers and ${deletedSupplierIds.length} duplicate suppliers.`,
            deletedCustomerIds,
            deletedSupplierIds
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Per-user Factory Reset ---
const factoryResetPreservedCollections = new Set([
    'items', 'customers', 'suppliers', 'contacts', 'contact', 'crmcontacts',
    'advancepayments', 'advanceauditevents',
    'bankaccounts', 'banktransactions', 'employees', 'expenses',
    'customfields', 'custompages', 'customrecords'
]);

app.post('/api/factory-reset', async (req, res) => {
    const user = String(req.query.user || '').trim();
    const mode = String(req.body?.mode || '');
    if (!user || user.toLowerCase() === 'system' || req.body?.user !== user) {
        return res.status(400).json({ success: false, message: 'A valid matching user ID is required for a scoped reset.' });
    }
    if (!['preserve', 'full'].includes(mode)) {
        return res.status(400).json({ success: false, message: 'Reset mode must be preserve or full.' });
    }

    try {
        const escapedUser = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const ownerFilter = { createdBy: { $regex: `^${escapedUser}$`, $options: 'i' } };
        const deletedByCollection = {};

        for (const [name, collection] of Object.entries(mongoose.connection.collections)) {
            const collectionName = String(collection.collectionName || name).toLowerCase();
            if (['admincreds', 'settings'].includes(collectionName)) continue;
            if (mode === 'preserve' && factoryResetPreservedCollections.has(collectionName)) continue;

            const result = await collection.deleteMany(ownerFilter);
            if (result.deletedCount) deletedByCollection[collectionName] = result.deletedCount;

            if (mode === 'full' && collectionName === 'messages') {
                const sentMessages = await collection.deleteMany({ sender: { $regex: `^${escapedUser}$`, $options: 'i' } });
                if (sentMessages.deletedCount) deletedByCollection[collectionName] = (deletedByCollection[collectionName] || 0) + sentMessages.deletedCount;
            }
        }

        // These per-user settings share the Settings collection with global app settings.
        const privateSettings = await Setting.collection.deleteMany({
            id: { $in: [`quick_notes_${user}`, `shadow_ledger_${user}`] }
        });
        if (privateSettings.deletedCount) deletedByCollection.settings = privateSettings.deletedCount;

        res.json({
            success: true,
            mode,
            user,
            deletedByCollection,
            deletedCount: Object.values(deletedByCollection).reduce((total, count) => total + count, 0),
            preservedCollections: mode === 'preserve' ? Array.from(factoryResetPreservedCollections) : []
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});
// --- Item Routes ---
app.get('/api/items', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const items = await Item.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: items });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/items', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.id) {
            const updated = await Item.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newItem = new Item(payload);
            await newItem.save();
            res.status(201).json({ success: true, data: newItem });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/items/:id', async (req, res) => {
    try {
        const query = { id: req.params.id, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const deleted = await Item.findOneAndUpdate(query, { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } }, { new: true, strict: false });
        if (!deleted) return res.status(404).json({ success: false, message: 'Item not found.' });
        res.json({ success: true, data: deleted });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/items/recycle-bin', async (req, res) => {
    try {
        const query = { deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        res.json({ success: true, data: await Item.find(query).sort({ deletedAt: -1 }) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/items/:id/restore', async (req, res) => {
    try {
        const query = { id: req.params.id, deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        const restored = await Item.findOneAndUpdate(query, { $set: { deletedAt: null, deletedBy: null, updatedAt: new Date() } }, { new: true, strict: false });
        if (!restored) return res.status(404).json({ success: false, message: 'Deleted item not found.' });
        res.json({ success: true, data: restored });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Purchase Routes ---
app.get('/api/purchases', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const purchases = await Purchase.find(query).sort({ date: -1 });
        res.json({ success: true, data: purchases });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/purchases', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.id) {
            const updated = await Purchase.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newPurchase = new Purchase(payload);
            await newPurchase.save();
            res.status(201).json({ success: true, data: newPurchase });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/purchases/:id', async (req, res) => {
    try {
        await Purchase.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Stock Journal Routes (kept separate from purchase and invoice records) ---
app.get('/api/stock-journal', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const records = await StockJournal.find(query).sort({ date: -1, createdAt: -1 });
        res.json({ success: true, data: records });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/stock-journal', async (req, res) => {
    try {
        const payload = req.body;
        if (!payload.id || !['IN', 'OUT'].includes(payload.type) || !payload.itemId || !payload.date || !(Number(payload.qty) > 0)) {
            return res.status(400).json({ success: false, message: 'A valid id, type, item, date, and positive quantity are required.' });
        }
        const record = await StockJournal.findOneAndUpdate(
            { id: payload.id, ...(req.query.user ? { createdBy: req.query.user } : {}) },
            payload,
            { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
        );
        res.status(200).json({ success: true, data: record });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/stock-journal/:id', async (req, res) => {
    try {
        const id = decodeURIComponent(req.params.id);
        const query = { id, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const deleted = await StockJournal.findOneAndUpdate(
            query,
            { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } },
            { new: true, strict: false }
        );
        if (!deleted) return res.status(404).json({ success: false, message: 'Stock journal record not found.' });
        res.json({ success: true, data: deleted });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Credit/Debit Note Routes ---
app.get('/api/credit-debit-notes', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const notes = await CreditDebitNote.find(query).sort({ date: -1 });
        res.json({ success: true, data: notes });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/credit-debit-notes', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.id) {
            const updated = await CreditDebitNote.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newNote = new CreditDebitNote(payload);
            await newNote.save();
            res.status(201).json({ success: true, data: newNote });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/credit-debit-notes/:id', async (req, res) => {
    try {
        await CreditDebitNote.findOneAndDelete({ $or: [{ id: req.params.id }, { noteNo: req.params.id }, { note_no: req.params.id }] });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Bank Account Routes ---
app.get('/api/bank-accounts', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const accounts = await BankAccount.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: accounts });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/bank-accounts', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.id) {
            const updated = await BankAccount.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newAccount = new BankAccount(payload);
            await newAccount.save();
            res.status(201).json({ success: true, data: newAccount });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/bank-accounts/:id', async (req, res) => {
    try {
        await BankAccount.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Bank Transaction Routes ---
app.get('/api/bank-transactions', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const transactions = await BankTransaction.find(query).sort({ date: -1 });
        res.json({ success: true, data: transactions });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/bank-transactions', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.id) {
            const updated = await BankTransaction.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newTx = new BankTransaction(payload);
            await newTx.save();
            res.status(201).json({ success: true, data: newTx });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/bank-transactions/:id', async (req, res) => {
    try {
        await BankTransaction.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Journal Voucher Routes ---
app.get('/api/journal-vouchers', async (req, res) => {
    try {
        const query = { deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const vouchers = await JournalVoucher.find(query).sort({ date: -1 });
        res.json({ success: true, data: vouchers });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/journal-vouchers/recycle-bin', async (req, res) => {
    try {
        const query = { deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        const vouchers = await JournalVoucher.find(query).sort({ deletedAt: -1 });
        res.json({ success: true, data: vouchers });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/journal-vouchers', async (req, res) => {
    try {
        const payload = { ...req.body };
        const owner = req.query.user || payload.createdBy || 'System';
        payload.createdBy = owner;
        if (payload.id) {
            const voucherNo = payload.voucherNo || payload.voucher_no;
            const identityClauses = [{ id: payload.id }];
            if (voucherNo) identityClauses.push({ voucherNo }, { voucher_no: voucherNo });
            const identity = { $or: identityClauses };
            const deletedRecord = await JournalVoucher.findOne({
                ...identity,
                deletedAt: { $ne: null },
                createdBy: owner
            });
            if (deletedRecord) {
                return res.status(409).json({ success: false, message: 'This voucher was deleted and cannot be saved again.' });
            }
            const updated = await JournalVoucher.findOneAndUpdate({
                id: payload.id,
                deletedAt: null,
                createdBy: owner
            }, { $set: payload }, { new: true, upsert: true, setDefaultsOnInsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newVoucher = new JournalVoucher({ ...payload, deletedAt: null });
            await newVoucher.save();
            res.status(201).json({ success: true, data: newVoucher });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/journal-vouchers/:id', async (req, res) => {
    try {
        const voucherId = decodeURIComponent(req.params.id);
        const identity = {
            $or: [
                { id: voucherId },
                { voucherNo: voucherId },
                { voucher_no: voucherId }
            ]
        };
        const query = { ...identity, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;

        const deleted = await JournalVoucher.findOneAndUpdate(
            query,
            { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } },
            { new: true }
        );
        if (deleted) return res.json({ success: true, data: deleted });

        const alreadyDeletedQuery = { ...identity, deletedAt: { $ne: null } };
        if (req.query.user) alreadyDeletedQuery.createdBy = req.query.user;
        const alreadyDeleted = await JournalVoucher.exists(alreadyDeletedQuery);
        if (alreadyDeleted) return res.json({ success: true, alreadyDeleted: true });

        return res.status(404).json({ success: false, message: 'Journal voucher not found.' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Scrap Routes ---
app.get('/api/scraps', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const scraps = await Scrap.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: scraps });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/scraps', async (req, res) => {
    try {
        const payload = req.body;
        // Use upsert to create or update based on a unique 'id'
        const updated = await Scrap.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
        res.status(200).json({ success: true, data: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/scraps/:id', async (req, res) => {
    try {
        await Scrap.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Production Routes ---
// This is read-only for the scrap page's stock calculation
app.get('/api/production', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const productions = await Production.find(query).sort({ date: -1 });
        res.json({ success: true, data: productions });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/production', async (req, res) => {
    try {
        const payload = req.body;
        const updated = await Production.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
        res.status(200).json({ success: true, data: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/production/:id', async (req, res) => {
    try {
        await Production.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- BOM Routes ---
app.get('/api/boms', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const boms = await Bom.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: boms });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/boms', async (req, res) => {
    try {
        const payload = req.body;
        if (!payload.id) {
            return res.status(400).json({ success: false, message: 'BOM id is required.' });
        }
        const updated = await Bom.findOneAndUpdate(
            { id: payload.id },
            payload,
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );
        res.status(200).json({ success: true, data: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/boms/:id', async (req, res) => {
    try {
        await Bom.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Expense Routes ---
app.get('/api/expenses', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const expenses = await Expense.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: expenses });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/expenses', async (req, res) => {
    try {
        const payload = req.body;
        const lookupId = payload.expense_id || payload.id;
        if (lookupId) {
            const updated = await Expense.findOneAndUpdate({ $or: [{ id: lookupId }, { expense_id: lookupId }] }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newExpense = new Expense(payload);
            await newExpense.save();
            res.status(201).json({ success: true, data: newExpense });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/expenses/:id', async (req, res) => {
    try {
        await Expense.findOneAndDelete({ $or: [{ id: req.params.id }, { expense_id: req.params.id }] });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Employee Routes ---
app.get('/api/employees', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const employees = await Employee.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: employees });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/employees', async (req, res) => {
    try {
        const payload = req.body;
        if (payload.id) {
            const updated = await Employee.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newEmployee = new Employee(payload);
            await newEmployee.save();
            res.status(201).json({ success: true, data: newEmployee });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/employees/:id', async (req, res) => {
    try {
        await Employee.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Marketing Visit Routes ---
app.get('/api/marketing-visits', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        if (req.query.startDate || req.query.endDate) {
            query.visitDate = {};
            if (req.query.startDate) query.visitDate.$gte = req.query.startDate;
            if (req.query.endDate) query.visitDate.$lte = req.query.endDate;
        }
        const visits = await MarketingVisit.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: visits });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/marketing-visits', async (req, res) => {
    try {
        const payload = req.body;
        if (!payload.createdBy && req.query.user) {
            payload.createdBy = req.query.user;
        }
        const updated = await MarketingVisit.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
        res.status(200).json({ success: true, data: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/marketing-visits/:id', async (req, res) => {
    try {
        await MarketingVisit.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// --- Follow-ups ---
const followUpSchema = new mongoose.Schema({ id: { type: String, required: true, unique: true } }, { strict: false, timestamps: true });
const FollowUp = mongoose.model('FollowUp', followUpSchema);

app.get('/api/follow-ups', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const followUps = await FollowUp.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: followUps });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/follow-ups', async (req, res) => {
    try {
        const payload = req.body;
        if (!payload.createdBy && req.query.user) payload.createdBy = req.query.user;
        const updated = await FollowUp.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true });
        res.status(200).json({ success: true, data: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/follow-ups/:id', async (req, res) => {
    try {
        await FollowUp.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});


// --- CRM Phase 1 Routes ---
function crmRoutes(app, Model, basePath) {
    app.get(basePath, async (req, res) => {
        try {
            const query = req.query.user ? { createdBy: req.query.user } : {};
            const data = await Model.find(query).sort({ createdAt: -1 });
            res.json({ success: true, data });
        } catch (err) { res.status(500).json({ success: false, message: err.message }); }
    });
    app.post(basePath, async (req, res) => {
        try {
            const payload = { ...req.body };
            if (!payload.createdBy && req.query.user) payload.createdBy = req.query.user;
            if (!payload.id) payload.id = `${basePath.replace('/api/', '').replace(/-/g, '_')}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const data = await Model.findOneAndUpdate({ id: payload.id }, payload, { new: true, upsert: true, setDefaultsOnInsert: true });
            res.status(200).json({ success: true, data });
        } catch (err) { res.status(400).json({ success: false, message: err.message }); }
    });
    app.delete(`${basePath}/:id`, async (req, res) => {
        try { await Model.findOneAndDelete({ id: req.params.id }); res.json({ success: true }); }
        catch (err) { res.status(500).json({ success: false, message: err.message }); }
    });
}
crmRoutes(app, CrmContact, '/api/crm-contacts');
crmRoutes(app, CrmPlant, '/api/crm-plants');
crmRoutes(app, CrmActivity, '/api/crm-activities');
crmRoutes(app, CrmDocument, '/api/crm-documents');
crmRoutes(app, CrmEnquiry, '/api/crm-enquiries');
crmRoutes(app, CrmTechnicalReview, '/api/crm-technical-reviews');
crmRoutes(app, CrmNegotiation, '/api/crm-negotiations');
registerPermissionRoutes(app, {
    getConfiguredAdminUsers,
    verifyAdminPassword: verifyPermissionAdminPassword,
    requestDeveloperOtp: requestPermissionManagerDeveloperOtp,
    verifyDeveloperOtp: verifyPermissionManagerDeveloperOtp,
    googleScriptTargetUrl: GOOGLE_SCRIPT_TARGET_URL,
    CustomPage,
    permissionGuards
});
registerCrmV2(app, { Customer, Supplier, CrmContact, CrmPlant, CrmEnquiry, Invoice, Purchase, FollowUp, Quotation });
registerNancyRoutes(app, { Customer, Invoice, Item, Supplier, Purchase, CreditDebitNote, Scrap, Production, AdvancePayment });

app.get('/api/crm/customer/:id/360', async (req, res) => {
    try {
        const id = req.params.id;
        const customer = await Customer.findOne({ id });
        if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
        const [contacts, plants, activities, documents, followUps] = await Promise.all([
            CrmContact.find({ customerId: id }).sort({ createdAt: -1 }),
            CrmPlant.find({ customerId: id }).sort({ createdAt: -1 }),
            CrmActivity.find({ customerId: id }).sort({ activityDate: -1, createdAt: -1 }).limit(50),
            CrmDocument.find({ customerId: id }).select('-fileData').sort({ createdAt: -1 }),
            FollowUp.find({ partyType: 'Customer', partyId: id }).sort({ date: 1 }).limit(20)
        ]);
        res.json({ success: true, data: { customer, contacts, plants, activities, documents, followUps } });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Integrated Customer 360 Business Timeline ---
// This read-only aggregation connects the existing transaction modules to the CRM customer.
app.get('/api/crm/customer/:id/business-360', async (req, res) => {
    try {
        const id = req.params.id;
        const customer = await Customer.findOne({ id }).lean();
        if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

        const customerName = String(customer.name || '').trim();
        const nameRegex = customerName ? new RegExp('^' + customerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') : null;

        const nameOrId = [];
        if (id) {
            nameOrId.push({ customerId: id });
            nameOrId.push({ partyId: id });
        }
        if (nameRegex) {
            nameOrId.push({ customerName: nameRegex });
            nameOrId.push({ custName: nameRegex });
        }

        const [quotations, invoices, notes, customRecords] = await Promise.all([
            nameRegex ? Quotation.find({ custName: nameRegex }).sort({ date: -1, createdAt: -1 }).lean() : [],
            Invoice.find(nameOrId.filter(x => x.customerId || x.customerName)).sort({ date: -1, createdAt: -1 }).lean(),
            nameRegex ? CreditDebitNote.find({ customerName: nameRegex }).sort({ date: -1, createdAt: -1 }).lean() : [],
            CustomRecord.find({}).sort({ createdAt: -1 }).limit(1000).lean()
        ]);

        // Generic custom records are used by configurable modules. Include only records
        // that clearly identify this customer; this keeps the CRM future-proof without
        // changing existing custom-module logic.
        const customerRecords = customRecords.filter(r => {
            const values = [r.customerId, r.partyId, r.customerName, r.partyName, r.custName, r.customer, r.companyName]
                .filter(v => v !== undefined && v !== null).map(String);
            return values.some(v => v === id || (customerName && v.toLowerCase() === customerName.toLowerCase()));
        });

        const money = v => Number(v || 0) || 0;
        const summary = {
            quotations: quotations.length,
            quotationValue: quotations.reduce((a, q) => a + money(q.grandTotal), 0),
            invoices: invoices.length,
            invoicedValue: invoices.reduce((a, i) => a + money(i.invoiceTotal ?? i.grandTotal), 0),
            paidValue: invoices.reduce((a, i) => a + money(i.amountPaid), 0),
            outstandingValue: invoices.reduce((a, i) => a + Math.max(0, money(i.invoiceTotal ?? i.grandTotal) - money(i.amountPaid)), 0),
            creditDebitNotes: notes.length,
            customTransactions: customerRecords.length
        };

        const timeline = [];
        quotations.forEach(q => timeline.push({
            date: q.date || q.createdAt, type: 'Quotation', icon: 'fa-file-invoice-dollar',
            reference: q.refNo || q.id || '-', status: q.status || 'Saved',
            amount: money(q.grandTotal), description: 'Quotation created / updated', sourceId: q.id || q.refNo
        }));
        invoices.forEach(i => {
            timeline.push({
                date: i.date || i.createdAt, type: 'Invoice', icon: 'fa-file-invoice',
                reference: i.invoiceNo || i.invoice_no || i.id || '-', status: i.status || 'UNPAID',
                amount: money(i.invoiceTotal ?? i.grandTotal), paid: money(i.amountPaid),
                description: 'Customer invoice', sourceId: i.id || i.invoiceNo
            });
            if (money(i.amountPaid) > 0) timeline.push({
                date: i.updatedAt || i.date || i.createdAt, type: 'Payment', icon: 'fa-money-bill-wave',
                reference: i.invoiceNo || i.invoice_no || '-', status: 'RECEIVED', amount: money(i.amountPaid),
                description: 'Payment recorded against invoice', sourceId: i.id || i.invoiceNo
            });
        });
        notes.forEach(n => timeline.push({
            date: n.date || n.createdAt, type: n.type === 'CREDIT' ? 'Credit Note' : 'Debit Note',
            icon: n.type === 'CREDIT' ? 'fa-file-circle-minus' : 'fa-file-circle-plus', reference: n.noteNo || '-',
            status: n.status || 'ACTIVE', amount: money(n.totalAmount), description: n.reason || 'Credit / Debit note', sourceId: n.id || n.noteNo
        }));
        customerRecords.forEach(r => timeline.push({
            date: r.date || r.enquiryDate || r.createdAt, type: r.moduleName || 'Business Record', icon: 'fa-link',
            reference: r.refNo || r.enquiryNo || r.orderNo || r.poNo || r.id || r._id || '-',
            status: r.status || 'Recorded', amount: money(r.grandTotal ?? r.totalAmount ?? r.amount),
            description: r.subject || r.description || r.enquiryType || 'Linked business record', sourceId: r._id
        }));

        timeline.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
        res.json({ success: true, data: { customer, summary, quotations, invoices, notes, customRecords: customerRecords, timeline } });
    } catch (err) {
        console.error('Business 360 error:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});


app.get('/api/crm/enquiry/:id/workflow', async (req, res) => {
    try {
        const enquiry = await CrmEnquiry.findOne({ id: req.params.id }).lean();
        if (!enquiry) return res.status(404).json({ success: false, message: 'Enquiry not found' });
        // A quotation can be linked using either the stable Enquiry ID or the human-facing Enquiry No.
        // Support both so older quotations and manually-created quotations remain connected.
        const enquiryId = String(enquiry.id || req.params.id || '').trim();
        const enquiryNo = String(enquiry.enquiryNo || '').trim();
        const quotationOr = [];
        if (enquiryId) {
            quotationOr.push({ enquiryId });
            quotationOr.push({ enquiryID: enquiryId });
        }
        if (enquiryNo) {
            const noRegex = new RegExp('^' + enquiryNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
            quotationOr.push({ enquiryNo: noRegex });
            quotationOr.push({ enquiryNO: noRegex });
        }
        const quotationQuery = quotationOr.length ? { $or: quotationOr } : { _id: null };
        const [reviews, negotiations, quotations] = await Promise.all([
            CrmTechnicalReview.find({ enquiryId: req.params.id }).sort({ createdAt: -1 }).lean(),
            CrmNegotiation.find({ enquiryId: req.params.id }).sort({ negotiationDate: -1, createdAt: -1 }).lean(),
            Quotation.find(quotationQuery).sort({ date: -1, createdAt: -1 }).lean()
        ]);
        const invoiceQuery = { $or: [{ enquiryId: req.params.id }, { enquiryNo: enquiry.enquiryNo }] };
        const invoices = await Invoice.find(invoiceQuery).sort({ date: -1, createdAt: -1 }).lean();
        res.json({ success: true, data: { enquiry, reviews, negotiations, quotations, invoices } });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Custom Field Routes ---
app.get('/api/custom-fields', async (req, res) => {
    try {
        const query = req.query.user ? { createdBy: req.query.user } : {};
        const fields = await CustomField.find(query).sort({ moduleName: 1, order: 1 });
        res.json({ success: true, data: fields });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/custom-fields', async (req, res) => {
    try {
        const payload = req.body;
        // Inject user ownership
        if (!payload.createdBy && req.query.user) {
            payload.createdBy = req.query.user;
        }
        if (payload._id) {
            const updated = await CustomField.findByIdAndUpdate(payload._id, payload, { new: true, strict: false });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newField = new CustomField(payload);
            if (payload.createdBy) newField.set('createdBy', payload.createdBy, { strict: false });
            await newField.save();
            res.status(201).json({ success: true, data: newField });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/custom-fields/:id', async (req, res) => {
    try {
        await CustomField.findByIdAndDelete(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/custom-fields/reorder', async (req, res) => {
    try {
        const updates = req.body; // Expecting array of [{_id, order}]
        const bulkOps = updates.map(update => ({
            updateOne: {
                filter: { _id: update._id },
                update: { $set: { order: update.order } }
            }
        }));
        await CustomField.bulkWrite(bulkOps);
        res.json({ success: true, message: 'Order updated successfully.' });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// --- Generic Custom Records Routes (For entirely new UI Pages) ---
app.get('/api/custom-records/:module', async (req, res) => {
    try {
        const query = {
            moduleName: req.params.module,
            deletedAt: null
        };
        if (req.query.user) query.createdBy = req.query.user;
        const records = await CustomRecord.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: records });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/custom-records', async (req, res) => {
    try {
        const payload = req.body;
        if (!payload.createdBy && req.query.user) {
            payload.createdBy = req.query.user;
        }
        if (payload._id) {
            const updated = await CustomRecord.findByIdAndUpdate(payload._id, payload, { new: true, upsert: true, strict: false });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newRecord = new CustomRecord(payload);
            if (payload.createdBy) newRecord.set('createdBy', payload.createdBy, { strict: false });
            await newRecord.save();
            res.status(201).json({ success: true, data: newRecord });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/custom-records/:id', async (req, res) => {
    try {
        const query = { _id: req.params.id, deletedAt: null };
        if (req.query.user) query.createdBy = req.query.user;
        const updated = await CustomRecord.findOneAndUpdate(
            query,
            { $set: { deletedAt: new Date(), deletedBy: req.query.user || 'System' } },
            { new: true, strict: false }
        );
        if (!updated) return res.status(404).json({ success: false, message: 'Record not found.' });
        res.json({ success: true, data: updated });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/custom-records/:module/recycle-bin', async (req, res) => {
    try {
        const query = { moduleName: req.params.module, deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        const records = await CustomRecord.find(query).sort({ deletedAt: -1 });
        res.json({ success: true, data: records });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/custom-records/:id/restore', async (req, res) => {
    try {
        const query = { _id: req.params.id, deletedAt: { $ne: null } };
        if (req.query.user) query.createdBy = req.query.user;
        const restored = await CustomRecord.findOneAndUpdate(
            query,
            { $set: { deletedAt: null, deletedBy: null, updatedAt: new Date() } },
            { new: true, strict: false }
        );
        if (!restored) return res.status(404).json({ success: false, message: 'Deleted record not found.' });
        res.json({ success: true, data: restored });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Backup Restore Route ---
app.post('/api/restore', async (req, res) => {
    try {
        const backupData = req.body;

        const restoreCollection = async (Model, dataStr, idField = 'id') => {
            if (!dataStr) return;
            try {
                const records = typeof dataStr === 'string' ? JSON.parse(dataStr) : dataStr;
                for (const record of records) {
                    const query = {};
                    if (idField === 'invoiceNo') {
                        query.invoiceNo = record.invoiceNo || record.invoice_no;
                        if (record.createdBy) query.createdBy = record.createdBy;
                    }
                    else if (idField === 'noteNo') query['noteNo'] = record.noteNo || record.note_no;
                    else if (idField === 'voucher_no') query['voucher_no'] = record.voucher_no || record.voucherNo;
                    else query[idField] = record[idField] || record._id;

                    if (Object.values(query)[0]) {
                        await Model.findOneAndUpdate(query, record, { new: true, upsert: true });
                    } else {
                        await new Model(record).save();
                    }
                }
            } catch (e) { console.error("Error restoring collection", e); }
        };

        await restoreCollection(Customer, backupData['customers']);
        await restoreCollection(Quotation, backupData['quotations']);
        await restoreCollection(Invoice, backupData['invoices'], 'invoiceNo');
        await restoreCollection(Item, backupData['items']);
        await restoreCollection(Supplier, backupData['suppliers']);
        await restoreCollection(Purchase, backupData['purchases']);
        await restoreCollection(Expense, backupData['expenses']);
        await restoreCollection(CreditDebitNote, backupData['credit_debit_notes'], 'noteNo');
        await restoreCollection(BankAccount, backupData['bank-accounts']);
        await restoreCollection(BankTransaction, backupData['bank-transactions']);
        await restoreCollection(JournalVoucher, backupData['journal-vouchers'], 'voucher_no');
        await restoreCollection(CustomField, backupData['CUSTOM_FIELDS'], '_id');
        await restoreCollection(Medicine, backupData['medicines']);
        await restoreCollection(MedPayment, backupData['med_payments']);
        await restoreCollection(MedPurchaseInvoice, backupData['med_purchase_invoices']);
        await restoreCollection(FollowUp, backupData['follow_ups']);

        for (const key of Object.keys(backupData)) {
            if (key.startsWith('CUSTOM_RECORDS_')) await restoreCollection(CustomRecord, backupData[key], '_id');
        }

        res.json({ success: true, message: 'Cloud database restored successfully!' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- Chatter Routes ---

// In-memory store for online heartbeats, separated by tenant
const activeChatterUsers = {};

// 1. Handle Online Heartbeat (Accepts Cross-Tenant)
app.post('/api/chatter/online', (req, res) => {
    const { user, tenant } = req.body;
    const actualTenant = req.query.tenant || tenant; // Allow explicit query override

    if (!activeChatterUsers[actualTenant]) activeChatterUsers[actualTenant] = {};
    activeChatterUsers[actualTenant][user] = Date.now();

    res.json({ success: true });
});

// 2. Retrieve Online Users (Merges the Developer globally)
app.get('/api/chatter/online', (req, res) => {
    const reqTenant = req.query.tenant;
    const now = Date.now();
    const online = [];

    // 1. Check local admins in their own workspace
    if (activeChatterUsers[reqTenant]) {
        for (const [user, lastSeen] of Object.entries(activeChatterUsers[reqTenant])) {
            if (now - lastSeen < 25000) online.push(user); // Active in last 25 seconds
        }
    }

    // 2. ALWAYS push 'DEVELOPER' to the Admins if the Developer is active in their workspace
    if (reqTenant !== '7908040851' && activeChatterUsers['7908040851']) {
        const devWorkspaceUsers = Object.values(activeChatterUsers['7908040851']);
        const isDevOnline = devWorkspaceUsers.some(lastSeen => (now - lastSeen) < 25000);

        if (isDevOnline && !online.includes('DEVELOPER')) {
            online.push('DEVELOPER');
        }
    }

    res.json({ success: true, online });
});


let typingUsers = {};

app.post('/api/chatter/typing', (req, res) => {
    const { user, isTyping, tenant } = req.body;
    if (user) {
        const key = tenant ? `${tenant}_${user}` : user;
        if (isTyping) typingUsers[key] = Date.now();
        else delete typingUsers[key];
    }
    res.json({ success: true });
});

app.get('/api/chatter/typing', (req, res) => {
    const tenant = req.query.tenant || '';
    const now = Date.now();
    const activeUsers = [];
    for (let u in typingUsers) {
        if (now - typingUsers[u] > 10000) {
            delete typingUsers[u]; // 10s expiry
        } else {
            if (tenant) {
                if (u.startsWith(tenant + '_')) {
                    activeUsers.push(u.replace(tenant + '_', ''));
                }
            } else {
                activeUsers.push(u);
            }
        }
    }
    res.json({ success: true, typing: activeUsers });
});

app.get('/api/chatter', async (req, res) => {
    try {
        const query = req.query.tenant ? { tenant: req.query.tenant } : {};
        const messages = await Message.find(query).sort({ createdAt: 1 }); // Sort chronologically
        res.json({ success: true, data: messages });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/chatter', async (req, res) => {
    try {
        const Message = mongoose.model('Message');
        const payload = req.body;

        // 1. Force target tenant if crossing environments
        const isCrossTenant = req.query.tenant === '7908040851' || (payload && payload.sender === 'DEVELOPER');
        if (isCrossTenant && req.query.tenant) {
            payload.tenant = req.query.tenant;
        }

        const existing = await Message.findOne({ id: payload.id });
        let savedMsg;
        if (existing) {
            savedMsg = await Message.findOneAndUpdate({ id: payload.id }, payload, { new: true });
        } else {
            const newMsg = new Message(payload);
            await newMsg.save();
            savedMsg = newMsg;
        }

        // 2. Auto-Sync Linked Messages (For Edits and Read Receipts across cross-tenant clones)
        if (payload.linkedId) {
            const syncData = { text: payload.text, isEdited: payload.isEdited, readBy: payload.readBy, reactions: payload.reactions, attachment: payload.attachment, attachmentName: payload.attachmentName };
            await Message.findOneAndUpdate({ id: payload.linkedId }, { $set: syncData });
        }

        res.status(existing ? 200 : 201).json({ success: true, data: savedMsg });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/chatter/:id', async (req, res) => {
    try {
        const deleted = await Message.findOneAndDelete({ id: req.params.id });
        // Auto-delete linked message across tenants
        if (deleted && deleted.linkedId) {
            await Message.findOneAndDelete({ id: deleted.linkedId });
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/chatter-groups', async (req, res) => {
    try {
        const query = req.query.tenant ? { tenant: req.query.tenant } : {};
        const groups = await ChatterGroup.find(query).sort({ createdAt: -1 });
        res.json({ success: true, data: groups });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/chatter-groups', async (req, res) => {
    try {
        const payload = req.body;
        const existing = await ChatterGroup.findOne({ id: payload.id });
        if (existing) {
            const updated = await ChatterGroup.findOneAndUpdate({ id: payload.id }, payload, { new: true });
            res.status(200).json({ success: true, data: updated });
        } else {
            const newGroup = new ChatterGroup(payload);
            await newGroup.save();
            res.status(201).json({ success: true, data: newGroup });
        }
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

app.delete('/api/chatter-groups/:id', async (req, res) => {
    try {
        await ChatterGroup.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- System Info & Security Fingerprinting ---
// Replaces Electron's os.cpus(), os.networkInterfaces() and MAC address tracking
app.post('/api/system-info', (req, res) => {
    // 1. IP Address
    const clientIp = req.ip || req.socket.remoteAddress;

    // 2. User-Agent (Browser, OS, and Device details)
    const userAgent = req.headers['user-agent'] || 'Unknown Browser';

    // 3. Client-side details sent from the frontend (Screen size, Timezone, Language)
    const { screenWidth, screenHeight, timeZone, language } = req.body;

    // Create a unique fingerprint string
    const rawFingerprint = `${clientIp}-${userAgent}-${screenWidth}x${screenHeight}-${timeZone}-${language}`;

    // Optional: Hash the fingerprint for a clean ID
    const fingerprintId = require('crypto').createHash('sha256').update(rawFingerprint).digest('hex').substring(0, 16);

    res.json({
        success: true,
        data: {
            fingerprintId,
            ip: clientIp,
            userAgent,
            resolution: screenWidth && screenHeight ? `${screenWidth}x${screenHeight}` : 'Unknown',
            timeZone: timeZone || 'Unknown',
            language: language || 'Unknown'
        }
    });
});

// --- Web Authentication & OTP (Replaces Electron IPC) ---
app.post('/api/auth/login', (req, res) => {
    const { username } = req.body;
    const clientIp = req.ip || req.socket.remoteAddress;

    // Log to console or future DB collection
    console.log(`[AUTH] User '${username}' logged in from IP: ${clientIp}`);
    res.json({ success: true, message: "Login tracked" });
});

app.post('/api/auth/nancy-session', async (req, res) => {
    const username = String(req.body && req.body.username || '').trim();
    const password = String(req.body && req.body.password || '');
    const otp = String(req.body && req.body.otp || '');
    const authSecret = process.env.NANCY_AUTH_SECRET;

    if (!authSecret || authSecret.length < 32) {
        return res.status(503).json({ error: 'Nancy authentication is not configured on the server.' });
    }
    if (!username || !password || username.length > 200) {
        return res.status(401).json({ error: 'Nancy sign-in could not be verified.' });
    }

    try {
        const creds = await AdminCreds.findOne({ id: 'global_creds' }).select('adminUsers adminPass').lean();
        const users = creds && Array.isArray(creds.adminUsers) ? creds.adminUsers : [];
        const account = users.find(user => String(user.username || '').trim() === username);
        if (!account || account.active === false || account.isActive === false) {
            return res.status(401).json({ error: 'Nancy sign-in could not be verified.' });
        }

        const expectedPassword = String(account.password || creds.adminPass || '');
        if (!expectedPassword || password !== expectedPassword) {
            return res.status(401).json({ error: 'Nancy sign-in could not be verified.' });
        }

        const totpSecret = String(account.totpSecret || '').trim();
        const requiresTotp = !!(totpSecret || account.authenticatorEnabled || account.twoFactorEnabled || account.is2FA);
        if (requiresTotp && !totpSecret) {
            return res.status(503).json({ error: 'Save this user’s 2FA setup on the server before using Nancy.' });
        }
        if (totpSecret && !verifyTotp(totpSecret, otp)) {
            return res.status(401).json({ error: 'Nancy sign-in could not be verified.' });
        }

        const token = createNancySession(username, authSecret);
        const secureFlag = req.secure ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/api/nancy; Max-Age=${SESSION_SECONDS}${secureFlag}`);
        res.json({ success: true });
    } catch (error) {
        console.error('Nancy session issuance failed:', error.message);
        res.status(503).json({ error: 'Nancy sign-in is temporarily unavailable.' });
    }
});

app.post('/api/auth/nancy-logout', (req, res) => {
    const secureFlag = req.secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/api/nancy; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secureFlag}`);
    res.json({ success: true });
});

// --- Secure OTP Nodemailer Transporter ---
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_APP_PASSWORD
    }
});

// In-memory store for active OTPs (Use Redis or MongoDB if you scale to multiple servers)
const otpStore = new Map();

// Developer login credentials and OTPs stay in the backend process. Configure
// DEV_LOGIN_USERNAME, DEV_LOGIN_PASSWORD, and either DEV_LOGIN_TOTP_SECRET or
// DEVELOPER_EMAIL in the server environment.
const developerLoginChallenges = new Map();
const developerLoginRate = new Map();
const developerLoginResendRate = new Map();
const developerLoginFailures = new Map();

function developerLoginIp(req) {
    return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function safeStringEqual(left, right) {
    const a = Buffer.from(String(left || ''));
    const b = Buffer.from(String(right || ''));
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/auth/developer/identify', (req, res) => {
    const configuredUsername = process.env.DEV_LOGIN_USERNAME;
    if (!configuredUsername) return res.json({ isDeveloper: false });
    const username = String(req.body?.username || '').trim();
    res.json({ isDeveloper: safeStringEqual(username, configuredUsername) });
});

async function sendDeveloperLoginOtp(challengeId, challenge, req) {
    const developerEmail = String(process.env.DEVELOPER_EMAIL || '').trim();
    if (!developerEmail || !process.env.EMAIL_USER || !process.env.EMAIL_APP_PASSWORD) {
        return { success: false, status: 503, message: 'Developer email verification is not configured on the server.' };
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const clientIp = developerLoginIp(req);
    try {
        await transporter.sendMail({
            from: `"Security Alert" <${process.env.EMAIL_USER}>`,
            to: developerEmail,
            subject: 'Developer Login Verification',
            text: `Your developer login code is ${otp}. It expires in 10 minutes.\n\nRequest IP: ${clientIp}`
        });
        challenge.method = 'email';
        challenge.otp = otp;
        challenge.expires = Date.now() + 10 * 60 * 1000;
        challenge.attempts = 0;
        developerLoginChallenges.set(challengeId, challenge);
        return { success: true, challengeId, method: 'email', targetEmail: 'Developer Email', expiresIn: 600 };
    } catch (error) {
        console.error('[Developer Login] Failed to send verification email:', error.message);
        return { success: false, status: 503, message: 'Could not send developer verification email.' };
    }
}

app.post('/api/auth/developer/request', async (req, res) => {
    const configuredUsername = process.env.DEV_LOGIN_USERNAME;
    const configuredPassword = process.env.DEV_LOGIN_PASSWORD;
    if (!configuredUsername || !configuredPassword) {
        return res.status(503).json({ success: false, message: 'Developer login is not configured on the server.' });
    }

    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const ip = developerLoginIp(req);
    let failures = developerLoginFailures.get(ip);
    if (!failures || Date.now() >= failures.resetAt) {
        failures = { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
    }
    if (failures.count >= 5) {
        developerLoginFailures.set(ip, failures);
        return res.status(429).json({ success: false, message: 'Too many sign-in attempts. Try again in 15 minutes.' });
    }
    if (username.length > 200 || password.length > 1024) {
        failures.count += 1;
        developerLoginFailures.set(ip, failures);
        return res.status(401).json({ success: false, message: 'Invalid username or password.' });
    }
    if (!safeStringEqual(username, configuredUsername) || !safeStringEqual(password, configuredPassword)) {
        failures.count += 1;
        developerLoginFailures.set(ip, failures);
        return res.status(401).json({ success: false, message: 'Invalid username or password.' });
    }
    developerLoginFailures.delete(ip);

    const previousRequest = developerLoginRate.get(ip) || 0;
    if (Date.now() - previousRequest < 60 * 1000) {
        return res.status(429).json({ success: false, message: 'Please wait one minute before requesting another developer code.' });
    }
    developerLoginRate.set(ip, Date.now());
    developerLoginResendRate.set(ip, Date.now());

    const challengeId = crypto.randomBytes(24).toString('hex');
    const totpSecret = String(process.env.DEV_LOGIN_TOTP_SECRET || '').trim();
    if (totpSecret) {
        developerLoginChallenges.set(challengeId, {
            ip, method: 'totp', expires: Date.now() + 10 * 60 * 1000, attempts: 0
        });
        return res.json({ success: true, challengeId, method: 'totp', expiresIn: 600 });
    }

    const result = await sendDeveloperLoginOtp(challengeId, { ip }, req);
    return res.status(result.success ? 200 : (result.status || 503)).json(result);
});

app.post('/api/auth/developer/resend', async (req, res) => {
    const challengeId = String(req.body?.challengeId || '');
    const challenge = developerLoginChallenges.get(challengeId);
    const ip = developerLoginIp(req);
    if (!challenge || challenge.method !== 'email' || challenge.ip !== ip || Date.now() > challenge.expires) {
        developerLoginChallenges.delete(challengeId);
        return res.status(400).json({ success: false, message: 'Developer verification request is invalid or expired.' });
    }
    const previousRequest = developerLoginResendRate.get(ip) || 0;
    if (Date.now() - previousRequest < 60 * 1000) {
        return res.status(429).json({ success: false, message: 'Please wait before requesting another developer code.' });
    }
    developerLoginResendRate.set(ip, Date.now());
    const result = await sendDeveloperLoginOtp(challengeId, challenge, req);
    return res.status(result.success ? 200 : (result.status || 503)).json(result);
});

app.post('/api/auth/developer/verify', (req, res) => {
    const challengeId = String(req.body?.challengeId || '');
    const otp = String(req.body?.otp || '');
    if (!/^[a-f0-9]{48}$/.test(challengeId) || !/^\d{6}$/.test(otp)) {
        return res.status(400).json({ success: false, message: 'Invalid verification code.' });
    }
    const challenge = developerLoginChallenges.get(challengeId);
    const ip = developerLoginIp(req);
    if (!challenge || challenge.ip !== ip || Date.now() > challenge.expires) {
        developerLoginChallenges.delete(challengeId);
        return res.status(400).json({ success: false, message: 'Developer verification request is invalid or expired.' });
    }

    challenge.attempts += 1;
    const valid = challenge.method === 'totp'
        ? verifyTotp(process.env.DEV_LOGIN_TOTP_SECRET, otp)
        : safeStringEqual(challenge.otp, otp);
    if (!valid) {
        if (challenge.attempts >= 5) developerLoginChallenges.delete(challengeId);
        else developerLoginChallenges.set(challengeId, challenge);
        return res.status(400).json({ success: false, message: challenge.attempts >= 5 ? 'Too many incorrect codes. Start again.' : 'Invalid verification code.' });
    }

    developerLoginChallenges.delete(challengeId);
    res.json({ success: true, message: 'Developer verification successful.' });
});

app.post('/api/request-otp', async (req, res) => {
    const { action, email } = req.body;
    const clientIp = req.ip || req.socket.remoteAddress;

    if (!email) return res.status(400).json({ success: false, message: "Email is required." });

    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();

    // Store OTP securely with a 10-minute expiration
    otpStore.set(email, { otp, action, expires: Date.now() + 10 * 60 * 1000 });

    try {
        await transporter.sendMail({
            from: `"Security Alert" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: `🔐 Security Verification: ${action}`,
            text: `Your security verification OTP for the action "${action}" is: ${otp}\n\nRequest Source: IP ${clientIp}\n\nThis OTP is valid for 10 minutes.`
        });
        console.log(`[OTP] Sent OTP ${otp} to ${email} (Action: ${action}, IP: ${clientIp})`);
        res.json({ success: true, targetEmail: email, message: "OTP sent successfully to your email." });
    } catch (error) {
        console.error("[OTP] Error sending email:", error);
        res.status(500).json({ success: false, message: "Failed to send OTP email. Please check server configuration." });
    }
});

// Verify OTP Route
app.post('/api/verify-otp', (req, res) => {
    const { action, email, otp } = req.body;
    const record = otpStore.get(email);

    if (!record || record.action !== action) return res.status(400).json({ success: false, message: "Invalid or expired OTP request." });
    if (Date.now() > record.expires) {
        otpStore.delete(email);
        return res.status(400).json({ success: false, message: "OTP has expired. Please request a new one." });
    }
    if (record.otp === otp) {
        otpStore.delete(email); // Clear upon success
        return res.json({ success: true, message: "OTP verified successfully." });
    }
    res.status(400).json({ success: false, message: "Incorrect OTP." });
});

// --- Renewal OTP Routes ---
app.post('/api/request-renewal-otp', async (req, res) => {
    const { adminId, renewalCode, duration, amount, currentExpiry } = req.body;
    const clientIp = req.ip || req.socket.remoteAddress;

    // Hardcoded security check matching main.js
    if (adminId !== "NANCY@2012") {
        return res.status(400).json({ success: false, message: "Invalid Admin ID." });
    }

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    otpStore.set('RENEWAL_' + clientIp, { otp, duration, currentExpiry, expires: Date.now() + 10 * 60 * 1000 });

    try {
        await transporter.sendMail({
            from: `"Security Alert" <${process.env.EMAIL_USER}>`,
            to: process.env.DEVELOPER_EMAIL || 'nilrudragupta@gmail.com',
            subject: `🔐 Renewal OTP Request: ${renewalCode}`,
            text: `Admin Renewal Request Initiated.\n\nOTP: ${otp}\n\nRenewal Code: ${renewalCode}\nDuration: ${duration} days\nAmount: ${amount}\nIP: ${clientIp}\nCurrent Expiry: ${currentExpiry}\n\nThis OTP is valid for 10 minutes.`
        });
        res.json({ success: true, message: "Renewal OTP sent to Developer." });
    } catch (error) {
        res.status(500).json({ success: false, message: "Failed to send Renewal OTP email." });
    }
});

app.post('/api/verify-renewal-otp', (req, res) => {
    const { otp } = req.body;
    const clientIp = req.ip || req.socket.remoteAddress;
    const record = otpStore.get('RENEWAL_' + clientIp);

    if (!record) return res.status(400).json({ success: false, message: "Invalid or expired OTP request." });
    if (Date.now() > record.expires) {
        otpStore.delete('RENEWAL_' + clientIp);
        return res.status(400).json({ success: false, message: "OTP has expired. Please request a new one." });
    }
    if (record.otp === otp) {
        otpStore.delete('RENEWAL_' + clientIp); // Clear upon success

        let baseDate = new Date();
        if (record.currentExpiry) {
            const parsedExpiry = new Date(record.currentExpiry);
            if (!isNaN(parsedExpiry.getTime()) && parsedExpiry > baseDate) {
                baseDate = parsedExpiry;
            }
        }

        const newExpiryDate = new Date(baseDate);
        newExpiryDate.setDate(newExpiryDate.getDate() + parseInt(record.duration || 370));

        return res.json({ success: true, newExpiry: newExpiryDate.toISOString(), message: "License Renewed Successfully!" });
    }
    res.status(400).json({ success: false, message: "Incorrect OTP." });
});

// --- IMAP Email Routes ---
app.get('/api/emails/inbox', async (req, res) => {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_APP_PASSWORD) {
        return res.status(400).json({ success: false, error: "Server email configuration is missing." });
    }

    const client = new ImapFlow({
        host: process.env.IMAP_HOST || 'imap.gmail.com',
        port: parseInt(process.env.IMAP_PORT) || 993,
        secure: (parseInt(process.env.IMAP_PORT) || 993) === 993,
        auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD },
        logger: false
    });

    try {
        await client.connect();
        let lock = await client.getMailboxLock('INBOX');
        const emails = [];

        try {
            const exists = client.mailbox.exists;
            if (exists > 0) {
                const startSeq = Math.max(1, exists - 14); // Fetch the last 15 emails
                for await (let message of client.fetch(`${startSeq}:*`, { source: true, flags: true, uid: true })) {
                    const parsed = await simpleParser(message.source);

                    const emailAttachments = [];
                    if (parsed.attachments && parsed.attachments.length > 0) {
                        parsed.attachments.forEach(att => {
                            emailAttachments.push({
                                filename: att.filename || 'Unknown_File',
                                contentType: att.contentType || 'application/octet-stream',
                                size: att.size || 0,
                                content: att.content ? att.content.toString('base64') : null
                            });
                        });
                    }

                    emails.unshift({
                        id: message.seq,
                        uid: message.uid,
                        isUnread: !message.flags.has('\\Seen'),
                        subject: parsed.subject,
                        from: parsed.from ? parsed.from.text : 'Unknown',
                        fromAddress: parsed.from && parsed.from.value.length > 0 ? parsed.from.value[0].address : '',
                        to: parsed.to ? parsed.to.text : 'Me',
                        date: parsed.date,
                        html: parsed.html,
                        text: parsed.text,
                        attachments: emailAttachments
                    });
                }
            }
        } finally {
            lock.release();
        }
        await client.logout();
        res.json({ success: true, emails });
    } catch (error) {
        console.error("IMAP Fetch Error:", error);
        if (error.message && error.message.includes('AUTHENTICATIONFAILED')) {
            return res.status(401).json({ success: false, error: "Authentication failed. Check your server App Password." });
        }
        res.status(500).json({ success: false, error: "Failed to fetch Inbox: " + error.message });
    }
});

app.get('/api/emails/unread-count', async (req, res) => {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_APP_PASSWORD) return res.json({ success: false });

    const client = new ImapFlow({ host: process.env.IMAP_HOST || 'imap.gmail.com', port: 993, secure: true, auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD }, logger: false });
    try {
        await client.connect();
        let lock = await client.getMailboxLock('INBOX');
        let unread = 0;
        try { const list = await client.search({ seen: false }); unread = list ? list.length : 0; } finally { lock.release(); }
        await client.logout();
        res.json({ success: true, unread });
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post('/api/emails/mark-read', async (req, res) => {
    const { uid } = req.body;
    if (!uid || !process.env.EMAIL_USER) return res.json({ success: false });
    const client = new ImapFlow({ host: process.env.IMAP_HOST || 'imap.gmail.com', port: 993, secure: true, auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD }, logger: false });
    try {
        await client.connect(); let lock = await client.getMailboxLock('INBOX');
        try { await client.messageFlagsAdd({ uid: uid }, ['\\Seen'], { uid: true }); } finally { lock.release(); }
        await client.logout(); res.json({ success: true });
    } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});


// --- RISE AI Endpoint ---
// --- Start Server ---
app.listen(PORT, () => {
    console.log(`🚀 Server is running on http://localhost:${PORT}`);
});
