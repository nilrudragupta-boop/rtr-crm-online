/**
 * apiClient.js
 * Handles all communication between the Frontend and the Express Backend.
 */

const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.protocol === 'file:';
const API_BASE_URL = localStorage.getItem('backendApiUrl') || (isLocal
    ? 'http://localhost:5000/api'
    : window.location.origin + '/api'); // Dynamically point to the hosted origin

const apiClient = {
    // --- Helper for Multi-Tenant Auth ---
    _userSettingStorageKey: (key) => {
        const username = String(localStorage.getItem('currentUser') || 'System').trim().toLowerCase();
        return `${key}__user_${encodeURIComponent(username)}`;
    },

    getUserSetting: (key) => localStorage.getItem(apiClient._userSettingStorageKey(key)),

    setUserSetting: (key, value) => localStorage.setItem(apiClient._userSettingStorageKey(key), String(value ?? '')),

    removeUserSetting: (key) => localStorage.removeItem(apiClient._userSettingStorageKey(key)),

    _getAuthQuery: () => {
        const currentUser = localStorage.getItem('currentUser') || 'System';
        let userRole = 'User';
        try {
            const adminUsers = JSON.parse(localStorage.getItem('ADMIN_USERS')) || [];
            const userMatch = adminUsers.find(u => u.username === currentUser);
            if (userMatch) userRole = userMatch.role || 'User';
        } catch (e) { }
        return `?user=${encodeURIComponent(currentUser)}&role=${encodeURIComponent(userRole)}`;
    },

    // --- Authentication ---
    login: async (username, password) => {
        try {
            const response = await fetch(`${API_BASE_URL}/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password })
            });
            return await response.json();
        } catch (error) {
            console.error('Error during login:', error);
            return { success: false, message: error.message };
        }
    },

    // --- Settings ---
    getSettings: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/settings${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error('Error fetching settings:', error);
            return null;
        }
    },

    saveSettings: async (settingsData) => {
        try {
            const response = await fetch(`${API_BASE_URL}/settings${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                keepalive: true,
                body: JSON.stringify(settingsData)
            });
            return await response.json();
        } catch (error) {
            console.error('Error saving settings:', error);
            return { success: false, message: error.message };
        }
    },

    getQuickNotes: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/quick-notes${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            return await response.json();
        } catch (error) {
            console.error('Error fetching Quick Notes:', error);
            return null;
        }
    },

    saveQuickNotes: async (notes) => {
        try {
            const response = await fetch(`${API_BASE_URL}/quick-notes${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                keepalive: true,
                body: JSON.stringify({ notes })
            });
            if (!response.ok) return { success: false, message: `HTTP ${response.status}` };
            return await response.json();
        } catch (error) {
            console.error('Error saving Quick Notes:', error);
            return { success: false, message: error.message };
        }
    },

    getAdminCreds: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/admin-creds${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const result = await response.json();
            return result;
        } catch (error) {
            console.error('Error fetching admin creds:', error);
            return null;
        }
    },

    saveAdminCreds: async (creds) => {
        try {
            const response = await fetch(`${API_BASE_URL}/admin-creds${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(creds)
            });
            const result = await response.json();
            if (!response.ok || !result.success) {
                return { success: false, message: result.message || `HTTP ${response.status}` };
            }
            return result;
        } catch (error) {
            console.error('Error saving admin creds:', error);
            return { success: false, message: error.message };
        }
    },

    getLoginHistory: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/login-history${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error('Error fetching login history:', error);
            return null;
        }
    },

    // --- Customers ---
    getCustomers: async () => {
        try {
            const response = await fetch(
                `${API_BASE_URL}/customers${apiClient._getAuthQuery()}&_t=${Date.now()}`,
                { cache: 'no-store' }
            );
            if (!response.ok) return null;
            const result = await response.json();
            if (Array.isArray(result)) return result;
            if (result && result.data !== undefined) return result.data;
            return result;
        } catch (error) {
            console.error('Error fetching customers:', error);
            return null;
        }
    },

    saveCustomer: async (customerData) => {
        try {
            if (!customerData.createdBy) {
                customerData.createdBy = localStorage.getItem('currentUser') || 'System';
            }
            const response = await fetch(`${API_BASE_URL}/customers${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                keepalive: true,
                body: JSON.stringify(customerData)
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } catch (error) {
            console.error('Error saving customer:', error);
            return { success: false, message: error.message };
        }
    },
    deleteCustomer: (id) => apiClient._deleteCollection('customers', id),
    getDeletedCustomers: () => apiClient._getDeletedCollection('customers'),
    restoreCustomer: (id) => apiClient._restoreCollection('customers', id),

    // --- Quotations ---
    getQuotations: () => apiClient._getCollection('quotations'),
    saveQuotation: (data) => apiClient._saveCollection('quotations', data),
    deleteQuotation: (id) => apiClient._deleteCollection('quotations', id),

    // --- Advance Ledger and Order Sheets ---
    getAdvancePayments: () => apiClient._getCollection('advance-payments'),
    saveAdvancePayment: (data) => apiClient._saveCollection('advance-payments', data),
    deleteAdvancePayment: (id) => apiClient._deleteCollection('advance-payments', id),
    getAdvanceAudit: () => apiClient._getCollection('advance-audit'),
    saveAdvanceAuditEvent: (data) => apiClient._saveCollection('advance-audit', data),
    getOrderSheets: () => apiClient._getCollection('order-sheets'),
    saveOrderSheet: (data) => apiClient._saveCollection('order-sheets', data),
    deleteOrderSheet: (orderNo) => apiClient._deleteCollection('order-sheets', orderNo),

    // --- CRM Enquiry Workflow ---
    getCrmEnquiries: () => apiClient._getCollection('crm-enquiries'),
    saveCrmEnquiry: (data) => apiClient._saveCollection('crm-enquiries', data),
    deleteCrmEnquiry: (id) => apiClient._deleteCollection('crm-enquiries', id),
    getCrmTechnicalReviews: () => apiClient._getCollection('crm-technical-reviews'),
    saveCrmTechnicalReview: (data) => apiClient._saveCollection('crm-technical-reviews', data),
    deleteCrmTechnicalReview: (id) => apiClient._deleteCollection('crm-technical-reviews', id),
    getCrmNegotiations: () => apiClient._getCollection('crm-negotiations'),
    saveCrmNegotiation: (data) => apiClient._saveCollection('crm-negotiations', data),
    deleteCrmNegotiation: (id) => apiClient._deleteCollection('crm-negotiations', id),
    getCrmEnquiryWorkflow: async (id) => {
        try {
            const response = await fetch(`${API_BASE_URL}/crm/enquiry/${encodeURIComponent(id)}/workflow${apiClient._getAuthQuery().replace('?', '&')}`, { cache: 'no-store' });
            return await response.json();
        } catch (error) { return { success: false, message: error.message }; }
    },


    // --- Invoices ---
    getInvoices: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/invoices${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            if (Array.isArray(result)) return result;
            if (result && result.data !== undefined) return result.data;
            return result;
        } catch (error) {
            console.error('Error fetching invoices:', error);
            return null;
        }
    },

    getSales: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/sales-records${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            const sales = Array.isArray(result) ? result : result?.data;
            if (!Array.isArray(sales)) return null;
            return sales.map(invoice => {
                const customer = invoice.customer || {};
                const customerName = invoice.customerName || invoice.customer_name || customer.name || 'Walk-in Customer';
                const customerPhone = invoice.customerPhone || invoice.customer_phone || invoice.contact || customer.phone || customer.contact || customer.mobile || '';
                const customerGST = invoice.customerGST || invoice.customer_gst || invoice.gstin || invoice.gst_no || customer.gstin || customer.gst || '';
                const customerAddress = invoice.customerAddress || invoice.address || customer.address || customer.billingAddress || '';

                return {
                    ...invoice,
                    id: invoice.id || invoice._id || invoice.invoiceNo || invoice.invoice_no || Date.now().toString(),
                    invoiceNo: invoice.invoiceNo || invoice.invoice_no || invoice.id || '',
                    invoice_no: invoice.invoice_no || invoice.invoiceNo || invoice.id || '',
                    invoiceDate: invoice.invoiceDate || invoice.invoice_date || invoice.date || '',
                    invoice_date: invoice.invoice_date || invoice.invoiceDate || invoice.date || '',
                    customer: customer,
                    customerName,
                    customer_name: customerName,
                    customerPhone,
                    customer_phone: customerPhone,
                    customerGST,
                    customer_gst: customerGST,
                    customerAddress,
                    address: customerAddress,
                    contact: customerPhone,
                    gstin: customerGST,
                    paymentMode: invoice.paymentMode || invoice.payment_mode || 'Cash',
                    subTotal: Number(invoice.subTotal ?? invoice.taxableValue ?? invoice.invoice_total ?? 0),
                    taxTotal: Number(invoice.taxTotal ?? invoice.gstTotal ?? invoice.tax_amount ?? 0),
                    grandTotal: Number(invoice.grandTotal ?? invoice.invoice_total ?? invoice.total ?? invoice.invoiceTotal ?? 0),
                    items: Array.isArray(invoice.items) ? invoice.items : [],
                    remarks: invoice.remarks || invoice.note || ''
                };
            });
        } catch (error) {
            console.error('Error fetching sales:', error);
            return [];
        }
    },

    saveInvoice: async (invoiceData) => {
        try {
            if (!invoiceData.createdBy) {
                invoiceData.createdBy = localStorage.getItem('currentUser') || 'System';
            }
            const response = await fetch(`${API_BASE_URL}/invoices${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                keepalive: true,
                body: JSON.stringify(invoiceData)
            });
            const responseText = await response.text();
            let result = null;
            try { result = responseText ? JSON.parse(responseText) : null; } catch (parseError) { /* Preserve HTTP status below. */ }
            if (!response.ok || result?.success === false) {
                throw new Error(result?.message || `Invoice save failed (HTTP ${response.status}).`);
            }
            return result || { success: true };
        } catch (error) {
            console.error('Error saving invoice:', error);
            return { success: false, message: error.message || 'Invoice save failed.' };
        }
    },

    saveSale: async (saleData) => {
        try {
            const normalized = {
                ...saleData,
                id: saleData.id || saleData._id || saleData.invoiceNo || saleData.invoice_no || Date.now().toString(),
                invoiceNo: saleData.invoiceNo || saleData.invoice_no || saleData.id || '',
                invoice_no: saleData.invoice_no || saleData.invoiceNo || saleData.id || '',
                invoiceDate: saleData.invoiceDate || saleData.invoice_date || saleData.date || '',
                invoice_date: saleData.invoice_date || saleData.invoiceDate || saleData.date || '',
                date: saleData.date || saleData.invoiceDate || saleData.invoice_date || '',
                customerName: saleData.customerName || saleData.customer_name || 'Walk-in Customer',
                customer_name: saleData.customer_name || saleData.customerName || 'Walk-in Customer',
                customerPhone: saleData.customerPhone || saleData.customer_phone || saleData.contact || '',
                customerGST: saleData.customerGST || saleData.customer_gst || saleData.gst_no || '',
                paymentMode: saleData.paymentMode || saleData.payment_mode || 'Cash',
                subTotal: Number(saleData.subTotal ?? saleData.taxableValue ?? 0),
                taxTotal: Number(saleData.taxTotal ?? saleData.gstTax ?? 0),
                grandTotal: Number(saleData.grandTotal ?? saleData.invoice_total ?? saleData.total ?? 0),
                invoiceTotal: Number(saleData.grandTotal ?? saleData.invoice_total ?? saleData.total ?? 0),
                invoice_total: Number(saleData.grandTotal ?? saleData.invoice_total ?? saleData.total ?? 0),
                total_paid: Number(saleData.grandTotal ?? saleData.invoice_total ?? saleData.total ?? 0),
                total_due: 0,
                remarks: saleData.remarks || saleData.note || '',
                items: Array.isArray(saleData.items) ? saleData.items : []
            };
            normalized.createdBy = normalized.createdBy || localStorage.getItem('currentUser') || 'System';
            const response = await fetch(`${API_BASE_URL}/sales-records${apiClient._getAuthQuery()}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
                body: JSON.stringify(normalized)
            });
            const result = await response.json();
            if (!response.ok || result?.success === false) throw new Error(result?.message || `Sales record save failed (HTTP ${response.status}).`);
            return result;
        } catch (error) {
            console.error('Error saving sale:', error);
            return { success: false, message: error.message };
        }
    },
    deleteInvoice: (id) => apiClient._deleteCollection('invoices', id),
    getDeletedInvoices: () => apiClient._getDeletedCollection('invoices'),
    restoreInvoice: (id) => apiClient._restoreCollection('invoices', id),
    deleteSale: async (id) => {
        try {
            const response = await fetch(`${API_BASE_URL}/sales-records/${encodeURIComponent(id)}${apiClient._getAuthQuery()}`, { method: 'DELETE' });
            return await response.json();
        } catch (error) { return { success: false, message: error.message }; }
    },
    getDeletedSales: () => apiClient._getDeletedCollection('sales-records'),

    // --- Credit/Debit Notes ---
    getCreditDebitNotes: () => apiClient._getCollection('credit-debit-notes'),
    saveCreditDebitNote: async (data) => apiClient._saveCollection('credit-debit-notes', data),
    deleteCreditDebitNote: async (id) => apiClient._deleteCollection('credit-debit-notes', id),

    // --- Godown Operations ---
    getGodownMovements: () => apiClient._getCollection('godown/movements'),
    saveGodownMovement: (movement) => apiClient._saveCollection('godown/movements', movement),
    deleteGodownMovement: (id) => apiClient._deleteCollection('godown/movements', id),
    getGodownProfiles: () => apiClient._getCollection('godown/profiles'),
    saveGodownProfiles: async (profiles) => {
        try {
            const response = await fetch(`${API_BASE_URL}/godown/profiles${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ profiles })
            });
            const result = await response.json();
            return response.ok ? result : { success: false, message: result.message || `HTTP ${response.status}` };
        } catch (error) {
            console.error('Error saving godown profiles:', error);
            return { success: false, message: error.message };
        }
    },

    // --- Generic Fetch / Save for other collections ---
    _getCollection: async (collectionName) => {
        try {
            const response = await fetch(`${API_BASE_URL}/${collectionName}${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            if (Array.isArray(result)) return result;
            if (result && result.data !== undefined) return result.data;
            return result;
        } catch (error) {
            console.error(`Error fetching ${collectionName}:`, error);
            return null;
        }
    },
    _saveCollection: async (collectionName, data) => {
        try {
            if (!data.createdBy) data.createdBy = localStorage.getItem('currentUser') || 'System';
            const response = await fetch(`${API_BASE_URL}/${collectionName}${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                keepalive: true,
                body: JSON.stringify(data)
            });

            const contentType = response.headers.get("content-type");
            if (contentType && contentType.includes("application/json")) {
                const result = await response.json();
                if (!response.ok || result?.success === false) {
                    throw new Error(result?.message || `Save to ${collectionName} failed (HTTP ${response.status}).`);
                }
                return result;
            } else {
                if (response.status === 413) throw new Error("Payload Too Large: The file exceeds network size limits.");
                if (response.status === 404) throw new Error(`404 Not Found: The API endpoint '/api/${collectionName}' does not exist on the server.`);
                throw new Error(`Server returned HTML instead of JSON (${response.status}).`);
            }
        } catch (error) {
            console.error(`Error saving ${collectionName}:`, error);
            return { success: false, message: error.message };
        }
    },
    _syncRecordsInBatches: async (records, saveRecord, batchSize = 20) => {
        const failures = [];
        let synced = 0;
        for (let offset = 0; offset < records.length; offset += batchSize) {
            const batch = records.slice(offset, offset + batchSize);
            const results = await Promise.allSettled(batch.map(saveRecord));
            results.forEach((result, index) => {
                if (result.status === 'rejected' || result.value?.success === false) {
                    failures.push(batch[index].id || 'unknown record');
                } else {
                    synced++;
                }
            });
        }
        if (failures.length) throw new Error(`Could not sync ${failures.length} record(s): ${failures.slice(0, 5).join(', ')}.`);
        return { success: true, synced };
    },
    _deleteCollection: async (collectionName, id) => {
        try {
            const response = await fetch(`${API_BASE_URL}/${collectionName}/${encodeURIComponent(id)}${apiClient._getAuthQuery()}`, {
                method: 'DELETE',
                keepalive: true
            });
            const result = await response.json();
            if (!response.ok || result?.success === false) {
                return { success: false, message: result?.message || `HTTP ${response.status}` };
            }
            return result;
        } catch (error) {
            console.error(`Error deleting from ${collectionName}:`, error);
            return { success: false, message: error.message };
        }
    },
    _getDeletedCollection: async (collectionName) => {
        try {
            const response = await fetch(`${API_BASE_URL}/${collectionName}/recycle-bin${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error(`Error fetching recycle bin for ${collectionName}:`, error);
            return null;
        }
    },
    getRecycleBinRecords: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/recycle-bin${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error('Error fetching recycle bin:', error);
            return null;
        }
    },
    restoreRecycleBinRecord: (collectionName, id) => apiClient._restoreCollection(collectionName, id),
    _restoreCollection: async (collectionName, id) => {
        try {
            const response = await fetch(`${API_BASE_URL}/${collectionName}/${encodeURIComponent(id)}/restore${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            });
            return await response.json();
        } catch (error) {
            console.error(`Error restoring ${collectionName}:`, error);
            return { success: false, message: error.message };
        }
    },

    getItems: () => apiClient._getCollection('items'),
    saveItem: (data) => apiClient._saveCollection('items', data),
    deleteItem: (id) => apiClient._deleteCollection('items', id),
    getDeletedItems: () => apiClient._getDeletedCollection('items'),
    restoreItem: (id) => apiClient._restoreCollection('items', id),

    getPurchases: () => apiClient._getCollection('purchases'),
    savePurchase: (data) => apiClient._saveCollection('purchases', data),
    deletePurchase: (id) => apiClient._deleteCollection('purchases', id),
    getStockJournal: () => apiClient._getCollection('stock-journal'),
    saveStockJournal: (data) => apiClient._saveCollection('stock-journal', data),
    deleteStockJournal: (id) => apiClient._deleteCollection('stock-journal', id),
    getDeletedPurchases: () => apiClient._getDeletedCollection('purchases'),
    restorePurchase: (id) => apiClient._restoreCollection('purchases', id),

    getSuppliers: () => apiClient._getCollection('suppliers'),
    saveSupplier: (data) => apiClient._saveCollection('suppliers', data),
    deleteSupplier: (id) => apiClient._deleteCollection('suppliers', id),
    getDeletedSuppliers: () => apiClient._getDeletedCollection('suppliers'),
    restoreSupplier: (id) => apiClient._restoreCollection('suppliers', id),

    getBankAccounts: () => apiClient._getCollection('bank-accounts'),
    saveBankAccount: (data) => apiClient._saveCollection('bank-accounts', data),
    deleteBankAccount: (id) => apiClient._deleteCollection('bank-accounts', id),

    getBankTransactions: () => apiClient._getCollection('bank-transactions'),
    saveBankTransaction: (data) => apiClient._saveCollection('bank-transactions', data),
    deleteBankTransaction: (id) => apiClient._deleteCollection('bank-transactions', id),

    getJournalVouchers: () => apiClient._getCollection('journal-vouchers'),
    saveJournalVoucher: (data) => apiClient._saveCollection('journal-vouchers', data),
    deleteJournalVoucher: (id) => apiClient._deleteCollection('journal-vouchers', id),
    getDeletedJournalVouchers: () => apiClient._getDeletedCollection('journal-vouchers'),

    getFixedAssets: () => apiClient._getCollection('fixed-assets'),
    saveFixedAsset: (data) => apiClient._saveCollection('fixed-assets', data),
    deleteFixedAsset: (id) => apiClient._deleteCollection('fixed-assets', id),

    getAssetCategories: () => apiClient._getCollection('asset-categories'),
    saveAssetCategory: (data) => apiClient._saveCollection('asset-categories', data),
    deleteAssetCategory: (id) => apiClient._deleteCollection('asset-categories', id),

    getExpenses: () => apiClient._getCollection('expenses'),
    saveExpense: (data) => apiClient._saveCollection('expenses', data),
    deleteExpense: (id) => apiClient._deleteCollection('expenses', id),

    getEmployees: () => apiClient._getCollection('employees'),
    saveEmployee: (data) => apiClient._saveCollection('employees', data),
    deleteEmployee: (id) => apiClient._deleteCollection('employees', id),

    // --- Cheques ---
    getCheques: () => apiClient._getCollection('cheques'),
    saveCheque: (data) => apiClient._saveCollection('cheques', data),
    deleteCheque: (id) => apiClient._deleteCollection('cheques', id),

    // --- Medicines ---
    getMedicines: () => apiClient._getCollection('medicines'),
    saveMedicine: (data) => apiClient._saveCollection('medicines', data),
    deleteMedicine: (id) => apiClient._deleteCollection('medicines', id),

    // --- Medicine Payments ---
    getMedPayments: () => apiClient._getCollection('med-payments'),
    saveMedPayment: (data) => apiClient._saveCollection('med-payments', data),

    // --- Medicine Purchase Invoices ---
    getMedPurchaseInvoices: () => apiClient._getCollection('med-purchase-invoices'),
    saveMedPurchaseInvoice: (data) => apiClient._saveCollection('med-purchase-invoices', data),
    deleteMedPurchaseInvoice: (id) => apiClient._deleteCollection('med-purchase-invoices', id),

    // --- Marketing Visits ---
    getMarketingVisits: async (startDate, endDate) => {
        let qs = apiClient._getAuthQuery();
        if (startDate) qs += `&startDate=${encodeURIComponent(startDate)}`;
        if (endDate) qs += `&endDate=${encodeURIComponent(endDate)}`;
        try {
            const response = await fetch(`${API_BASE_URL}/marketing-visits${qs}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error('Error fetching marketing-visits:', error);
            return null;
        }
    },
    saveMarketingVisit: (data) => apiClient._saveCollection('marketing-visits', data),
    deleteMarketingVisit: (id) => apiClient._deleteCollection('marketing-visits', id),

    // --- Follow-ups ---
    getFollowUps: () => apiClient._getCollection('follow-ups'),
    saveFollowUp: (data) => apiClient._saveCollection('follow-ups', data),
    deleteFollowUp: (id) => apiClient._deleteCollection('follow-ups', id),

    // --- Reminders ---
    getReminders: () => apiClient._getCollection('reminders'),
    saveReminder: (data) => apiClient._saveCollection('reminders', data),
    deleteReminder: (id) => apiClient._deleteCollection('reminders', id),

    // --- Scraps & Production (for stock calculation) ---
    getScraps: () => apiClient._getCollection('scraps'),
    saveScrap: (data) => apiClient._saveCollection('scraps', data),
    deleteScrap: (id) => apiClient._deleteCollection('scraps', id),

    getProductions: () => apiClient._getCollection('production'),
    saveProduction: (data) => apiClient._saveCollection('production', data),
    deleteProduction: (id) => apiClient._deleteCollection('production', id),

    // --- Custom Fields & Dynamic Schema Records ---
    getCustomPages: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/custom-pages${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error('Error fetching custom pages:', error);
            return null;
        }
    },
    saveCustomPage: (data) => apiClient._saveCollection('custom-pages', data),
    deleteCustomPage: (pageId) => apiClient._deleteCollection('custom-pages', pageId),
    reorderCustomPages: async (data) => {
        try {
            const response = await fetch(`${API_BASE_URL}/custom-pages/reorder${apiClient._getAuthQuery()}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
            });
            return await response.json();
        } catch (error) {
            console.error('Error reordering custom pages:', error);
            return { success: false, message: error.message };
        }
    },
    getCustomFields: () => apiClient._getCollection('custom-fields'),
    saveCustomField: (data) => apiClient._saveCollection('custom-fields', data),
    deleteCustomField: (id) => apiClient._deleteCollection('custom-fields', id),
    reorderCustomFields: async (data) => {
        try {
            const response = await fetch(`${API_BASE_URL}/custom-fields/reorder${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
            });
            return await response.json();
        } catch (error) {
            console.error('Error reordering custom fields:', error);
            return { success: false, message: error.message };
        }
    },
    getCustomRecords: async (moduleName) => {
        try {
            const response = await fetch(`${API_BASE_URL}/custom-records/${moduleName}${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error(`Error fetching custom records for ${moduleName}:`, error);
            return null;
        }
    },
    saveCustomRecord: (data) => apiClient._saveCollection('custom-records', data),
    deleteCustomRecord: (id) => apiClient._deleteCollection('custom-records', id),
    getDeletedCustomRecords: async (moduleName) => {
        try {
            const response = await fetch(`${API_BASE_URL}/custom-records/${encodeURIComponent(moduleName)}/recycle-bin${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error(`Error fetching recycle bin for ${moduleName}:`, error);
            return null;
        }
    },
    restoreCustomRecord: async (id) => {
        try {
            const response = await fetch(`${API_BASE_URL}/custom-records/${encodeURIComponent(id)}/restore${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' }
            });
            return await response.json();
        } catch (error) {
            console.error('Error restoring custom record:', error);
            return { success: false, message: error.message };
        }
    },

    // --- Shadow Ledger / Vault ---
    getShadowLedger: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/shadow_ledger${apiClient._getAuthQuery()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : null;
        } catch (error) {
            console.error('Error fetching shadow ledger:', error);
            return null;
        }
    },
    // --- BOMs (Bill of Materials) ---
    getBOMs: async () => {
        return apiClient._getCollection('boms');
    },
    saveBOM: async (data) => {
        return apiClient._saveCollection('boms', data);
    },
    deleteBOM: async (id) => {
        return apiClient._deleteCollection('boms', id);
    },
    saveShadowLedger: async (data) => {
        try {
            const currentUser = localStorage.getItem('currentUser') || 'System';
            const response = await fetch(`${API_BASE_URL}/shadow_ledger${apiClient._getAuthQuery()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ shadow_ledger_data: data, user: currentUser })
            });
            return await response.json();
        } catch (error) {
            console.error('Error saving shadow ledger:', error);
            return { success: false, message: error.message };
        }
    },

    // --- Tenant Identifier Helper ---
    getTenantId: async () => {
        const currentUser = localStorage.getItem('currentUser');
        if (currentUser === 'DEVELOPER' || currentUser === '7908040851') {
            return '7908040851'; // Force developer into the correct support tenant
        }

        let tenant = 'System';
        if (window.electronAPI && window.electronAPI.getAppSettings) {
            try {
                const settings = await window.electronAPI.getAppSettings();
                if (settings && settings.companyName) {
                    tenant = settings.companyName;
                }
            } catch (e) { }
        } else if (typeof APP_SETTINGS !== 'undefined' && APP_SETTINGS.COMPANY_NAME) {
            tenant = APP_SETTINGS.COMPANY_NAME;
        } else {
            try {
                const adminUsers = JSON.parse(localStorage.getItem('ADMIN_USERS')) || [];
                const admin = adminUsers.find(u => u.role === 'Admin') || adminUsers[0];
                if (admin && admin.username) tenant = admin.username;
            } catch (e) { }
        }
        return tenant.replace(/[^a-zA-Z0-9 ]/gi, '_').trim();
    },

    // --- Chatter ---
    getMessages: async () => {
        const tenant = await apiClient.getTenantId();
        const auth = apiClient._getAuthQuery();
        const sep = auth.includes('?') ? '&' : '?';
        try {
            const response = await fetch(`${API_BASE_URL}/chatter${auth}${sep}tenant=${encodeURIComponent(tenant)}&_t=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : result;
        } catch (e) { return null; }
    },
    saveMessage: async (data) => {
        // Do not overwrite tenant if it's already set (for cross-tenant messages)
        if (!data.tenant) {
            data.tenant = await apiClient.getTenantId();
        }

        // Pass explicit tenant via query string to bypass backend tenant overwrite middlewares
        const auth = apiClient._getAuthQuery();
        const sep = auth.includes('?') ? '&' : '?';
        const url = `${API_BASE_URL}/chatter${auth}${sep}tenant=${encodeURIComponent(data.tenant)}`;

        try {
            if (!data.createdBy) data.createdBy = localStorage.getItem('currentUser') || 'System';
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                keepalive: true,
                body: JSON.stringify(data)
            });

            const contentType = response.headers.get("content-type");
            if (contentType && contentType.includes("application/json")) {
                return await response.json();
            } else {
                if (response.status === 413) throw new Error("Payload Too Large: The file exceeds network size limits.");
                if (response.status === 404) throw new Error(`404 Not Found: The API endpoint '/api/chatter' does not exist on the server.`);
                throw new Error(`Server returned HTML instead of JSON (${response.status}).`);
            }
        } catch (error) {
            console.error('Error saving chatter:', error);
            return { success: false, message: error.message };
        }
    },
    deleteMessage: (id) => apiClient._deleteCollection('chatter', id),
    getChatterGroups: async () => {
        const tenant = await apiClient.getTenantId();
        const auth = apiClient._getAuthQuery();
        const sep = auth.includes('?') ? '&' : '?';
        try {
            const response = await fetch(`${API_BASE_URL}/chatter-groups${auth}${sep}tenant=${encodeURIComponent(tenant)}&_t=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            const result = await response.json();
            return result.success ? result.data : result;
        } catch (e) { return null; }
    },
    saveChatterGroup: async (data) => {
        data.tenant = await apiClient.getTenantId();
        return apiClient._saveCollection('chatter-groups', data);
    },
    deleteChatterGroup: (id) => apiClient._deleteCollection('chatter-groups', id),
    getTypingStatus: async () => {
        const tenant = await apiClient.getTenantId();
        try {
            const response = await fetch(`${API_BASE_URL}/chatter/typing?tenant=${encodeURIComponent(tenant)}&_t=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            return await response.json();
        } catch (error) { return null; }
    },
    setTypingStatus: async (user, isTyping) => {
        const tenant = await apiClient.getTenantId();
        try {
            await fetch(`${API_BASE_URL}/chatter/typing?tenant=${encodeURIComponent(tenant)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ user, isTyping, tenant })
            });
        } catch (error) { }
    },
    getOnlineUsers: async () => {
        const tenant = await apiClient.getTenantId();
        try {
            const response = await fetch(`${API_BASE_URL}/chatter/online?tenant=${encodeURIComponent(tenant)}&_t=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) return null;
            return await response.json();
        } catch (error) { return null; }
    },
    setOnlineStatus: async (user) => {
        const tenant = await apiClient.getTenantId();
        try {
            await fetch(`${API_BASE_URL}/chatter/online?tenant=${encodeURIComponent(tenant)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ user, tenant })
            });
        } catch (error) { }
    },


    // --- Maintenance ---
    cleanupAnonymousRecords: async (firestoreDb) => {
        try {
            const response = await fetch(`${API_BASE_URL}/cleanup-anonymous${apiClient._getAuthQuery()}`, {
                method: 'POST'
            });
            const result = await response.json();

            if (result.success) {
                if (firestoreDb && result.deletedCustomerIds && result.deletedCustomerIds.length > 0) {
                    result.deletedCustomerIds.forEach(id => firestoreDb.collection('customers').doc(id).delete().catch(e => console.warn(e)));
                }
                if (firestoreDb && result.deletedSupplierIds && result.deletedSupplierIds.length > 0) {
                    result.deletedSupplierIds.forEach(id => firestoreDb.collection('suppliers').doc(id).delete().catch(e => console.warn(e)));
                }
                console.log(result.message);
            }
            return result;
        } catch (error) {
            console.error('Error cleaning up anonymous records:', error);
            return { success: false, message: error.message };
        }
    },


    // --- Replaced Electron IPC Calls ---
    sendEmail: async (payload) => {
        try {
            const response = await fetch(`${API_BASE_URL}/send-email`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            return await response.json();
        } catch (error) {
            return { success: false, error: error.message };
        }
    },

    // --- Email Inbox & IMAP ---
    getInboxEmails: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/emails/inbox`, { cache: 'no-store' });
            return await response.json();
        } catch (error) {
            return { success: false, error: error.message };
        }
    },

    checkNewEmails: async () => {
        try {
            const response = await fetch(`${API_BASE_URL}/emails/unread-count`, { cache: 'no-store' });
            return await response.json();
        } catch (error) {
            return { success: false, error: error.message };
        }
    },

    markEmailRead: async (uid) => {
        try {
            const response = await fetch(`${API_BASE_URL}/emails/mark-read`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uid })
            });
            return await response.json();
        } catch (error) {
            return { success: false, error: error.message };
        }
    }
};

// --- Compatibility aliases for older frontend code ---
// Some pages expect `saveBom`, `getBoms`, `deleteBom` naming
apiClient.saveBom = apiClient.saveBOM;
apiClient.getBoms = apiClient.getBOMs;
apiClient.deleteBom = apiClient.deleteBOM;

window.apiClient = apiClient;


async function explicitSaveTerms() {
    const el = document.getElementById("termsConditions");
    if (!el) return;

    // 1. Keep local storage for offline fallback
    saveTerms(el);

    // 2. Sync to active loaded quotation if one is open
    const refNo = document.getElementById("refNo") ? document.getElementById("refNo").value.trim() : "";
    if (refNo) {
        let quotations = JSON.parse(localStorage.getItem("quotations")) || [];
        const existingQuote = quotations.find(q => q.refNo === refNo);
        if (existingQuote) {
            existingQuote.terms = el.value;
            localStorage.setItem("quotations", JSON.stringify(quotations));
            if (typeof apiClient !== 'undefined' && apiClient.saveQuotation) {
                apiClient.saveQuotation(existingQuote).catch(err => console.warn(err));
            }
        }
    }

    // 3. Sync default template across all devices via backend settings
    if (typeof apiClient !== 'undefined' && apiClient.saveSettings) {
        try {
            await apiClient.saveSettings({ quotationTerms: el.value });
        } catch (err) {
            console.warn("Backend settings sync failed:", err);
        }
    }

    if (typeof showInfo === 'function') {
        showInfo("Success", "Terms & Conditions saved and synced successfully!");
    }
}
