if (new URLSearchParams(window.location.search).get("embedded") === "1") document.body.classList.add("bast-embedded");
// BastCompta - module Comptabilité

const STORAGE_KEY = window.BastComptaStorageKeys?.accounting || 'comptabilite-local-v1';
const DRIVE_SYNC_FILE_NAME = 'bastcompta-comptabilite-sync.json';

let googleAccessToken = null;
let googleDriveFiles = [];
let invoiceDriveFiles = [];
let purchasePdfDriveFiles = [];
let purchasePdfPanelOpen = false;
let selectedDriveFileId = '';
let selectedDriveFileIds = [];
let selectedPurchasePdfRowIndex = null;
const purchasePdfPreviewCache = new Map();

function notifyPortalBusinessChange(detail) {
  try {
    window.parent?.BastComptaPortal?.markChanged?.('comptabilite', detail);
  } catch (error) {
    console.warn('Signalement de modification indisponible', error);
  }
}

function notifyParentToRefreshGoogleToken() {
  try {
    window.parent.postMessage({
      type: 'BASTCOMPTA_REFRESH_TOKEN'
    }, window.location.origin);
  } catch (error) {
    console.error('Impossible de demander un refresh du token Google.', error);
  }
}

function resetGoogleDriveSession() {
  purchasePdfPreviewCache.forEach(url => URL.revokeObjectURL(url));
  purchasePdfPreviewCache.clear();
  googleAccessToken = null;
  googleDriveFiles = [];
  invoiceDriveFiles = [];
  purchasePdfDriveFiles = [];
  selectedDriveFileId = '';
  selectedDriveFileIds = [];
  selectedPurchasePdfRowIndex = null;
  if (window.gapi?.client) {
    gapi.client.setToken(null);
  }
}

async function handleGoogleDriveAuthError(status, showAlert = true) {
  if (status === 401) {
    resetGoogleDriveSession();
    notifyParentToRefreshGoogleToken();

    if (showAlert) {
      alert('La session Cloudflare a expiré. Reconnexion en cours...');
    }

    return true;
  }

  return false;
}

function extractGoogleDriveErrorStatus(error) {
  return error?.status || error?.result?.error?.code || error?.code || null;
}

async function handleGoogleDriveException(error, showAlert = true) {
  const status = extractGoogleDriveErrorStatus(error);
  return handleGoogleDriveAuthError(status, showAlert);
}

function unescapeDriveQueryLiteral(value) {
  return String(value || '').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
}

function localDriveQueryMatch(file = {}, q = '') {
  const query = String(q || '');
  if (!query) return true;

  if (/trashed\s*=\s*false/i.test(query) && file.trashed === true) return false;

  const mimeMatch = query.match(/mimeType\s*=\s*'((?:\\'|[^'])*)'/i);
  if (mimeMatch && String(file.mimeType || '') !== unescapeDriveQueryLiteral(mimeMatch[1])) return false;

  const exactNameMatch = query.match(/name\s*=\s*'((?:\\'|[^'])*)'/i);
  if (exactNameMatch) {
    return String(file.name || '') === unescapeDriveQueryLiteral(exactNameMatch[1]);
  }

  const containsMatches = Array.from(query.matchAll(/name\s+contains\s+'((?:\\'|[^'])*)'/gi))
    .map(match => unescapeDriveQueryLiteral(match[1]))
    .filter(Boolean);

  if (containsMatches.length) {
    const name = String(file.name || '').toLowerCase();
    const values = containsMatches.map(value => String(value).toLowerCase());
    const usesOr = /\bor\b/i.test(query);
    const ok = usesOr
      ? values.some(value => name.includes(value))
      : values.every(value => name.includes(value));
    if (!ok) return false;
  }

  return true;
}

async function listDriveFilesDirect(params = {}) {
  const files = await BastComptaDriveClient.listFiles(googleAccessToken, params);
  return { result: { files } };
}

async function driveFilesList(params, showAlert401 = true) {
  try {
    return await listDriveFilesDirect(params);
  } catch (error) {
    if (await handleGoogleDriveException(error, showAlert401)) {
      return null;
    }

    if (error?.status === 400 && params?.q) {
      console.warn('Requête Cloudflare filtrée refusée, repli sur liste complète appDataFolder.', params.q, error);
      const fallback = await listDriveFilesDirect({
        spaces: params.spaces || 'appDataFolder',
        pageSize: params.pageSize || 100,
        orderBy: params.orderBy,
        fields: 'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,trashed)'
      });
      fallback.result.files = (fallback.result.files || []).filter(file => localDriveQueryMatch(file, params.q));
      return fallback;
    }

    throw error;
  }
}

async function googleDriveFetch(url, options = {}, showAlert401 = true) {
  const response = await BastComptaDriveClient.request(googleAccessToken, url, options);
  if (await handleGoogleDriveAuthError(response.status, showAlert401)) {
    return null;
  }
  return response;
}

function escapeDriveQueryValue(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}


const defaultData = {
  company: {
    name: '',
    period: '',
    notes: ''
  },
  purchases: [],
  sales: [],
  investments: [],
  assets: [],
  stock: [],
  losses: [],
  km: [],
  kmReadings: {},
  privateMovements: [],
  loans: [],
  vat: {
    declarations: []
  },
  settings: {
    vatCarryover: 0,
    vatRegime: 'taxable',
    bankBalance: 0,
    cashBalance: 0,
    capitalStart: 0,
    retainedEarnings: 0,
    ownerAccountCarryover: 0,
    socialExemptionThreshold: 1881.76,
    socialContributionRate: 20.5,
    socialContributionFeeRate: 3.5
  }
};


const LOSS_TYPE_OPTIONS = [
  { value: 'cotisations_sociales', label: 'Cotisations sociales' },
  { value: 'taxe_circulation', label: 'Taxe de circulation' },
  { value: 'taxe_mise_circulation', label: 'Taxe de mise en circulation' },
  { value: 'taxe_communale', label: 'Taxe communale' },
  { value: 'precompte_immobilier_pro', label: 'Précompte immobilier pro' },
  { value: 'redevance_spw', label: 'Redevance SPW / administration' },
  { value: 'autre_taxe_sans_tva', label: 'Autre taxe sans TVA' },
  { value: 'frais_financiers', label: 'Frais financiers / banque' },
  { value: 'charges_exceptionnelles', label: 'Charges exceptionnelles' }
];

function getLossType(row) {
  return BastOperatingLedger.lossType(row);
}

function getLossTypeLabel(type) {
  return LOSS_TYPE_OPTIONS.find(option => option.value === type)?.label || 'Cotisations sociales';
}

function getVatRegime() {
  return BastVatRegime.get(data?.settings);
}

function isVatExempt() {
  return BastVatRegime.isExempt(getVatRegime());
}

function isVatMixed() {
  return BastVatRegime.isMixed(getVatRegime());
}

function getVatRegimeLabel() {
  return BastVatRegime.label(getVatRegime());
}

function purchaseVatAmount(row) {
  return BastAccountingCalculations.purchaseVat(row);
}

function isPurchaseVatRecoverable(row) {
  if (isVatExempt()) return false;
  return row?.deductible !== false;
}

function purchaseProfessionalCost(row) {
  return BastAccountingCalculations.purchaseProfessionalCost(row, isPurchaseVatRecoverable(row));
}

function applyVatRegimeRules() {
  BastVatRegime.applyRules(data, getVatRegime());
}

function hasExistingAccountingEntries() {
  return BastVatRegime.hasEntries(data);
}

function setVatRegime(value) {
  const currentRegime = getVatRegime();
  const requestedRegime = value || 'taxable';

  // Aucun traitement nécessaire lorsque l'utilisateur resélectionne
  // le régime déjà actif.
  if (requestedRegime === currentRegime) return;

  // Sécurité absolue : le régime TVA ne peut plus être modifié
  // dès qu'une écriture comptable existe dans l'exercice.
  if (hasExistingAccountingEntries()) {
    alert(
      "Impossible de modifier le régime TVA : des écritures existent déjà dans cet exercice. " +
      "Crée un nouvel exercice vide pour utiliser un autre régime TVA."
    );

    // Le rendu remet immédiatement le sélecteur sur la valeur enregistrée.
    render();
    return;
  }

  data.settings.vatRegime = requestedRegime;
  applyVatRegimeRules();

  if (isVatExempt() && activePage === 'vat') {
    activePage = 'dashboard';
  }

  saveData(false);
}

function renderLossTypeSelect(row, index) {
  const currentType = getLossType(row);
  return `
            <select onchange="data.losses[${index}].type=this.value; saveData(false)">
              ${LOSS_TYPE_OPTIONS.map(option => `
                <option value="${escapeAttr(option.value)}" ${currentType === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>
              `).join('')}
            </select>
          `;
}

const pageDefs = [
  { key: 'dashboard', label: 'Tableau de bord' },
  { key: 'sales', label: 'Ventes' },
  { key: 'purchases', label: 'Achats' },
  { key: 'investments', label: 'Investissements' },
  { key: 'assets', label: 'Immobilisations' },
  { key: 'losses', label: 'Taxes & cotisations' },
  { key: 'stock', label: 'Stock' },
  { key: 'km', label: 'Kilomètres' },
  { key: 'private', label: "Prélèvements de l'exploitant" },
  { key: 'result', label: 'Compte de résultat' },
  { key: 'loans', label: 'Emprunts' },
  { key: 'balance', label: 'Bilan simplifié' },
  { key: 'vat', label: 'TVA' },
];

let data = loadData();
let activePage = 'dashboard';
let loanEditor = null;
let expandedVatDeclarationId = '';

function goToPage(pageKey) {
  activePage = pageKey;
  render();
}

function loadData() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(defaultData);
    return mergeDeep(structuredClone(defaultData), JSON.parse(raw));
  } catch {
    return structuredClone(defaultData);
  }
}

function mergeDeep(target, source) {
  for (const key in source) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      target[key] = mergeDeep(target[key] || {}, source[key]);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}

function getSyncDriveFileName() {
  return DRIVE_SYNC_FILE_NAME;
}

async function saveSyncToDrive(showErrorAlert = false) {
  if (!googleAccessToken) return false;

  try {
    const fileName = getSyncDriveFileName();
    const syncPayload = mergeDeep(structuredClone(defaultData), data || {});
    const existing = await BastAnnualJsonDrive.findByName({
      fileName, listFiles: driveFilesList, escapeQuery: escapeDriveQueryValue
    });
    if (existing === undefined) return false;
    const saved = await BastAnnualJsonDrive.upload({
      sourceData: syncPayload,
      fileName,
      fileId: existing?.id || '',
      accessToken: googleAccessToken,
      fetchDrive: googleDriveFetch
    });
    return !!saved;
  } catch (error) {
    console.error(error);
    if (showErrorAlert) {
      alert('La sauvegarde Cloudflare automatique a échoué.');
    }
    return false;
  }
}

async function loadSyncDataFromDriveIfAvailable() {
  if (!googleAccessToken) return false;

  try {
    const fileName = getSyncDriveFileName();
    const file = await BastAnnualJsonDrive.findByName({
      fileName, listFiles: driveFilesList, escapeQuery: escapeDriveQueryValue
    });
    if (file === undefined) return false;
    if (!file) return false;
    const parsed = await BastAnnualJsonDrive.read({
      fileId: file.id, accessToken: googleAccessToken, fetchDrive: googleDriveFetch
    });
    if (!parsed) return false;
    data = mergeDeep(structuredClone(defaultData), parsed || {});
    ensureVatStructures();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
}

async function loadCurrentYearJsonFromDriveIfAvailable() {
  if (!googleAccessToken) return false;

  try {
    const currentYear = String(new Date().getFullYear());

    const files = await BastAnnualJsonDrive.listYear(driveFilesList, currentYear);
    if (!files) return false;

    if (!files.length) return false;

    const fileToLoad = BastAnnualJsonDrive.selectYearFile(files, currentYear);
    selectedDriveFileId = fileToLoad.id;
    const parsed = await BastAnnualJsonDrive.read({
      fileId: fileToLoad.id, accessToken: googleAccessToken, fetchDrive: googleDriveFetch
    });
    if (!parsed) return false;
    data = mergeDeep(structuredClone(defaultData), parsed || {});
    ensureVatStructures();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));

    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
}

async function saveCurrentYearJsonToDrive(showErrorAlert = false) {
  if (!googleAccessToken) return false;

  try {
    const fileName = getDriveFileName();
    let targetFileId = selectedDriveFileId || '';

    if (!targetFileId) {
      const existing = await BastAnnualJsonDrive.findByName({
        fileName,
        listFiles: driveFilesList,
        escapeQuery: escapeDriveQueryValue
      });
      if (existing === undefined) return false;
      if (existing) targetFileId = existing.id;
    }
    const saved = await BastAnnualJsonDrive.upload({
      sourceData: data, fileName, fileId: targetFileId,
      accessToken: googleAccessToken, fetchDrive: googleDriveFetch
    });
    if (!saved) return false;
    selectedDriveFileId = saved.id;
    await loadDriveFiles();
    return true;
  } catch (error) {
    console.error(error);
    if (showErrorAlert) {
      alert("La sauvegarde Cloudflare a échoué.");
    }
    return false;
  }
}

async function saveData(showAlert = true) {
  ensureVatStructures();
  ensurePurchaseRowIds();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  const chantierSynced = await syncPurchasesToChantiers(showAlert && !!googleAccessToken);

  if (showAlert) {
    if (googleAccessToken) {
      const synced = await saveCurrentYearJsonToDrive(true);
      alert(synced
        ? `Données sauvegardées localement et sur Cloudflare${chantierSynced ? ' + chantiers mis à jour' : ''}.`
        : `Données sauvegardées localement${chantierSynced ? ' + chantiers mis à jour' : ''}.`);
    } else {
      alert(`Données sauvegardées localement${chantierSynced ? ' + chantiers mis à jour' : ''}.`);
    }
  }

  render();
}

function toggleFileMenu(event) {
  event.stopPropagation();
  const dropdown = event.currentTarget.closest('.dropdown');
  if (!dropdown) return;
  document.querySelectorAll('.dropdown.open').forEach(el => {
    if (el !== dropdown) el.classList.remove('open');
  });
  dropdown.classList.toggle('open');
}

function closeFileMenu() {
  document.querySelectorAll('.dropdown.open').forEach(el => el.classList.remove('open'));
}

function exportDataLocal() {
  const fileName = getDriveFileName();
  BastFileUtils.downloadJson(data, fileName);
}

function importDataLocal() {
  const input = document.getElementById('localJsonImportInput');
  if (!input) return;
  input.value = '';
  input.click();
}

async function handleLocalJsonImport(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  try {
    const parsed = await BastFileUtils.parseJsonFile(file);
    data = mergeDeep(structuredClone(defaultData), parsed);
    saveData(false);
    alert(`Import réussi : ${file.name}`);
  } catch (error) {
    console.error(error);
    alert("Le fichier sélectionné n'est pas un JSON valide.");
  }
}

async function importDataFromDriveMenu() {
  activePage = 'gdrive';
  render();
  await importJsonFromDrive();
}

async function openDriveDownloadManager() {
  activePage = 'gdrive';
  render();
  await loadDriveFiles();
}

function isDriveFileChecked(fileId) {
  return selectedDriveFileIds.includes(fileId);
}

function toggleDriveFileSelection(fileId, checked) {
  if (checked) {
    if (!selectedDriveFileIds.includes(fileId)) {
      selectedDriveFileIds.push(fileId);
    }
  } else {
    selectedDriveFileIds = selectedDriveFileIds.filter(id => id !== fileId);
  }
  render();
}

function selectDriveFileForImport(fileId) {
  selectedDriveFileId = fileId || '';
  render();
}

function selectAllDriveFiles() {
  selectedDriveFileIds = googleDriveFiles.map(file => file.id);
  render();
}

function clearDriveFileSelection() {
  selectedDriveFileIds = [];
  render();
}

function normalizeInvoiceNumberForDrive(value) {
  return String(value || '').trim();
}

function getInvoiceDriveFileForNumber(invoiceNumber) {
  const wanted = normalizeInvoiceNumberForDrive(invoiceNumber).toLowerCase();
  if (!wanted) return null;

  return invoiceDriveFiles.find(file => {
    const fileName = String(file.name || '').toLowerCase();
    if (!fileName.startsWith('facture-')) return false;
    const fileNumber = fileName
      .replace(/^facture-/i, '')
      .replace(/\.json$/i, '')
      .trim();
    return fileNumber === wanted;
  }) || null;
}

async function findInvoiceDriveFileForNumber(invoiceNumber, showAlert401 = false) {
  const normalized = normalizeInvoiceNumberForDrive(invoiceNumber);
  if (!normalized || !googleAccessToken || !window.gapi?.client) return null;

  const cached = getInvoiceDriveFileForNumber(normalized);
  if (cached) return cached;

  try {
    const list = await driveFilesList({
      spaces: 'appDataFolder',
      q: `name='facture-${escapeDriveQueryValue(normalized)}.json' and trashed=false`,
      orderBy: 'modifiedTime desc',
      pageSize: 20,
      fields: 'files(id, name, modifiedTime)'
    }, showAlert401);

    if (!list) return null;
    const files = list.result.files || [];
    invoiceDriveFiles = [...invoiceDriveFiles, ...files].filter((file, index, all) =>
      all.findIndex(item => item.id === file.id) === index
    );
    return getInvoiceDriveFileForNumber(normalized);
  } catch (error) {
    console.error(error);
    return null;
  }
}

async function loadInvoiceDriveFiles(showAlert401 = false) {
  if (!googleAccessToken || !window.gapi?.client) return [];

  try {
    const list = await driveFilesList({
      spaces: 'appDataFolder',
      q: `mimeType='application/json' and trashed=false and name contains 'facture-'`,
      orderBy: 'modifiedTime desc',
      pageSize: 100,
      fields: 'files(id, name, modifiedTime)'
    }, showAlert401);

    if (!list) return invoiceDriveFiles;
    invoiceDriveFiles = (list.result.files || []).filter(file => String(file.name || '').toLowerCase().endsWith('.json'));
    return invoiceDriveFiles;
  } catch (error) {
    console.error(error);
    return invoiceDriveFiles;
  }
}

async function openSalesInvoicePreview(invoiceNumber, client = '', date = '') {
  const normalized = normalizeInvoiceNumberForDrive(invoiceNumber);
  if (!normalized) {
    alert('Aucun numéro de facture sur cette ligne.');
    return;
  }

  let attachedPdf;
  if (googleAccessToken && client && date) {
    try {
      attachedPdf = await findSalesInvoicePdf({ invoiceNumber: normalized, client, date });
    } catch (error) {
      console.warn('Lecture du PDF de vente impossible.', error);
    }
  }

  if (!getInvoiceDriveFileForNumber(normalized)) {
    await findInvoiceDriveFileForNumber(normalized, true);
  }

  const invoiceFile = getInvoiceDriveFileForNumber(normalized);
  const opener = window.parent?.openInvoicePrintPreviewFromAccounting;
  if (typeof opener === 'function') {
    const taxRows = data.sales.filter(row =>
      normalizeInvoiceNumberForDrive(row.invoiceNumber).toLowerCase() === normalized.toLowerCase() &&
      row.client === client && row.date === date
    ).map(({ rate, tvac }) => ({ rate, tvac }));
    const opened = await opener(normalized, invoiceFile?.id || '', { client, date, taxRows, quietMissing: !!attachedPdf });
    if (opened || !attachedPdf) return;
  }
  if (attachedPdf) {
    try {
      await openSalesInvoicePdf(attachedPdf, normalized);
    } catch (error) {
      console.error(error);
      alert('Impossible d’ouvrir le PDF de cette facture.');
    }
    return;
  }

  alert('Ouvre le fichier via le portail BastCompta pour afficher l’aperçu d’impression de la facture.');
}

window.openSalesInvoicePreview = openSalesInvoicePreview;

async function downloadSalesInvoicePdf(rowIndex) {
  const row = data.sales[rowIndex];
  if (!row || !googleAccessToken) {
    alert('Connecte Cloudflare depuis le portail BastCompta.');
    return;
  }
  try {
    const file = await findSalesInvoicePdf(row);
    if (!file) {
      alert('Aucun PDF original n’est rattaché à cette facture.');
      return;
    }
    await downloadInvoicePdf(file.id, `${normalizeInvoiceNumberForDrive(row.invoiceNumber)}.pdf`);
  } catch (error) {
    console.error(error);
    alert('Impossible de télécharger le PDF de cette facture.');
  }
}

async function downloadInvoicePdf(fileId, fileName) {
  const blob = await BastPurchasePdfDrive.download({
    fileId,
    accessToken: googleAccessToken,
    fetchDrive: googleDriveFetch
  });
  if (!blob) throw new Error('PDF Cloudflare indisponible.');
  BastFileUtils.downloadBlob(blob, fileName);
}

async function downloadPurchaseInvoicePdf(rowIndex) {
  const row = data.purchases[rowIndex];
  if (!row?.pdfFileId || !googleAccessToken) {
    alert('Connecte Cloudflare depuis le portail BastCompta pour télécharger le PDF rattaché.');
    return;
  }
  try {
    const file = getPurchasePdfFileById(row.pdfFileId);
    await downloadInvoicePdf(row.pdfFileId, file?.name || row.pdfFileName || 'facture-achat.pdf');
  } catch (error) {
    console.error(error);
    alert('Impossible de télécharger le PDF de cette facture.');
  }
}

async function openSalesInvoicePdf(file, invoiceNumber) {
  const blob = await BastPurchasePdfDrive.download({
    fileId: file.id,
    accessToken: googleAccessToken,
    fetchDrive: googleDriveFetch
  });
  if (!blob) throw new Error('PDF Cloudflare indisponible.');
  const pdf = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' });
  const url = URL.createObjectURL(pdf);
  const dialog = document.createElement('dialog');
  dialog.style.width = 'min(940px, 92vw)';
  dialog.style.maxWidth = '92vw';
  dialog.setAttribute('aria-label', `Facture ${invoiceNumber}`);

  const title = document.createElement('h2');
  title.textContent = `Facture ${invoiceNumber}`;
  const download = document.createElement('a');
  download.href = url;
  download.download = `${invoiceNumber}.pdf`;
  download.textContent = 'Télécharger le PDF';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Fermer';
  close.style.marginLeft = '1em';
  close.addEventListener('click', () => dialog.close());
  const preview = document.createElement('iframe');
  preview.title = `PDF de la facture ${invoiceNumber}`;
  preview.src = url;
  preview.style.cssText = 'display:block;width:100%;height:72vh;border:0;margin-top:1em';
  dialog.append(title, download, close, preview);
  dialog.addEventListener('close', () => {
    dialog.remove();
    URL.revokeObjectURL(url);
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

function salesInvoicePdfName(row) {
  const { sanitizeNamePart } = BastPurchasePdfDrive;
  return `vente-${sanitizeNamePart(row.date)}-${sanitizeNamePart(row.client)}-${sanitizeNamePart(row.invoiceNumber)}.pdf`;
}

async function findSalesInvoicePdf(row) {
  const name = salesInvoicePdfName(row);
  const list = await driveFilesList({
    spaces: 'appDataFolder',
    q: `name='${escapeDriveQueryValue(name)}' and trashed=false`,
    fields: 'files(id,name)'
  }, false);
  return list?.result?.files?.find(file => file.name === name);
}

function pickSalesInvoicePdf(rowIndex) {
  const row = data.sales[rowIndex];
  if (!row?.invoiceNumber || !row.date || !row.client || !googleAccessToken) {
    alert('La date, le client, le numéro de facture et la connexion Cloudflare sont requis.');
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/pdf';
  input.hidden = true;
  document.body.append(input);
  input.addEventListener('cancel', () => input.remove(), { once: true });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    try {
      if (await (file.slice(0, 5)).text() !== '%PDF-') {
        alert('Sélectionne le PDF original de la facture.');
        return;
      }
      if (await findSalesInvoicePdf(row)) {
        alert('Un PDF est déjà rattaché à cette facture.');
        return;
      }
      const upload = window.parent?.uploadBlobToDriveAppData;
      if (typeof upload !== 'function') throw new Error('Portail BastCompta indisponible.');
      const saved = await upload(file, salesInvoicePdfName(row), 'application/pdf');
      if (!saved?.id) throw new Error('Archive Cloudflare indisponible.');
      alert(`PDF rattaché à ${row.invoiceNumber}. Il est accessible depuis Aperçu.`);
    } catch (error) {
      console.error(error);
      alert('Le PDF de vente n’a pas pu être enregistré sur Cloudflare.');
    }
  }, { once: true });
  input.click();
}

function getPurchasePdfFileById(fileId) {
  if (!fileId) return null;
  return purchasePdfDriveFiles.find(file => file.id === fileId) || null;
}

async function loadPurchasePdfDriveFiles(showAlert401 = false) {
  if (!googleAccessToken || !window.gapi?.client) return [];

  try {
    const files = await BastPurchasePdfDrive.list(driveFilesList, showAlert401);
    if (!files) return purchasePdfDriveFiles;
    purchasePdfDriveFiles = files;
    return purchasePdfDriveFiles;
  } catch (error) {
    console.error(error);
    return purchasePdfDriveFiles;
  }
}

function pickPurchasePdf(rowIndex) {
  const lockedDec = getClosedVatDeclarationForDate(data.purchases?.[rowIndex]?.date || '');
  if (lockedDec) {
    alert(getVatLockMessage(lockedDec));
    return;
  }

  if (!googleAccessToken) {
    alert('Connecte Cloudflare depuis le portail BastCompta.');
    return;
  }

  selectedPurchasePdfRowIndex = rowIndex;
  const input = document.getElementById('purchasePdfUploadInput');
  if (!input) return;
  input.value = '';
  input.click();
}

async function handlePurchasePdfUpload(event) {
  const file = event.target.files?.[0];
  const rowIndex = selectedPurchasePdfRowIndex;
  selectedPurchasePdfRowIndex = null;

  if (!file || rowIndex === null || rowIndex === undefined) return;
  if (file.type !== 'application/pdf' && !String(file.name || '').toLowerCase().endsWith('.pdf')) {
    alert('Sélectionne un fichier PDF.');
    return;
  }

  if (!googleAccessToken) {
    alert('Connecte Cloudflare depuis le portail BastCompta.');
    return;
  }

  try {
    const row = data.purchases[rowIndex] || {};
    const lockedDec = getClosedVatDeclarationForDate(row.date || '');
    if (lockedDec) {
      alert(getVatLockMessage(lockedDec));
      return;
    }
    const saved = await BastPurchasePdfDrive.upload({
      row,
      file,
      accessToken: googleAccessToken,
      fetchDrive: googleDriveFetch
    });
    if (!saved) return;
    data.purchases[rowIndex].pdfFileId = saved.id;
    data.purchases[rowIndex].pdfFileName = saved.name;
    data.purchases[rowIndex].pdfModifiedTime = saved.modifiedTime || '';

    await saveData(false);
    await saveCurrentYearJsonToDrive(false);
    await loadPurchasePdfDriveFiles(false);
    render();
    alert('Facture PDF ajoutée à Cloudflare.');
  } catch (error) {
    console.error(error);
    alert("Échec de l'envoi de la facture PDF vers Cloudflare.");
  }
}

async function openPurchasePdf(fileId) {
  if (!googleAccessToken) {
    alert('Connecte Cloudflare depuis le portail BastCompta.');
    return;
  }

  if (!fileId) {
    alert('Aucun PDF lié à cette ligne.');
    return;
  }

  const cachedUrl = purchasePdfPreviewCache.get(fileId);
  if (cachedUrl) {
    window.open(cachedUrl, '_blank', 'noopener,noreferrer');
    return;
  }

  // Ouvrir la fenêtre pendant le clic utilisateur évite le blocage des pop-ups
  // et donne immédiatement un retour visuel pendant le téléchargement Cloudflare.
  const previewWindow = window.open('', '_blank');
  if (!previewWindow) {
    alert('Le navigateur a bloqué la fenêtre. Autorise les fenêtres contextuelles pour BastCompta.');
    return;
  }

  try {
    previewWindow.opener = null;
    previewWindow.document.title = 'Chargement de la facture';
    previewWindow.document.body.innerHTML = `
      <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font-family:Arial,sans-serif;background:#f5f7fa;color:#1f2937;">
        <div style="text-align:center;max-width:460px;">
          <h2 style="margin:0 0 12px;">Chargement de la facture…</h2>
          <p style="margin:0;color:#6b7280;">Le PDF est récupéré depuis Cloudflare.</p>
        </div>
      </div>`;

    const blob = await BastPurchasePdfDrive.download({
      fileId,
      accessToken: googleAccessToken,
      fetchDrive: googleDriveFetch
    });
    if (!blob) {
      previewWindow.close();
      return;
    }
    const pdfBlob = blob.type === 'application/pdf'
      ? blob
      : new Blob([blob], { type: 'application/pdf' });
    const url = URL.createObjectURL(pdfBlob);

    purchasePdfPreviewCache.set(fileId, url);
    previewWindow.location.replace(url);
  } catch (error) {
    console.error(error);
    if (!previewWindow.closed) {
      previewWindow.document.title = 'Erreur de chargement';
      previewWindow.document.body.innerHTML = `
        <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font-family:Arial,sans-serif;background:#f5f7fa;color:#1f2937;">
          <div style="text-align:center;max-width:460px;">
            <h2 style="margin:0 0 12px;">Impossible d’ouvrir ce PDF</h2>
            <p style="margin:0;color:#6b7280;">Le document n’a pas pu être téléchargé depuis Cloudflare.</p>
          </div>
        </div>`;
    }
  }
}

async function deletePurchasePdf(fileId) {
  if (!googleAccessToken) {
    alert('Connecte Cloudflare depuis le portail BastCompta.');
    return;
  }

  if (!fileId) return;
  if (!await BastUI.confirm('Supprimer définitivement cette facture PDF de Cloudflare ?',{type:'danger',title:'Supprimer le PDF'})) return;

  try {
    const removed = await BastPurchasePdfDrive.remove({
      fileId,
      accessToken: googleAccessToken,
      fetchDrive: googleDriveFetch
    });
    if (!removed) return;
    BastPurchasePdfDrive.unlinkPurchases(data.purchases, fileId);

    await saveData(false);
    await saveCurrentYearJsonToDrive(false);
    await loadPurchasePdfDriveFiles(false);
    render();
    alert('Facture PDF supprimée.');
  } catch (error) {
    console.error(error);
    alert('Erreur lors de la suppression du PDF.');
  }
}

function getPurchasePdfYear(file) {
  return BastPurchasePdfDrive.year(file);
}

function setPurchasePdfPanelOpen(isOpen) {
  purchasePdfPanelOpen = !!isOpen;
}

function renderPurchasePdfTable(files) {
  return `
    <div style="overflow:auto; margin-top:10px;">
      <table class="table-purchases" style="table-layout:fixed; width:100%;">
        <colgroup>
          <col style="width: 45%;">
          <col style="width: 160px;">
          <col style="width: 220px;">
        </colgroup>
        <thead>
          <tr>
            <th>Fichier PDF</th>
            <th>Modifié le</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${files.map(file => {
            const modified = file.modifiedTime ? new Date(file.modifiedTime).toLocaleString('fr-BE') : '—';
            return `
              <tr>
                <td>${escapeHtml(file.name || 'facture.pdf')}</td>
                <td>${escapeHtml(modified)}</td>
                <td>
                  <div class="inline-actions">
                    <button type="button" onclick='openPurchasePdf(${JSON.stringify(file.id)})'>Consulter</button>
                    <button type="button" class="delete-icon-btn" title="Supprimer" aria-label="Supprimer" onclick='deletePurchasePdf(${JSON.stringify(file.id)})'><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button>
                  </div>
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderPurchasePdfList() {
  if (!googleAccessToken) {
    return '<div class="muted-box">Connecte Cloudflare pour afficher les factures PDF d’achat.</div>';
  }

  if (!purchasePdfDriveFiles.length) {
    return '<div class="muted-box">Aucune facture PDF d’achat trouvée sur Cloudflare.</div>';
  }

  const groups = purchasePdfDriveFiles.reduce((acc, file) => {
    const year = getPurchasePdfYear(file);
    if (!acc[year]) acc[year] = [];
    acc[year].push(file);
    return acc;
  }, {});

  const years = Object.keys(groups).sort((a, b) => {
    if (a === 'Sans année') return 1;
    if (b === 'Sans année') return -1;
    return Number(b) - Number(a);
  });

  return years.map(year => {
    const files = groups[year].slice().sort((a, b) => {
      const aTime = a.modifiedTime ? new Date(a.modifiedTime).getTime() : 0;
      const bTime = b.modifiedTime ? new Date(b.modifiedTime).getTime() : 0;
      if (aTime !== bTime) return bTime - aTime;
      return String(a.name || '').localeCompare(String(b.name || ''), 'fr', { numeric: true });
    });

    return `
      <section style="margin-top:18px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:8px;border-bottom:1px solid #dbe3ec;">
          <h4 style="margin:0;font-size:1rem;">${escapeHtml(year)}</h4>
          <span style="font-size:.86rem;color:#64748b;">${files.length} fichier${files.length > 1 ? 's' : ''}</span>
        </div>
        ${renderPurchasePdfTable(files)}
      </section>
    `;
  }).join('');
}

window.pickPurchasePdf = pickPurchasePdf;
window.handlePurchasePdfUpload = handlePurchasePdfUpload;
window.openPurchasePdf = openPurchasePdf;
window.deletePurchasePdf = deletePurchasePdf;
window.setPurchasePdfPanelOpen = setPurchasePdfPanelOpen;

window.addEventListener('message', async (event) => {
  if (event.origin !== window.location.origin) return;

  const message = event.data || {};

  if (message.type === 'BASTCOMPTA_GOOGLE_TOKEN') {
    googleAccessToken = message.accessToken || null;

    if (!googleAccessToken) {
      resetGoogleDriveSession();
      render();
      return;
    }

    if (googleAccessToken && window.gapi?.client) {
      try {
        gapi.client.setToken({ access_token: googleAccessToken });
        await loadCurrentYearJsonFromDriveIfAvailable();
        await loadDriveFiles();
        await loadPurchasePdfDriveFiles(false);
      } catch (error) {
        console.error(error);
      }
    }

    render();
  }

  if (message.type === 'BASTCOMPTA_GOOGLE_LOGOUT') {
    resetGoogleDriveSession();
    render();
  }

  if (message.type === 'BASTCOMPTA_CHANTIERS_UPDATED') {
    // Rafraîchit les listes déroulantes de chantiers dans les achats sans attendre un rechargement complet.
    render();
  }
});

async function initDriveClientOnly() {
  try {
    await new Promise((resolve) => gapi.load('client', resolve));

    await gapi.client.init({
      apiKey: 'AIzaSyC88moDvAWg7LFeJAgUSxXJV4nhAigSOKU',
      discoveryDocs: ['https://www.googleapis.com/discovery/v1/apis/drive/v3/rest']
    });

    if (googleAccessToken) {
      gapi.client.setToken({ access_token: googleAccessToken });
    }
  } catch (error) {
    console.error(error);
    alert("Erreur lors de l'initialisation du client Cloudflare.");
  }
}

function getDriveFileName() {
  return BastAccountingExercise.fileName(data);
}

function getDriveFileNameFromData(sourceData) {
  return BastAccountingExercise.fileName(sourceData);
}

function openIntervat() {
  if (isVatExempt()) {
    alert('Régime exonéré TVA – article 44 : aucune déclaration périodique Intervat n’est préparée par BastCompta.');
    return;
  }
  window.open('https://finances.belgium.be/fr/E-services/Intervat', '_blank', 'noopener');
}

function commitPendingInputChanges() {
  const activeEl = document.activeElement;
  if (activeEl && typeof activeEl.blur === 'function') {
    activeEl.blur();
  }
}

function buildNextExerciseData(targetYear) {
  return BastAccountingExercise.createNext({ currentData: data, defaults: defaultData, totals: totals(), targetYear });
}

function downloadJsonFile(sourceData, fileName = '') {
  const finalFileName = fileName || getDriveFileNameFromData(sourceData);
  BastFileUtils.downloadJson(sourceData, finalFileName);
}

async function uploadJsonObjectToDrive(sourceData, fileName = '') {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return false;
  }

  const finalFileName = fileName || getDriveFileNameFromData(sourceData);
  const existing = await BastAnnualJsonDrive.findByName({
    fileName: finalFileName,
    listFiles: driveFilesList,
    escapeQuery: escapeDriveQueryValue
  });
  if (existing === undefined) return false;
  const saved = await BastAnnualJsonDrive.upload({
    sourceData, fileName: finalFileName, fileId: existing?.id || '',
    accessToken: googleAccessToken, fetchDrive: googleDriveFetch
  });
  if (!saved) return false;
  selectedDriveFileId = saved.id;
  await loadDriveFiles();
  return saved;
}

async function createNextExerciseFile() {
  commitPendingInputChanges();
  await saveData(false);

  const currentYear = parseInt(data.company.period, 10) || new Date().getFullYear();
  const suggestedYear = currentYear + 1;
  const answer = prompt("Année du nouvel exercice :", suggestedYear);
  if (answer === null) return;

  const targetYear = String(answer).trim();
  const destinationDefault = googleAccessToken ? 'drive' : 'pc';
  const destinationAnswer = prompt("Destination du nouveau fichier : pc ou drive ?", destinationDefault);
  if (destinationAnswer === null) return;

  const destination = String(destinationAnswer).trim().toLowerCase();

  try {
    const nextData = buildNextExerciseData(targetYear);
    const fileName = getDriveFileNameFromData(nextData);

    if (destination === 'drive') {
      const saved = await uploadJsonObjectToDrive(nextData, fileName);
      alert(`Le fichier de l'exercice ${targetYear} a été envoyé sur Cloudflare : ${saved.name}`);
      return;
    }

    if (destination !== 'pc') {
      throw new Error('Destination invalide.');
    }

    downloadJsonFile(nextData, fileName);
    alert(`Le fichier de l'exercice ${targetYear} a été téléchargé sur ce PC.`);
  } catch (error) {
    console.error(error);
    alert("Impossible de créer le nouvel exercice. Vérifie l'année ou la destination choisie.");
  }
}

async function loadDriveFiles() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  try {
    const files = await BastAnnualJsonDrive.list(driveFilesList);
    if (!files) return;
    googleDriveFiles = files;
    const validIds = new Set(googleDriveFiles.map(file => file.id));
    selectedDriveFileIds = selectedDriveFileIds.filter(id => validIds.has(id));

    if (selectedDriveFileId && !validIds.has(selectedDriveFileId)) {
      selectedDriveFileId = '';
    }

    if (!selectedDriveFileId && googleDriveFiles.length) {
      selectedDriveFileId = googleDriveFiles[0].id;
    }

    render();
  } catch (error) {
    console.error(error);

    alert("Impossible de charger la liste des sauvegardes Cloudflare. Vérifie la connexion Cloudflare dans le portail.");
  }
}

async function importSelectedJsonFromDrive() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  if (!selectedDriveFileId) {
    alert('Sélectionne d’abord une sauvegarde Cloudflare.');
    return;
  }

  try {
    const file = googleDriveFiles.find(f => f.id === selectedDriveFileId);

    const parsed = await BastAnnualJsonDrive.read({
      fileId: selectedDriveFileId, accessToken: googleAccessToken, fetchDrive: googleDriveFetch
    });
    if (!parsed) return;
    data = mergeDeep(structuredClone(defaultData), parsed);
    ensureVatStructures();
    saveData(false);
    alert(`Import réussi : ${file ? file.name : 'fichier sélectionné'}`);
  } catch (error) {
    console.error(error);
    alert("Échec de l'import depuis Cloudflare.");
  }
}

async function downloadSelectedJsonFromDrive() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  const fileIds = selectedDriveFileIds.length ? [...selectedDriveFileIds] : (selectedDriveFileId ? [selectedDriveFileId] : []);

  if (!fileIds.length) {
    activePage = 'gdrive';
    render();
    alert('Choisis au moins une sauvegarde Cloudflare.');
    return;
  }

  try {
    for (const fileId of fileIds) {
      const file = googleDriveFiles.find(f => f.id === fileId);

      const content = await BastAnnualJsonDrive.read({
        fileId, accessToken: googleAccessToken, fetchDrive: googleDriveFetch, asText: true
      });
      if (content === null) return;
      const blob = new Blob([content], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file?.name || 'sauvegarde-drive.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }

    alert(fileIds.length === 1
      ? 'Téléchargement terminé.'
      : `${fileIds.length} fichiers ont été téléchargés vers ce PC.`);
  } catch (error) {
    console.error(error);
    alert("Échec du téléchargement depuis Cloudflare.");
  }
}

async function deleteSelectedJsonFromDrive() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  const fileIds = selectedDriveFileIds.length ? [...selectedDriveFileIds] : (selectedDriveFileId ? [selectedDriveFileId] : []);

  if (!fileIds.length) {
    alert('Coche au moins une sauvegarde à supprimer.');
    return;
  }

  if (!await BastUI.confirm(fileIds.length === 1
    ? 'Supprimer cette sauvegarde définitivement ?'
    : `Supprimer définitivement ces ${fileIds.length} sauvegardes ?`,{type:'danger',title:'Supprimer les sauvegardes'})) return;

  try {
    for (const fileId of fileIds) {
      const removed = await BastAnnualJsonDrive.remove({
        fileId, accessToken: googleAccessToken, fetchDrive: googleDriveFetch
      });
      if (!removed) return;
    }

    selectedDriveFileIds = [];
    if (fileIds.includes(selectedDriveFileId)) {
      selectedDriveFileId = '';
    }

    await loadDriveFiles();
    alert(fileIds.length === 1 ? 'Sauvegarde supprimée.' : `${fileIds.length} sauvegardes supprimées.`);
  } catch (error) {
    console.error(error);
    alert('Erreur lors de la suppression.');
  }
}

function pickLocalJsonForDrive() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  const input = document.getElementById('localJsonToDriveInput');
  if (!input) return;

  input.value = '';
  input.click();
}

async function uploadLocalJsonToDrive(event) {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  const pickedFiles = Array.from(event.target.files || []);
  if (!pickedFiles.length) return;

  try {
    let importedCount = 0;

    for (const file of pickedFiles) {
      const content = await file.text();

      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        alert(`Le fichier ${file.name} n'est pas un JSON valide.`);
        continue;
      }

      const existing = await BastAnnualJsonDrive.findByName({
        fileName: file.name,
        listFiles: driveFilesList,
        escapeQuery: escapeDriveQueryValue
      });
      if (existing === undefined) return;
      const saved = await BastAnnualJsonDrive.upload({
        sourceData: parsed,
        fileName: file.name,
        fileId: existing?.id || '',
        accessToken: googleAccessToken,
        fetchDrive: googleDriveFetch
      });
      if (!saved) return;
      selectedDriveFileId = saved.id;
      importedCount += 1;
    }

    await loadDriveFiles();

    alert(importedCount <= 1
      ? 'Fichier local envoyé vers Cloudflare.'
      : `${importedCount} fichiers locaux ont été envoyés vers Cloudflare.`);
  } catch (error) {
    console.error(error);
    alert("Échec de l'envoi du fichier local vers Cloudflare.");
  }
}

async function exportJsonToDrive() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  const saved = await saveCurrentYearJsonToDrive(false);
  if (saved) {
    alert(`Export Cloudflare réussi : ${getDriveFileName()}`);
  } else {
    alert("Échec de l'export vers Cloudflare.");
  }
}

async function importJsonFromDrive() {
  await loadDriveFiles();

  if (!googleDriveFiles.length) {
    alert('Aucune sauvegarde JSON trouvée sur Cloudflare.');
    return;
  }

  if (!selectedDriveFileId) {
    selectedDriveFileId = googleDriveFiles[0].id;
  }

  render();
}

function renderGoogleDrive() {
  const fileItems = googleDriveFiles.map(file => {
    const isImportSelected = selectedDriveFileId === file.id;
    const isChecked = isDriveFileChecked(file.id);
    const dateLabel = file.modifiedTime ? new Date(file.modifiedTime).toLocaleString('fr-BE') : 'Date inconnue';

    return `
          <div class="drive-file-item ${isImportSelected ? 'active' : ''}">
            <input type="radio" name="driveImportFile" ${isImportSelected ? 'checked' : ''} onchange="selectDriveFileForImport('${escapeAttr(file.id)}')"
              title="Choisir ce fichier pour le charger dans l’application">
            <input type="checkbox" ${isChecked ? 'checked' : ''} onchange="toggleDriveFileSelection('${escapeAttr(file.id)}', this.checked)"
              title="Ajouter ce fichier à la sélection pour téléchargement ou suppression">
            <div>
              <div class="drive-file-name">${escapeHtml(file.name)}</div>
              <div class="hint">Radio = charger dans l’application. Case = télécharger ou supprimer un ou plusieurs fichiers.</div>
            </div>
            <div class="drive-file-date">${escapeHtml(dateLabel)}</div>
          </div>
        `;
  }).join('');

  const checkedCount = selectedDriveFileIds.length;

  return `
        <section class="page ${activePage === 'gdrive' ? 'active' : ''}">
          <div class="card">
            <div class="section-head">
              <div>
                <h2>Cloudflare</h2>
              </div>
              <div class="inline-actions">
                <button onclick="loadDriveFiles()">Actualiser la liste</button>
              </div>
            </div>

            <div class="muted-box" style="margin-bottom:16px; line-height:1.7;">
              La connexion Cloudflare se fait depuis le portail principal BastCompta.<br>
              Les actions rapides sont aussi disponibles dans le menu <strong>Fichier</strong> en haut de l’écran.
            </div>

            <div class="grid-2">
              <div class="muted-box">
                <strong>Nom qui sera utilisé pour le prochain export du document actuel :</strong><br>
                ${escapeHtml(getDriveFileName())}
                <br><br>
                Les sauvegardes sont créées sous forme de fichiers JSON distincts dans l’espace privé appDataFolder.
              <br>La sauvegarde automatique interne de la comptabilité/TVA reste masquée dans cette liste pour éviter toute suppression accidentelle.
              </div>

              <div class="muted-box">
                <strong>Conseil</strong><br>
                Renseigne au minimum le nom de l’entreprise et la période avant export.<br>
                Même nom de fichier = mise à jour du même JSON.<br>
                Nouveau nom = nouveau fichier.
              </div>
            </div>

            <div style="margin-top:16px;" class="card">
              <div class="section-head">
                <div>
                  <h3>Fichiers disponibles sur Cloudflare</h3>
                  <div class="hint">Choisis un fichier à charger dans l’application, et coche un ou plusieurs fichiers pour les rapatrier vers ce PC ou les supprimer.</div>
                </div>
                <div class="inline-actions">
                  <button onclick="selectAllDriveFiles()">Tout cocher</button>
                  <button onclick="clearDriveFileSelection()">Tout décocher</button>
                </div>
              </div>

              <div class="inline-actions" style="margin-top:12px;">
                <button onclick="importSelectedJsonFromDrive()">Charger dans l’application</button>
                <button onclick="downloadSelectedJsonFromDrive()">Télécharger vers ce PC${checkedCount ? ` (${checkedCount})` : ''}</button>
                <button onclick="pickLocalJsonForDrive()">Importer des fichiers du PC vers Cloudflare</button>
                <button class="danger" onclick="deleteSelectedJsonFromDrive()">Supprimer${checkedCount ? ` (${checkedCount})` : ''}</button>
              </div>

              <div class="drive-file-list">
                ${fileItems || '<div class="muted-box">Aucune sauvegarde JSON trouvée sur Cloudflare.</div>'}
              </div>
            </div>
          </div>
        </section>
      `;
}

function money(value) {
  return new Intl.NumberFormat('fr-BE', { style: 'currency', currency: 'EUR' }).format(Number(value || 0));
}

function num(value, digits = 2) {
  return Number(value || 0).toFixed(digits);
}

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function isCreditNoteSalesRow(row) {
  return BastAccountingCalculations.isCreditNote(row);
}

function salesRowTvac(row) {
  return BastAccountingCalculations.signedSalesTvac(row);
}

function salesRowNet(row) {
  return BastAccountingCalculations.salesNet(row, isVatExempt());
}

function salesRowVat(row) {
  return BastAccountingCalculations.salesVat(row, isVatExempt());
}

function rowHtvaToTvac(htva, rate) {
  return BastAccountingCalculations.tvacFromHtva(htva, rate);
}

function round2(value) {
  return BastAccountingCalculations.round2(value);
}


const CHANTIERS_STORAGE_KEY = window.BastComptaStorageKeys?.clients || 'bastcompta-chantiers-v1';
const CHANTIERS_DRIVE_SYNC_FILE_NAME = 'bastcompta-chantiers-sync.json';

function loadChantiersLocalData() {
  try {
    const raw = localStorage.getItem(CHANTIERS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      version: parsed.version || 1,
      projects: Array.isArray(parsed.projects) ? parsed.projects : []
    };
  } catch (error) {
    console.error('Impossible de lire les chantiers locaux.', error);
    return { version: 1, projects: [] };
  }
}

function saveChantiersLocalData(chantiersData) {
  localStorage.setItem(CHANTIERS_STORAGE_KEY, JSON.stringify(chantiersData, null, 2));
  try {
    window.parent?.postMessage({ type: 'BASTCOMPTA_CHANTIERS_UPDATED' }, window.location.origin);
  } catch (error) {
    console.error(error);
  }
}

function ensurePurchaseRowIds() {
  return BastPurchaseProjectSync.ensurePurchaseIds(data.purchases || []);
}

function getChantierProjectsForPurchaseSelect() {
  const chantiersData = loadChantiersLocalData();
  return BastPurchaseProjectSync.sortedProjects(chantiersData.projects || []);
}

function makeChantierPurchaseLabel(project) {
  return BastPurchaseProjectSync.projectLabel(project);
}

function setPurchaseChantierFromSelect(index, value) {
  const row = data.purchases[index];
  if (!row) return;
  const chantiersData = loadChantiersLocalData();
  const project = (chantiersData.projects || []).find(item => String(item.id || '') === String(value || ''));

  BastPurchaseProjectSync.assignProject(row, project);

  updateAccountingRowField('purchases', index, 'chantierSiteName', row.chantierSiteName);
}

async function syncPurchasesToChantiers(saveDrive = false) {
  const chantiersData = loadChantiersLocalData();
  const { changed } = BastPurchaseProjectSync.synchronize(chantiersData, data.purchases || []);

  if (changed) {
    saveChantiersLocalData(chantiersData);
    if (saveDrive && googleAccessToken) {
      await saveChantiersSyncToDrive(false);
    }
  }
  return changed;
}

async function saveChantiersSyncToDrive(showErrorAlert = false) {
  if (!googleAccessToken) return false;
  try {
    const chantiersData = loadChantiersLocalData();
    const existing = await driveFilesList({
      spaces: 'appDataFolder',
      q: `name='${CHANTIERS_DRIVE_SYNC_FILE_NAME}' and trashed=false`,
      fields: 'files(id, name)'
    }, false);
    if (!existing) return false;
    const files = existing.result.files || [];
    const saved = await BastComptaDriveClient.uploadJson(googleAccessToken, {
      fileId: files[0]?.id || '',
      name: CHANTIERS_DRIVE_SYNC_FILE_NAME,
      value: chantiersData,
      fields: 'id,name'
    });
    return !!saved?.id;
  } catch (error) {
    console.error(error);
    if (await handleGoogleDriveException(error, false)) return false;
    if (showErrorAlert) alert('La synchronisation des chantiers vers Cloudflare a échoué.');
    return false;
  }
}

function purchaseVatDisplay(index) {
  return BastAccountingCalculations.allocatedPurchaseVat(data.purchases, index);
}

function formatDateLocal(dateObj) {
  return BastVatPeriods.dateLocal(dateObj);
}

function getQuarterBounds(year, quarter) {
  return BastVatPeriods.bounds(year, quarter);
}

function nextBusinessDay(dateObj) {
  return BastVatPeriods.nextBusinessDay(dateObj);
}

function defaultQuarterDueDate(year, quarter) {
  return BastVatPeriods.dueDate(year, quarter);
}

function quarterLabel(year, quarter) {
  return BastVatPeriods.label(year, quarter);
}

function vatDeclarationTemplate(year = null, quarter = 1) {
  const currentYear = parseInt(year || data.company.period, 10) || new Date().getFullYear();
  return BastVatPeriods.template(currentYear, quarter,
    () => `vat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
}

function ensureDefaultVatQuarters(year) {
  if (!data.vat || !Array.isArray(data.vat.declarations)) return;
  const targetYear = parseInt(year || data.company.period, 10) || new Date().getFullYear();
  for (let q = 1; q <= 4; q += 1) {
    const exists = data.vat.declarations.some(dec => parseInt(dec.year, 10) === targetYear && parseInt(dec.quarter, 10) === q);
    if (!exists) {
      data.vat.declarations.push(vatDeclarationTemplate(targetYear, q));
    }
  }
}

function ensureVatStructures() {
  if (!data.vat || typeof data.vat !== 'object') data.vat = { declarations: [] };
  if (!Array.isArray(data.vat.declarations)) data.vat.declarations = [];
  ensureDefaultVatQuarters();
  data.vat.declarations.forEach(dec => {
    BastVatPeriods.ensureDeclaration(dec);
  });
}

function addVatDeclaration() {
  notifyPortalBusinessChange('Déclaration TVA ajoutée');
  ensureVatStructures();
  const currentYear = parseInt(data.company.period, 10) || new Date().getFullYear();
  const existingQuarters = data.vat.declarations
    .filter(dec => parseInt(dec.year, 10) === currentYear)
    .map(dec => parseInt(dec.quarter, 10))
    .filter(Number.isFinite);
  const nextQuarter = [1, 2, 3, 4].find(q => !existingQuarters.includes(q)) || 1;
  data.vat.declarations.push(vatDeclarationTemplate(currentYear, nextQuarter));
  expandedVatDeclarationId = data.vat.declarations[data.vat.declarations.length - 1].id;
  sortVatDeclarations();
  saveData(false);
}

function sortVatDeclarations() {
  ensureVatStructures();
  data.vat.declarations.sort((a, b) => {
    const aDate = `${a.startDate || ''}`;
    const bDate = `${b.startDate || ''}`;
    return aDate.localeCompare(bDate);
  });
}

function syncVatDeclarationPeriod(index) {
  const row = data.vat.declarations[index];
  if (!row) return;
  const bounds = getQuarterBounds(row.year, row.quarter);
  row.startDate = bounds.start;
  row.endDate = bounds.end;
  if (!row.dueDate) row.dueDate = defaultQuarterDueDate(row.year, row.quarter);
  sortVatDeclarations();
  saveData(false);
}

async function deleteVatDeclaration(index) {
  if (!await BastUI.confirm('Supprimer cette déclaration TVA ?',{type:'danger',title:'Supprimer la déclaration TVA'})) return;
  notifyPortalBusinessChange('Déclaration TVA supprimée');
  data.vat.declarations.splice(index, 1);
  saveData(false);
}


function toggleVatDeclarationExpanded(id) {
  expandedVatDeclarationId = expandedVatDeclarationId === id ? '' : id;
  render();
}

function toggleVatExtraCodes(id) {
  const dec = (data.vat?.declarations || []).find(item => item.id === id);
  if (!dec || dec.closed) return;
  dec.showExtraCodes = !dec.showExtraCodes;
  saveData(false);
}

function setVatClosed(index, checked) {
  const dec = data.vat.declarations[index];
  if (!dec) return;
  dec.closed = !!checked;
  if (dec.closed) {
    dec.showExtraCodes = false;
  }
  saveData(false);
}

function isDateInRange(value, startDate, endDate) {
  if (!value) return false;
  return value >= startDate && value <= endDate;
}

function getClosedVatDeclarationForDate(value) {
  if (!value || !data.vat || !Array.isArray(data.vat.declarations)) return null;
  return data.vat.declarations.find(dec => {
    if (!dec || !dec.closed) return false;
    const bounds = getQuarterBounds(dec.year, dec.quarter);
    return isDateInRange(value, dec.startDate || bounds.start, dec.endDate || bounds.end);
  }) || null;
}

function getVatLockMessage(dec) {
  return `Cette ligne appartient à la période TVA ${quarterLabel(dec.year, dec.quarter)} clôturée. Décoche « Clôturé » dans l’onglet TVA pour modifier les ventes ou achats de cette période.`;
}

function updateAccountingRowField(collection, index, field, value, options = {}) {
  notifyPortalBusinessChange('Écriture comptable modifiée');
  const row = data[collection]?.[index];
  if (!row) return false;

  const currentLockedDec = getClosedVatDeclarationForDate(row.date || '');
  if (currentLockedDec) {
    alert(getVatLockMessage(currentLockedDec));
    render();
    return false;
  }

  if (field === 'date') {
    const targetLockedDec = getClosedVatDeclarationForDate(value || '');
    if (targetLockedDec) {
      alert(getVatLockMessage(targetLockedDec));
      render();
      return false;
    }
  }

  if (options.type === 'number') {
    row[field] = parseFloat(value) || 0;
  } else if (options.type === 'boolean') {
    row[field] = value === true || value === 'true';
  } else {
    row[field] = value;
  }

  if (options.sort) sortByDate(data[collection]);
  saveData(false);
  if (collection === 'purchases') syncPurchasesToChantiers(false);
  return true;
}

async function deleteAccountingRow(collection, index) {
  const row = data[collection]?.[index];
  const lockedDec = getClosedVatDeclarationForDate(row?.date || '');
  if (lockedDec) {
    alert(getVatLockMessage(lockedDec));
    return;
  }
  if (!await BastUI.confirm('Placer cette ligne dans la corbeille ?',{type:'danger',title:'Mettre la ligne à la corbeille',confirmLabel:'Mettre à la corbeille'})) return;
  BastTrash.add({module:'Comptabilité',type:'Écriture',label:`${row?.date||''} ${row?.description||row?.client||''}`.trim()||'Écriture comptable',storageKey:STORAGE_KEY,path:[collection],item:row});
  notifyPortalBusinessChange('Écriture comptable supprimée');
  data[collection].splice(index, 1);
  saveData(false);
  if (collection === 'purchases') syncPurchasesToChantiers(false);
}

function getPeriodSales(startDate, endDate) {
  return data.sales.filter(row => isDateInRange(row.date, startDate, endDate));
}

function getPeriodPurchases(startDate, endDate) {
  return data.purchases.filter(row => isDateInRange(row.date, startDate, endDate));
}

function computeVatDeclaration(dec, previousCredit = 0) {
  const startDate = dec.startDate || getQuarterBounds(dec.year, dec.quarter).start;
  const endDate = dec.endDate || getQuarterBounds(dec.year, dec.quarter).end;
  const salesRows = getPeriodSales(startDate, endDate);
  const purchaseRows = getPeriodPurchases(startDate, endDate);
  const investmentRows = data.investments.filter(row =>
    isDateInRange(row.date, startDate, endDate)
  );

  const deductibleVat = data.purchases
    .map((row, i) => ({ row, i }))
    .filter(({ row }) => isDateInRange(row.date, startDate, endDate) && row.deductible)
    .reduce((sum, { i }) => sum + purchaseVatDisplay(i), 0);

  return { startDate, endDate, ...BastVatDeclaration.compute({ declaration: dec, sales: salesRows,
    purchases: purchaseRows, investments: investmentRows, previousCredit,
    deductiblePurchaseVat: deductibleVat, vatExempt: isVatExempt() }) };
}

function getVatSituationText(dec, computed, outstanding) {
  const parts = [];
  if (computed.dueAmount > 0) {
    if (dec.paid && outstanding <= 0.009) {
      parts.push(`TVA payée : ${money(toNumber(dec.paymentAmount) || computed.dueAmount)}`);
    } else if (dec.paid && outstanding > 0.009) {
      parts.push(`TVA partiellement payée : ${money(dec.paymentAmount)} / solde ${money(outstanding)}`);
    } else {
      parts.push(`TVA à payer : ${money(computed.dueAmount)}`);
    }
  }
  if (computed.creditAmount > 0) {
    parts.push(dec.reimbursementRequested
      ? `Crédit TVA avec remboursement demandé : ${money(computed.creditAmount)}`
      : `Crédit TVA à reporter : ${money(computed.creditAmount)}`);
  }
  if (!parts.length) parts.push('TVA équilibrée');
  return parts.join(' · ');
}

function computeVatLedger() {
  ensureVatStructures();
  sortVatDeclarations();
  return BastVatDeclaration.ledger(data.vat.declarations, data.settings.vatCarryover, computeVatDeclaration);
}

function totals() {
  const currentYear = parseInt(data.company.period, 10) || new Date().getFullYear();
  // Le bilan doit reprendre la situation réellement ouverte du suivi TVA,
  // et non recalculer une TVA annuelle en soustrayant simplement les paiements.
  const vatLedger = isVatExempt() ? null : computeVatLedger();
  return BastAccountingSummary.summarize({
    data,
    currentYear,
    vatExempt: isVatExempt(),
    isPurchaseVatRecoverable,
    vatLedger,
  });
}

function setField(path, value) {
  // Les paramètres sont de vraies données métier : signaler la modification
  // au portail afin que la disquette propose bien une synchronisation Cloudflare.
  notifyPortalBusinessChange('Paramètre comptable modifié');
  const keys = path.split('.');
  let ref = data;
  for (let i = 0; i < keys.length - 1; i++) ref = ref[keys[i]];
  ref[keys[keys.length - 1]] = value;
  saveData(false);
}

function rowsByNewestDate(rows) {
  // Conserver l’index de stockage pour que les actions ciblent la bonne écriture.
  return rows.map((row, index) => ({ row, index })).sort((a, b) => {
    const left = String(a.row.date || '');
    const right = String(b.row.date || '');
    return right.localeCompare(left) || a.index - b.index;
  });
}

function sortByDate(array) {
  array.sort((a, b) => {
    if (!a.date) return 1;
    if (!b.date) return -1;
    return new Date(b.date) - new Date(a.date); // + récent en haut
  });
}

function addRow(key, row) {
  notifyPortalBusinessChange('Ligne comptable ajoutée');
  if (key === 'purchases' && row && !row._id) {
    row._id = `purchase-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    row.chantierClientName = row.chantierClientName || '';
    row.chantierSiteName = row.chantierSiteName || '';
  }
  data[key].push(row);

  // Tri automatique
  if (key === 'purchases' || key === 'sales') {
    sortByDate(data[key]);
  }

  saveData(false);
  if (key === 'purchases') syncPurchasesToChantiers(false);
}

async function deleteRow(key, index) {
  if ((key === 'sales' || key === 'purchases') && getClosedVatDeclarationForDate(data[key]?.[index]?.date || '')) {
    alert(getVatLockMessage(getClosedVatDeclarationForDate(data[key]?.[index]?.date || '')));
    return;
  }
  if (!await BastUI.confirm('Placer cette ligne dans la corbeille ?',{type:'danger',title:'Mettre la ligne à la corbeille',confirmLabel:'Mettre à la corbeille'})) return;
  BastTrash.add({module:'Comptabilité',type:'Écriture',label:`${data[key]?.[index]?.date||''} ${data[key]?.[index]?.description||data[key]?.[index]?.client||''}`.trim()||'Ligne comptable',storageKey:STORAGE_KEY,path:[key],item:data[key][index]});
  notifyPortalBusinessChange('Ligne comptable supprimée');
  data[key].splice(index, 1);
  saveData(false);
}

function renderTabs() {
  const tabs = document.getElementById('tabs');
  const visiblePages = pageDefs.filter(page => !(isVatExempt() && page.key === 'vat'));
  tabs.innerHTML = visiblePages.map(page => `
        <button class="tab ${activePage === page.key ? 'active' : ''}" onclick="activePage='${page.key}'; render()">${page.label}</button>
      `).join('');
}

function renderPages() {
  const wrap = document.getElementById('pages');
  const restoreInput = window.BastInputFocus?.capture(wrap);
  wrap.innerHTML = `
        ${renderDashboard()}
        ${renderSales()}
        ${renderPurchases()}
        ${renderVat()}
        ${renderInvestments()}
        ${renderAssets()}
        ${activePage === 'assets' ? renderAmortizationCheck() : ''}
        ${renderStock()}
        ${renderLosses()}
        ${renderKm()}
        ${renderPrivateMovements()}
        ${renderLoans()}
        ${renderResult()}
        ${renderBalance()}
        ${renderGoogleDrive()}
        ${renderSettings()}
      `;
  const importForm=document.getElementById('loanImportForm');
  if(importForm)updateLoanDates(importForm);
  restoreInput?.();
}

function renderDashboard() {
  const t = totals();
  return `
        <section class="page two-cols ${activePage === 'dashboard' ? 'active' : ''}">
          <div class="card">
            <div class="section-head">
              <div>
                <h2>Vue d'ensemble</h2>
              </div>
            </div>
            <div class="grid-2">
              <div class="muted-box">
                <strong>Société :</strong> ${escapeHtml(data.company.name || '—')}<br>
                <strong>Période :</strong> ${escapeHtml(data.company.period)}<br>
                <strong>Régime TVA :</strong> ${escapeHtml(getVatRegimeLabel())}<br>
                <strong>Lignes achats :</strong> ${data.purchases.length}<br>
                <strong>Lignes ventes :</strong> ${data.sales.length}<br>
                <strong>Investissements :</strong> ${t.investmentComputed.length}<br>
                <strong>Immobilisations manuelles :</strong> ${data.assets.length}<br>
                <strong>Km encodés :</strong> ${num(t.kmTotal, 0)} km<br>
                <strong>Prélèvements de l'exploitant :</strong> ${money(t.ownerAccountBalance)}
              </div>
              <div class="muted-box">
                <strong>TVA ventes :</strong> ${money(t.salesVat)}<br>
                <strong>TVA achats récupérable :</strong> ${money(t.purchasesVat)}<br>
                <strong>Report TVA :</strong> ${money(data.settings.vatCarryover)}<br>
                <strong>Stock estimé :</strong> ${money(t.stockValue)}
              </div>
            </div>
          </div>
          <div class="card">
            <div class="section-head"><h3>Contrôle rapide</h3></div>
            <div class="kv"><span>TVA nette</span><span class="${t.netVat > 0 ? 'status-bad' : 'status-good'}">${money(t.netVat)}</span></div>
            <div class="kv"><span>Actif simplifié</span><span>${money(t.assetsSide)}</span></div>
            <div class="kv"><span>Passif simplifié</span><span>${money(t.liabilitiesSide)}</span></div>
            <div class="kv"><span>Écart bilan</span><span class="${Math.abs(t.assetsSide - t.liabilitiesSide) < 0.01 ? 'status-good' : 'status-bad'}">${money(t.assetsSide - t.liabilitiesSide)}</span></div>
            <div class="kv">
  <span>Résultat estimé</span>
  <span class="${t.estimatedProfit >= 0 ? 'status-good' : 'status-bad'}">
    ${money(t.estimatedProfit)}
  </span>
</div>
          </div>
        </section>
      `;
}

function renderSales() {
  const t = totals();
  return renderTablePage({
    key: 'sales',
    title: 'Journal des ventes',
    hint: '',
    addLabel: 'Ajouter une vente',
    onAdd: `addRow('sales', { date: '', client: '', invoiceNumber: '', rate: ${isVatExempt() ? 0 : 21}, tvac: 0, documentType: 'invoice', documentStatus: 'sent' })`,
    tableAttrs: `class="table-sales"`,
    headers: ['Date', 'Client', 'N° Facture', 'Type', 'Taux TVA', 'TVAC', 'HTVA', 'TVA', 'Facture', ''],
    rows: data.sales.map((row, i) => {
      const hasInvoiceNumber = String(row.invoiceNumber || '').trim();
      const invoiceButton = hasInvoiceNumber
        ? `<div class="invoice-actions">
             <button type="button" class="invoice-action-icon-btn" data-bast-iconified="1" title="Aperçu" aria-label="Aperçu" onclick="openSalesInvoicePreview('${escapeAttr(row.invoiceNumber || '')}', '${escapeAttr(row.client || '')}', '${escapeAttr(row.date || '')}')"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/></svg></button>
             <button type="button" class="invoice-action-icon-btn" data-bast-iconified="1" title="Télécharger le PDF" aria-label="Télécharger le PDF" onclick="downloadSalesInvoicePdf(${i})"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg></button>
             <button type="button" class="invoice-action-icon-btn" data-bast-iconified="1" title="Rattacher un PDF" aria-label="Rattacher un PDF" onclick="pickSalesInvoicePdf(${i})"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m8 13 7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9m-6 12 8-8"/></svg></button>
           </div>`
        : '<span class="hint">&mdash;</span>';
      const lockedDec = getClosedVatDeclarationForDate(row.date || '');
      const locked = !!lockedDec;
      const lockAttr = locked ? 'disabled title="Période TVA clôturée"' : '';
      const vatRateAttr = (locked || isVatExempt()) ? 'disabled title="' + (isVatExempt() ? 'Régime exonéré TVA – taux forcé à 0 %' : 'Période TVA clôturée') + '"' : '';
      return `
  <tr ${locked ? 'title="Période TVA clôturée : ligne verrouillée"' : ''}>
    <td><input type="date" value="${escapeAttr(row.date)}" ${lockAttr} onchange="updateAccountingRowField('sales', ${i}, 'date', this.value, { sort: true })"></td>
    <td><input value="${escapeAttr(row.client)}" ${lockAttr} onchange="updateAccountingRowField('sales', ${i}, 'client', this.value)"></td>
    <td><input value="${escapeAttr(row.invoiceNumber || '')}" ${lockAttr} onchange="updateAccountingRowField('sales', ${i}, 'invoiceNumber', this.value)"></td>
    <td>${escapeHtml(getInvoiceImportTypeLabel(row))}</td>
    <td><input type="number" step="0.01" value="${num(isVatExempt() ? 0 : row.rate)}" ${vatRateAttr} onchange="updateAccountingRowField('sales', ${i}, 'rate', this.value, { type: 'number' })"></td>
    <td><input type="number" step="0.01" value="${num(salesRowTvac(row))}" ${lockAttr} onchange="updateAccountingRowField('sales', ${i}, 'tvac', this.value, { type: 'number' })"></td>
    <td>${money(salesRowNet(row))}</td>
    <td>${money(salesRowVat(row))}</td>
    <td>${invoiceButton}</td>
    <td><button class="delete-icon-btn" title="Supprimer" aria-label="Supprimer" ${locked ? 'disabled' : ''} onclick="deleteAccountingRow('sales', ${i})"><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button></td>
  </tr>
`}).join(''),
    footer: `
  <div class="kv"><span>Total ventes HTVA</span><span>${money(t.salesNet)}</span></div>
  <div class="kv"><span>Total TVA ventes</span><span>${money(t.salesVat)}</span></div>
`
  });
}

function renderPurchases() {
  const t = totals();
  return `
    <section class="page ${activePage === 'purchases' ? 'active' : ''}">
      <div class="card">
        <div class="section-head">
          <div>
            <h2>Journal des achats</h2>
            <div class="hint">Chaque ligne garde le montant HTVA, le taux, le caractère déductible de la TVA et le PDF de la facture si disponible.</div>
          </div>
          <div class="inline-actions">
            <button class="primary" onclick="addRow('purchases', { date: '', supplier: '', invoiceNumber: '', rate: 21, htva: 0, category: 'frais_generaux', deductible: ${isVatExempt() ? false : true}, pdfFileId: '', pdfFileName: '' })">Ajouter un achat</button>
            <button type="button" onclick="loadPurchasePdfDriveFiles(true).then(() => render())">Actualiser les PDF</button>
          </div>
        </div>

        ${isVatExempt() ? `<div class="muted-box" style="margin-bottom:14px;"><strong>Régime exonéré TVA – article 44 :</strong> la TVA des achats n’est pas récupérable et est incluse automatiquement dans la charge professionnelle (TVAC).</div>` : (isVatMixed() ? `<div class="muted-box" style="margin-bottom:14px;"><strong>Régime mixte :</strong> choisis Oui ou Non pour la récupération de TVA sur chaque achat selon son affectation.</div>` : '')}

        <div style="overflow:auto;">
          <table class="table-purchases" style="table-layout:fixed; width:100%;">
            <colgroup>
  <col style="width: 115px;">   <!-- Date -->
  <col style="width: 170px;">   <!-- Fournisseur -->
  <col style="width: 135px;">   <!-- N° facture -->
  <col style="width: 85px;">    <!-- Type -->
  <col style="width: 70px;">    <!-- TVA -->
  <col style="width: 90px;">    <!-- HTVA -->
  <col style="width: 75px;">    <!-- Déductible -->
  <col style="width: 80px;">    <!-- TVA récup -->
  <col style="width: 85px;">    <!-- TVAC -->
  <col style="width: 82px;">    <!-- Aperçu -->
  <col style="width: 36px;">    <!-- Corbeille -->
</colgroup>
            <thead>
              <tr>
                <th>Date</th>
                <th>Fournisseur</th>
                <th>N° Facture</th>
                <th>Type</th>
                <th>Taux TVA</th>
                <th>HTVA</th>
                <th>Déductible TVA</th>
                <th>TVA récup.</th>
                <th>TVAC</th>
                <th>Facture PDF</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${data.purchases.map((row, i) => {
    const linkedPdf = getPurchasePdfFileById(row.pdfFileId) || (row.pdfFileId ? { id: row.pdfFileId, name: row.pdfFileName || 'PDF lié' } : null);
    const lockedDec = getClosedVatDeclarationForDate(row.date || '');
    const locked = !!lockedDec;
    const lockAttr = locked ? 'disabled title="Période TVA clôturée"' : '';
    const deductibleAttr = (locked || isVatExempt()) ? 'disabled title="' + (isVatExempt() ? 'TVA non récupérable sous le régime article 44' : 'Période TVA clôturée') + '"' : '';
    const effectiveDeductible = isPurchaseVatRecoverable(row);
    return `
                <tr ${locked ? 'title="Période TVA clôturée : ligne verrouillée"' : ''}>
                  <td><input type="date" value="${escapeAttr(row.date)}" ${lockAttr} onchange="updateAccountingRowField('purchases', ${i}, 'date', this.value, { sort: true })"></td>
                  <td><input value="${escapeAttr(row.supplier)}" ${lockAttr} onchange="updateAccountingRowField('purchases', ${i}, 'supplier', this.value)"></td>
                  <td><input value="${escapeAttr(row.invoiceNumber || '')}" ${lockAttr} onchange="updateAccountingRowField('purchases', ${i}, 'invoiceNumber', this.value)"></td>
                  <td>
                    <select ${lockAttr} onchange="updateAccountingRowField('purchases', ${i}, 'category', this.value)">
                      <option value="marchandise" ${row.category === 'marchandise' ? 'selected' : ''}>Marchandise</option>
                      <option value="frais_generaux" ${(row.category || 'frais_generaux') === 'frais_generaux' ? 'selected' : ''}>Frais généraux</option>
                    </select>
                  </td>
                  <td><input type="number" step="0.01" value="${num(row.rate)}" ${lockAttr} onchange="updateAccountingRowField('purchases', ${i}, 'rate', this.value, { type: 'number' })"></td>
                  <td><input type="number" step="0.01" value="${num(row.htva)}" ${lockAttr} onchange="updateAccountingRowField('purchases', ${i}, 'htva', this.value, { type: 'number' })"></td>
                  <td>
                    <select ${deductibleAttr} onchange="updateAccountingRowField('purchases', ${i}, 'deductible', this.value, { type: 'boolean' })">
                      <option value="true" ${effectiveDeductible ? 'selected' : ''}>Oui</option>
                      <option value="false" ${!effectiveDeductible ? 'selected' : ''}>Non</option>
                    </select>
                  </td>
                  <td>${money(effectiveDeductible ? purchaseVatDisplay(i) : 0)}</td>
                  <td>${money(rowHtvaToTvac(row.htva, row.rate))}</td>
                  <td>
  ${linkedPdf
        ? `
        <div class="invoice-actions">
        <button
          type="button"
          class="invoice-action-icon-btn" data-bast-iconified="1"
          title="Aperçu du PDF"
          aria-label="Aperçu du PDF"
          onclick='openPurchasePdf(${JSON.stringify(linkedPdf.id)})'
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/></svg>
        </button>
        <button type="button" class="invoice-action-icon-btn" data-bast-iconified="1" title="Télécharger le PDF" aria-label="Télécharger le PDF" onclick="downloadPurchaseInvoicePdf(${i})"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg></button>
        </div>
      `
        : `
        <button
          type="button"
          class="invoice-action-icon-btn" data-bast-iconified="1"
          title="Ajouter un PDF"
          aria-label="Ajouter un PDF"
          ${locked ? 'disabled' : ''}
          onclick="pickPurchasePdf(${i})"
        >
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m8 13 7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9m-6 12 8-8"/></svg>
        </button>
      `
      }
</td>
                  <td><button class="delete-icon-btn" title="Supprimer" aria-label="Supprimer" ${locked ? 'disabled' : ''} onclick="deleteAccountingRow('purchases', ${i})"><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button></td>
                </tr>
              `}).join('')}
            </tbody>
          </table>
        </div>

        <div style="margin-top: 14px;">
          <div class="kv"><span>Total achats en charges</span><span>${money(t.purchasesNet)}</span></div>
          <div class="kv"><span>dont frais généraux</span><span>${money(t.purchasesGeneralNet)}</span></div>
          <div class="kv"><span>dont marchandises</span><span>${money(t.purchasesMerchandiseNet)}</span></div>
          <div class="kv"><span>Total TVA récupérable</span><span>${money(t.purchasesVat)}</span></div>
        </div>
      </div>

      <div class="card">
        <details ${purchasePdfPanelOpen ? 'open' : ''} ontoggle="setPurchasePdfPanelOpen(this.open)">
          <summary style="display:flex;align-items:center;justify-content:space-between;gap:16px;cursor:pointer;list-style:none;user-select:none;">
            <div>
              <h3 style="margin:0;">Factures PDF d’achat sur Cloudflare</h3>
              <div class="hint" style="margin-top:4px;">${purchasePdfDriveFiles.length} fichier${purchasePdfDriveFiles.length > 1 ? 's' : ''} disponible${purchasePdfDriveFiles.length > 1 ? 's' : ''}, classé${purchasePdfDriveFiles.length > 1 ? 's' : ''} par année.</div>
            </div>
            <span aria-hidden="true" style="font-size:1.25rem;color:#64748b;">▾</span>
          </summary>

          <div style="padding-top:16px;margin-top:14px;border-top:1px solid #e2e8f0;">
            <div class="section-head" style="margin-bottom:0;">
              <div class="hint">Liste des PDF ajoutés depuis les lignes d’achat. Tu peux les consulter ou les supprimer.</div>
              <button type="button" onclick="loadPurchasePdfDriveFiles(true).then(() => render())">Actualiser</button>
            </div>
            ${renderPurchasePdfList()}
          </div>
        </details>
      </div>
    </section>
  `;
}

function investmentVatCells(row) {
  if(isVatExempt())return '<td>Non applicable</td><td>—</td>';
  const {vat,tvac}=BastVatOrigin.investment(row);
  return `<td class="investment-tax">${money(vat)}</td><td class="investment-tax">${money(tvac)}</td>`;
}

function renderInvestments() {
  const t = totals();
  return renderTablePage({
    key: 'investments',
    title: 'Investissements',
    hint: isVatExempt() ? 'Activité exonérée. La TVA récupérable ne s’applique pas.' : 'TVA et TVAC sur la base HTVA encodée, au taux de la déclaration (21 % par défaut). Le détail par trimestre figure dans TVA.',
    addLabel: 'Ajouter un investissement',
    onAdd: `addRow('investments', { date: '', supplier: '', invoiceNumber: '', description: '', amount: 0, durationMonths: 60 })`,
    tableAttrs: `style="table-layout:fixed; width:100%;"`,
    colgroup: `
    <colgroup>
      <col style="width: 110px;">
      <col style="width: 110px;">
      <col style="width: 100px;">
      <col style="width: 180px;">
      <col style="width: 90px;">
      <col style="width: 108px;">
      <col style="width: 108px;">
      <col style="width: 75px;">
      <col style="width: 75px;">
      <col style="width: 75px;">
      <col style="width: 75px;">
      <col style="width: 75px;">
    </colgroup>
  `,
    headers: ['Date achat', 'Fournisseur', 'N° facture', 'Description', 'Montant HTVA', 'TVA récupérable', 'Montant TVAC', 'Durée (mois)', 'Amorti année', 'Amorti total', 'Valeur restante', ''],

    rows: rowsByNewestDate(t.investmentComputed).map(({ row, index: i }) => `
      <tr>
  <tr>
  <td><input type="date" value="${escapeAttr(row.date)}" onchange="data.investments[${i}].date=this.value; saveData(false)"></td>

  <td><input value="${escapeAttr(data.investments[i].supplier || '')}" onchange="data.investments[${i}].supplier=this.value; saveData(false)"></td>

  <td><input value="${escapeAttr(data.investments[i].invoiceNumber || '')}" onchange="data.investments[${i}].invoiceNumber=this.value; saveData(false)"></td>

  <td><input value="${escapeAttr(data.investments[i].description || '')}" onchange="data.investments[${i}].description=this.value; saveData(false)"></td>

  <td><input type="number" step="0.01" value="${num(row.amount)}" onchange="data.investments[${i}].amount=parseFloat(this.value)||0; saveData(false)"></td>
  ${investmentVatCells(data.investments[i])}

  <td><input type="number" min="1" step="1" value="${parseInt(row.durationMonths || 60, 10)}" onchange="data.investments[${i}].durationMonths=parseInt(this.value,10)||1; saveData(false)"></td>

  <td>${money(row.amortYear)}</td>
  <td>${money(row.amortTotal)}</td>
  <td>${money(row.netValue)}</td>

  <td><button class="delete-icon-btn" title="Supprimer" aria-label="Supprimer" onclick="deleteRow('investments', ${i})"><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button></td>
</tr>
</tr>
    `).join('') || `<tr><td colspan="8">Aucun investissement encodé.</td></tr>`,
    footer: `
      <div class="kv"><span>Total investissements HTVA</span><span>${money(t.investmentComputed.reduce((sum, row) => sum + row.amount, 0))}</span></div>
      <div class="kv"><span>Total amortissements investissements de l'année</span><span>${money(t.investmentComputed.reduce((sum, row) => sum + row.amortYear, 0))}</span></div>
      <div class="kv"><span>Total amorti cumulé investissements</span><span>${money(t.investmentComputed.reduce((sum, row) => sum + row.amortTotal, 0))}</span></div>
    `
  });
}

function renderAssets() {
  const t = totals();
  return renderTablePage({
    key: 'assets',
    title: 'Immobilisations',
    hint: 'Encodage direct des investissements et immobilisations.',
    addLabel: 'Ajouter une immobilisation',
    onAdd: `addRow('assets', { date: '', supplier: '', invoiceNumber: '', description: '', label: '', amount: 0, durationMonths: 60 })`,
    headers: ['Date', 'Libellé', 'Fournisseur', 'Montant HTVA', 'Durée (mois)', 'Amorti année', 'Amorti total', 'Valeur nette', ''],
    rows: t.assetsComputed.map((row) => {
      const i = row.sourceIndex;

      return `
    <tr>
      <td>
        <input
          type="date"
          value="${escapeAttr(row.date)}"
          onchange="data.assets[${i}].date=this.value; saveData(false)"
        >
      </td>

      <td>
        <input
          value="${escapeAttr(row.label)}"
          onchange="data.assets[${i}].label=this.value; saveData(false)"
        >
      </td>

      <td>
        <input
          value="${escapeAttr(row.supplier)}"
          onchange="data.assets[${i}].supplier=this.value; saveData(false)"
        >
      </td>

      <td>
        <input
          type="number"
          step="0.01"
          value="${num(row.amount)}"
          onchange="data.assets[${i}].amount=parseFloat(this.value)||0; saveData(false)"
        >
      </td>

      <td>
        <input
          type="number"
          min="1"
          step="1"
          value="${parseInt(row.durationMonths || 60, 10)}"
          onchange="data.assets[${i}].durationMonths=parseInt(this.value,10)||1; saveData(false)"
        >
      </td>

      <td>${money(row.amortYear)}</td>
      <td>${money(row.amortTotal)}</td>
      <td>${money(row.netValue)}</td>

      <td>
        <button
          class="delete-icon-btn"
          title="Supprimer"
          aria-label="Supprimer"
          onclick="deleteRow('assets', ${i})"
        ><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button>
      </td>
    </tr>
  `;
    }).join('') || `<tr><td colspan="9">Aucune immobilisation encodée.</td></tr>`,
    footer: `
      <div class="kv"><span>Total immobilisations</span><span>${money(t.assetsComputed.reduce((sum, row) => sum + row.amount, 0))}</span></div>
<div class="kv"><span>Amortissement annuel</span><span>${money(t.assetsComputed.reduce((sum, row) => sum + row.amortYear, 0))}</span></div>
<div class="kv"><span>Amortissement cumulé</span><span>${money(t.assetsComputed.reduce((sum, row) => sum + row.amortTotal, 0))}</span></div>
<div class="kv"><span>Valeur nette</span><span>${money(t.assetsComputed.reduce((sum, row) => sum + row.netValue, 0))}</span></div>
    `
  });
}

function renderStock() {
  const t = totals();
  return renderTablePage({
    key: 'stock',
    title: 'Stock matériaux',
    hint: 'Le stock est valorisé en quantité x prix unitaire.',
    addLabel: 'Ajouter une ligne de stock',
    onAdd: `addRow('stock', { label: '', quantity: 0, unitPrice: 0 })`,
    headers: ['Libellé', 'Quantité', 'Prix unitaire', 'Valeur', ''],
    rows: data.stock.map((row, i) => `
          <tr>
            <td><input value="${escapeAttr(row.label)}" onchange="data.stock[${i}].label=this.value; saveData(false)"></td>
            <td><input type="number" step="0.01" value="${num(row.quantity)}" onchange="data.stock[${i}].quantity=parseFloat(this.value)||0; saveData(false)"></td>
            <td><input type="number" step="0.01" value="${num(row.unitPrice, 4)}" onchange="data.stock[${i}].unitPrice=parseFloat(this.value)||0; saveData(false)"></td>
            <td>${money(toNumber(row.quantity) * toNumber(row.unitPrice))}</td>
            <td><button class="delete-icon-btn" title="Supprimer" aria-label="Supprimer" onclick="deleteRow('stock', ${i})"><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button></td>
          </tr>
        `).join(''),
    footer: `<div class="kv"><span>Valeur totale du stock</span><span>${money(t.stockValue)}</span></div>`
  });
}

function renderLosses() {
  const t = totals();
  return renderTablePage({
    key: 'losses',
    title: 'Taxes et cotisations',
    hint: 'Cotisations sociales : gardent la mécanique d’exonération. Taxes sans TVA : reprises en 64. Frais financiers : repris en 65. Charges exceptionnelles : reprises en 66.',
    addLabel: 'Ajouter une ligne',
    onAdd: `addRow('losses', { date: '', type: 'cotisations_sociales', label: '', quantity: 1, unitPrice: 0 })`,
    headers: ['Date', 'Type', 'Libellé', 'Quantité', 'Montant unitaire', 'Total', ''],
    rows: rowsByNewestDate(data.losses).map(({ row, index: i }) => `
          <tr>
            <td><input type="date" value="${escapeAttr(row.date)}" onchange="data.losses[${i}].date=this.value; saveData(false)"></td>
            <td>${renderLossTypeSelect(row, i)}</td>
            <td><input value="${escapeAttr(row.label)}" onchange="data.losses[${i}].label=this.value; saveData(false)"></td>
            <td><input type="number" step="0.01" value="${num(row.quantity)}" onchange="data.losses[${i}].quantity=parseFloat(this.value)||0; saveData(false)"></td>
            <td><input type="number" step="0.01" value="${num(row.unitPrice)}" onchange="data.losses[${i}].unitPrice=parseFloat(this.value)||0; saveData(false)"></td>
            <td>${money(toNumber(row.quantity) * toNumber(row.unitPrice))}</td>
            <td><button class="delete-icon-btn" title="Supprimer" aria-label="Supprimer" onclick="deleteRow('losses', ${i})"><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button></td>
          </tr>
        `).join(''),
    footer: `
      <div class="kv"><span>Cotisations sociales</span><span>${money(t.socialContributionsTotal)}</span></div>
      <div class="kv"><span>64 – Taxes sans TVA récupérable</span><span>${money(t.otherTaxesTotal)}</span></div>
      <div class="kv"><span>65 – Frais financiers / banque</span><span>${money(t.financialChargesTotal-t.loanInterest)}</span></div>
      <div class="kv"><span>66 – Charges exceptionnelles</span><span>${money(t.exceptionalChargesTotal)}</span></div>
      <div class="kv"><span>Total onglet</span><span>${money(t.lossesTotal)}</span></div>
    `
  });
}

let kmYear = String(new Date().getFullYear());
let kmEditor = null;
const kmOpenGroups = new Set();
const kmTypeLabels = { client: 'Client', supplier: 'Fournisseur', other: 'Autre' };
const kmFormat = value => toNumber(value).toLocaleString('fr-BE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function kmNames(type) {
  const names = data.km.filter(r => (r.partyType || 'other') === type).map(r => r.partyName);
  try {
    const key = type === 'client' ? (window.BastComptaStorageKeys?.documents || 'devis-facture-style-vrai-document')
      : (window.BastComptaStorageKeys?.suppliers || 'bastcompta-fournisseurs-v1');
    const source = JSON.parse(localStorage.getItem(key) || '{}');
    if (type !== 'other') names.push(...(source[type === 'client' ? 'clients' : 'suppliers'] || []).map(r => r.name));
  } catch (error) { console.warn('Liste des contacts indisponible', error); }
  return [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))].sort((a,b) => a.localeCompare(b,'fr'));
}

function startKmEditor(index = -1) {
  kmEditor = { index, row: index >= 0 ? { ...data.km[index] } : {
    date: `${kmYear === 'undated' ? new Date().getFullYear() : kmYear}-${String(new Date().getMonth()+1).padStart(2,'0')}-${String(new Date().getDate()).padStart(2,'0')}`,
    partyType: 'client', partyName: '', reason: '', km: 0, trips: 1, roundTrip: false
  } };
  render();
  document.getElementById('kmPartyName')?.focus();
}

function changeKmType(type) {
  kmEditor.row.partyType = type;
  const input = document.getElementById('kmPartyName');
  input.value = '';
  document.getElementById('kmNameOptions').innerHTML = kmNames(type).map(name => `<option value="${escapeAttr(name)}"></option>`).join('');
}

function submitKmEditor(event) {
  event.preventDefault();
  const form = event.target.elements;
  const row = { ...kmEditor.row, date: form.kmDate.value, partyType: form.kmType.value,
    partyName: form.kmPartyName.value.trim(), reason: form.kmReason.value.trim(),
    km: Math.max(0, toNumber(form.kmDistance.value)), roundTrip: form.kmRoundTrip.checked };
  if (!row.partyName || !row.reason) return;
  // Réutiliser l’orthographe du contact existant pour éviter des groupes en double.
  row.partyName = kmNames(row.partyType).find(name => name.toLocaleLowerCase('fr') === row.partyName.toLocaleLowerCase('fr')) || row.partyName;
  notifyPortalBusinessChange('Déplacement enregistré');
  if (kmEditor.index >= 0) data.km[kmEditor.index] = row;
  else data.km.push(row);
  kmYear = row.date.slice(0,4);
  kmEditor = null;
  saveData(false);
}

function renderKmEditor() {
  if (!kmEditor) return '';
  const row = kmEditor.row;
  const type = row.partyType || 'other';
  return `<form class="km-editor" onsubmit="submitKmEditor(event)">
    <h3>${kmEditor.index >= 0 ? 'Modifier le déplacement' : 'Nouveau déplacement'}</h3>
    <div class="km-fields">
      <label>Date<input name="kmDate" type="date" required value="${escapeAttr(row.date || '')}"></label>
      <label>Catégorie<select name="kmType" onchange="changeKmType(this.value)">${Object.entries(kmTypeLabels).map(([key,label]) => `<option value="${key}" ${type === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <label>Client, fournisseur ou autre<input id="kmPartyName" name="kmPartyName" list="kmNameOptions" required value="${escapeAttr(row.partyName || '')}" placeholder="Choisir ou saisir un nouveau nom" autocomplete="off"></label>
      <label>Raison du déplacement<input name="kmReason" required value="${escapeAttr(row.reason ?? row.route ?? '')}"></label>
      <label>Km aller<input name="kmDistance" type="number" min="0" step="0.01" required value="${toNumber(row.km)}"></label>
      <label class="km-checkbox"><input name="kmRoundTrip" type="checkbox" ${row.roundTrip === true ? 'checked' : ''}> Aller-retour</label>
    </div>
    <datalist id="kmNameOptions">${kmNames(type).map(name => `<option value="${escapeAttr(name)}"></option>`).join('')}</datalist>
    ${row.person ? `<p class="hint">Personne (ancien encodage) : ${escapeHtml(row.person)}</p>` : ''}
    ${toNumber(row.trips || 1) !== 1 ? `<p class="hint">Ancien encodage : ${kmFormat(row.trips)} déplacements. Ce multiplicateur est conservé.</p>` : ''}
    <div class="inline-actions"><button class="primary" type="submit">Enregistrer le déplacement</button><button type="button" onclick="kmEditor=null; render()">Annuler</button></div>
  </form>`;
}

const kmDrafts = new Map();
let kmSource;
function kmUsage(year, reading, trips) {
  const {from,until,start,end}=reading;
  const validDate=d=>typeof d==='string' && d.startsWith(year+'-') && /^\d{4}-\d{2}-\d{2}$/.test(d)
    && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;
  if(!validDate(from)||!validDate(until)||from>until)
    return {error:'Choisis deux dates dans l’année sélectionnée, dans l’ordre.'};
  if([start,end].some(v=>v==null||String(v).trim()===''||!Number.isFinite(Number(v))||Number(v)<0))
    return {error:'Renseigne les deux compteurs pour calculer la répartition.'};
  const total=Math.round(Number(end)*100)-Math.round(Number(start)*100);
  if(total<0)return {error:'Le dernier compteur est inférieur au premier.'};
  const included=trips.filter(r=>validDate(r.date)&&r.date>=from&&r.date<=until);
  const pro=Math.round(included.reduce((sum,row)=>sum+BastOperatingLedger.kmTotal(row),0)*100);
  if(pro<0||pro>total)return {error:'Les kilomètres professionnels sont incompatibles avec les compteurs. Vérifie les dates et les trajets.'};
  const excluded=trips.filter(r=>!r.date||String(r.date).startsWith(year+'-')).length-included.length;
  return {total:total/100,pro:pro/100,personal:(total-pro)/100,percent:total?100*pro/total:null,excluded};
}
function kmUsageHtml(year,reading){
  const u=kmUsage(year,reading,data.km);
  if(u.error)return `<p class="hint">${u.error}</p>`;
  const rate=n=>n===null?'—':kmFormat(n)+' %';
  const difference=u.percent===null?null:u.percent-50;
  return `<div class="km-stats">
    <div>Distance parcourue<strong>${kmFormat(u.total)} km</strong></div>
    <div>Professionnel<strong>${kmFormat(u.pro)} km</strong>${rate(u.percent)}</div>
    <div>Privé par différence<strong>${kmFormat(u.personal)} km</strong>${rate(u.percent===null?null:100-u.percent)}</div>
  </div>
  ${difference===null?'Aucune distance parcourue.':`<div class="km-ratio" role="img" aria-label="Part professionnelle ${rate(u.percent)}, repère à 50 %"><span style="width:${u.percent}%"></span></div>
    <strong>Repère professionnel de 50 % · ${difference===0?'atteint exactement':kmFormat(Math.abs(difference))+' points '+(difference>0?'au-dessus':'en dessous')}</strong>`}
  ${u.excluded?`<p class="hint">${u.excluded} trajet(s) sans date ou hors période exclus du calcul.</p>`:''}`;
}
function previewKmReading(form){
  const reading=Object.fromEntries(new FormData(form));
  kmDrafts.set(kmYear,reading);
  form.querySelector('[data-preview]').innerHTML=kmUsageHtml(kmYear,reading);
  form.querySelector('[data-status]').textContent='Modifications non enregistrées';
}
function saveKmReading(event){
  event.preventDefault();
  const reading=Object.fromEntries(new FormData(event.target));
  const usage=kmUsage(kmYear,reading,data.km);
  if(usage.error)return alert(usage.error);
  (data.kmReadings??={})[kmYear]=reading;
  kmDrafts.delete(kmYear);
  notifyPortalBusinessChange('Relevés du compteur enregistrés');
  saveData(false);
}
function renderKmMeter(){
  if(!/^\d{4}$/.test(kmYear))return '';
  const saved=data.kmReadings?.[kmYear];
  const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Brussels'});
  const reading=kmDrafts.get(kmYear)||saved||{from:kmYear+'-01-01',until:kmYear===today.slice(0,4)?today:kmYear+'-12-31'};
  const input=(key,title,date=false)=>`<label>${title}<input required name="${key}" value="${escapeAttr(reading[key]??'')}" ${date?`type="date" min="${kmYear}-01-01" max="${kmYear}-12-31"`:'type="number" min="0" step="0.01"'}></label>`;
  return `<form class="km-meter" oninput="previewKmReading(this)" onsubmit="saveKmReading(event)">
    <h3>Camionnette · utilisation en ${kmYear}</h3>
    <p class="hint">Relève le compteur au début de l’année ou à la mise en service, puis à la fin de la dernière journée suivie. Mets à jour le dernier relevé pour prolonger la période.</p>
    <div class="km-readings">${input('from','Début du suivi',true)}${input('start','Compteur initial (km)')}${input('until','Dernier relevé',true)}${input('end','Dernier compteur (km)')}</div>
    <div data-preview aria-live="polite">${kmUsageHtml(kmYear,reading)}</div>
    <p class="hint">Tous les trajets datés de la période, dates incluses, sont considérés comme professionnels pour cette camionnette. Le reste est privé. Le repère de 50 % ne modifie aucun calcul comptable.</p>
    <button type="submit" class="primary">Enregistrer les relevés</button> <span class="hint" data-status>${kmDrafts.has(kmYear)?'Modifications non enregistrées':saved?'Relevés enregistrés':''}</span>
  </form>`;
}
function kmReportTotals(year){
  const r=data.kmReadings?.[year];
  if(!r)return [];
  const u=kmUsage(String(year),r,data.km);
  return [['Camionnette · période',escapeHtml(r.from)+' au '+escapeHtml(r.until)],
    ['Compteurs',kmFormat(r.start)+' km → '+kmFormat(r.end)+' km'],
    ...(u.error?[['Contrôle',u.error]]:[['Distance parcourue',kmFormat(u.total)+' km'],
    ['Professionnel',kmFormat(u.pro)+' km'+(u.percent===null?'':' ('+kmFormat(u.percent)+' %)')],
    ['Privé par différence',kmFormat(u.personal)+' km'],['Repère professionnel','50 %']])];
}

function renderKm() {
  if(kmSource!==data){
    if(kmSource)kmDrafts.clear();
    kmSource=data;
    if(/^\d{4}$/.test(String(data.company?.period)))kmYear=String(data.company.period);
  }
  const years = [...new Set([String(new Date().getFullYear()), String(data.company?.period||""),...Object.keys(data.kmReadings||{}),...kmDrafts.keys(), ...data.km.map(row => String(row.date || '').slice(0,4)).filter(Boolean)])].filter(y=>/^\d{4}$/.test(y)).sort().reverse();
  const groups = BastOperatingLedger.kmGroups(data.km, kmYear);
  const total = groups.reduce((sum, group) => sum + group.total, 0);
  return `<section class="page ${activePage === 'km' ? 'active' : ''}"><div class="card km-page">
    <div class="section-head"><div><h2>Kilomètres</h2><p class="hint">Les déplacements sont regroupés automatiquement par client, fournisseur ou autre.</p></div>
      <button class="primary" type="button" onclick="startKmEditor()">Ajouter un déplacement</button></div>
    <label class="km-year">Année <select aria-label="Année des déplacements" onchange="kmYear=this.value; kmEditor=null; kmOpenGroups.clear(); render()">${years.map(year => `<option ${kmYear === year ? 'selected' : ''}>${year}</option>`).join('')}${data.km.some(row => !row.date) ? `<option value="undated" ${kmYear === 'undated' ? 'selected' : ''}>Sans date (anciens déplacements)</option>` : ''}</select></label>
    ${kmEditor ? "" : renderKmMeter()}
    ${renderKmEditor()}
    ${groups.map((group, groupIndex) => `<details class="km-group" ${kmOpenGroups.has(group.key) ? 'open' : ''} ontoggle="const key=decodeURIComponent(this.dataset.group); if(this.open)kmOpenGroups.add(key);else kmOpenGroups.delete(key)" data-group="${escapeAttr(encodeURIComponent(group.key))}">
      <summary><span><strong>${kmTypeLabels[group.type]} — ${escapeHtml(group.name)}</strong><span class="hint">${group.rows.length} déplacement${group.rows.length > 1 ? 's' : ''}</span></span><strong>${kmFormat(group.total)} km</strong></summary>
      <div class="km-table-wrap"><table><thead><tr><th>Date</th><th>Raison du déplacement</th><th>Km aller</th><th>Aller-retour</th><th>Km totaux</th><th>Actions</th></tr></thead><tbody>
      ${group.rows.map(({row,index}) => `<tr><td>${escapeHtml(row.date || 'Sans date')}</td><td>${escapeHtml(row.reason ?? row.route ?? '—')}${row.person ? `<div class="hint">${escapeHtml(row.person)}</div>` : ''}${toNumber(row.trips || 1) !== 1 ? `<div class="hint">${kmFormat(row.trips)} déplacements (ancien encodage)</div>` : ''}</td><td>${kmFormat(row.km)}</td><td><input type="checkbox" disabled aria-label="Aller-retour" ${row.roundTrip === true ? 'checked' : ''}></td><td>${kmFormat(BastOperatingLedger.kmTotal(row))} km</td><td><div class="inline-actions"><button type="button" onclick="startKmEditor(${index})">Modifier</button><button class="delete-icon-btn" type="button" aria-label="Supprimer le déplacement" onclick="deleteRow('km', ${index})">🗑</button></div></td></tr>`).join('')}
      </tbody></table></div></details>`).join('') || '<p class="hint">Aucun déplacement pour cette année.</p>'}
    <div class="kv km-total"><strong>${kmYear === 'undated' ? 'Total sans date' : `Total kilomètres ${escapeHtml(kmYear)}`}</strong><strong>${kmFormat(total)} km</strong></div>
  </div></section>`;
}


function getPrivateMovementTypeLabel(type) {
  const labels = {
    withdrawal: 'Prélèvement privé',
    regularization: 'Régularisation',
    contribution: 'Apport privé',
    reimbursement: 'Remboursement privé'
  };
  return labels[type] || labels.withdrawal;
}

function updatePrivateMovementField(index, field, value) {
  const row = data.privateMovements?.[index];
  if (!row) return;

  const nextValue = field === 'amount' ? Math.abs(toNumber(value)) : value;
  if (row[field] === nextValue) return;

  row[field] = nextValue;
  notifyPortalBusinessChange("Prélèvement de l'exploitant modifié");
  saveData(false);
}

function renderPrivateMovementTypeSelect(row, index) {
  const current = row?.type || 'withdrawal';
  return `
    <select onchange="updatePrivateMovementField(${index}, 'type', this.value)">
      <option value="withdrawal" ${current === 'withdrawal' ? 'selected' : ''}>Prélèvement privé</option>
      <option value="regularization" ${current === 'regularization' ? 'selected' : ''}>Régularisation</option>
      <option value="contribution" ${current === 'contribution' ? 'selected' : ''}>Apport privé</option>
      <option value="reimbursement" ${current === 'reimbursement' ? 'selected' : ''}>Remboursement privé</option>
    </select>
  `;
}

function renderPrivateMovements() {
  const t = totals();
  const { withdrawals, regularizations, additions } = BastOperatingLedger.summarize({
    privateMovements: data.privateMovements
  });

  return renderTablePage({
    key: 'private',
    title: "Prélèvements de l'exploitant",
    hint: "Enregistre ici les prélèvements effectués par l'exploitant à titre privé ainsi que leurs éventuels remboursements ou apports. Ces mouvements n'affectent pas le compte de résultat et sont repris séparément au passif du bilan.",
    addLabel: 'Ajouter un mouvement',
    onAdd: `addRow('privateMovements', { date: '', type: 'withdrawal', label: '', amount: 0 })`,
    headers: ['Date', 'Type', 'Motif / justification', 'Montant', 'Effet au passif', ''],
    rows: data.privateMovements.map((row, i) => {
      const amount = Math.abs(toNumber(row.amount));
      const effect = BastOperatingLedger.privateMovementEffect(row);
      return `
        <tr>
          <td><input type="date" value="${escapeAttr(row.date || '')}" onchange="updatePrivateMovementField(${i}, 'date', this.value)"></td>
          <td>${renderPrivateMovementTypeSelect(row, i)}</td>
          <td><input value="${escapeAttr(row.label || '')}" placeholder="Ex. retrait personnel, remboursement d'une erreur..." onchange="updatePrivateMovementField(${i}, 'label', this.value)"></td>
          <td><input type="number" min="0" step="0.01" value="${num(amount)}" onchange="updatePrivateMovementField(${i}, 'amount', this.value)"></td>
          <td class="${effect < 0 ? 'status-bad' : 'status-good'}">${money(effect)}</td>
          <td><button class="delete-icon-btn" title="Supprimer" aria-label="Supprimer" onclick="deleteRow('privateMovements', ${i})"><svg class="trash-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg></button></td>
        </tr>
      `;
    }).join(''),
    footer: `
      <div class="kv"><span>Prélèvements privés de l'exercice</span><span>${money(withdrawals)}</span></div>
      <div class="kv"><span>Régularisations historiques</span><span>${money(regularizations)}</span></div>
      <div class="kv"><span>Apports / remboursements privés de l'exercice</span><span>${money(additions)}</span></div>
      <div class="kv"><span>Solde compte exploitant reporté</span><span>${money(t.ownerAccountCarryover)}</span></div>
      <div class="kv"><span>Apports privés sur emprunts de l’exercice</span><span>${money(t.loanContributions)}</span></div>
      <div class="kv"><span><strong>Compte de l’exploitant au passif</strong></span><span><strong>${money(t.ownerAccountBalance)}</strong></span></div>
    `
  });
}

function renderResult() {
  const t = totals();
  const taxAndSocial = t.deductibleSocialContributions;
  const excessSocialRefund = t.excessSocialRefund;
  const exemptionThreshold = toNumber(data.settings.socialExemptionThreshold || 1881.76);
  const contributionRate = toNumber(data.settings.socialContributionRate || 20.5);
  const contributionFeeRate = toNumber(data.settings.socialContributionFeeRate || 3.5);
  const isExemptSocial = t.estimatedProfit <= exemptionThreshold;
  const socialTotalContribution = t.socialContributionDue;
  const socialStatusLabel = isExemptSocial
    ? `Exonéré de cotisations sociales (≤ ${money(exemptionThreshold)})`
    : `Non exonéré de cotisations sociales (> ${money(exemptionThreshold)})`;
  const hasExcessSocialRefund = excessSocialRefund > 0;
  const socialDetailLabel = hasExcessSocialRefund
    ? 'Information uniquement — remboursement à traiter l’année de sa perception'
    : isExemptSocial
      ? 'Cotisations sociales récupérées'
      : `Cotisations sociales (${num(contributionRate, 1)}%) + frais caisse (${num(contributionFeeRate, 1)}%)`;

  return `
        <section class="page ${activePage === 'result' ? 'active' : ''}">
          <div class="card">
            <div class="section-head">
              <div>
                <h2>Compte de résultat</h2>
              </div>
            </div>

            <div style="overflow:auto;">
              <table>
                <thead>
                  <tr>
                    <th style="width:40%; text-align:center;">Produits professionnels</th>
                    <th style="width:42%; text-align:center;">Dépenses &amp; Frais</th>
                    <th style="width:18%; text-align:center;">Valeurs</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                   <td style="background:#dcfce7; font-weight:700; font-size:22px;">${money(t.salesNet)}</td>
                   <td>60 – Marchandises</td>
                   <td style="text-align:right;">${money(t.purchasesMerchandiseNet)}</td>
                  </tr>

                  <tr>
                    <td rowspan="7" style="background:${excessSocialRefund > 0 ? '#ecfdf5' : '#f8fafc'};${excessSocialRefund > 0 ? ' font-weight:700;' : ''}">${excessSocialRefund > 0 ? `Excédent remboursement cotisations : ${money(excessSocialRefund)}` : ''}</td>
                    <td>61 – Frais de fonctionnement / Frais généraux</td>
                    <td style="text-align:right;">${money(t.purchasesGeneralNet+t.loanInsurance)}</td>
                  </tr>
                  <tr>
                    <td>62 – Rémunérations</td>
                    <td style="text-align:right;">${money(0)}</td>
                  </tr>
                  <tr>
                    <td>63 – Amortissements</td>
                    <td style="text-align:right;">${money(t.yearlyAmort)}</td>
                  </tr>
                  <tr>
                    <td>64 – Taxes sans TVA récupérable</td>
                    <td style="text-align:right;">${money(t.otherTaxesTotal)}</td>
                  </tr>
                  <tr>
                    <td>65 – Frais financiers / banque</td>
                    <td style="text-align:right;">${money(t.financialChargesTotal)}</td>
                  </tr>
                  <tr>
                    <td>66 – Charges exceptionnelles</td>
                    <td style="text-align:right;">${money(t.exceptionalChargesTotal)}</td>
                  </tr>
                  <tr style="background:#f1f5f9; font-weight:700;">
                    <td style="text-align:right;">Total :</td>
                    <td style="text-align:right;">${money(
    t.purchasesMerchandiseNet + t.purchasesGeneralNet + t.loanInsurance + t.yearlyAmort
    + t.otherTaxesTotal + t.financialChargesTotal + t.exceptionalChargesTotal
  )}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div style="max-width:560px; margin:18px 0 0 auto; display:grid; gap:10px;">
              <div style="display:grid; grid-template-columns: 1fr 180px; border:1px solid var(--line);">
                <div style="padding:10px 12px; background:#e2e8f0; font-weight:700; text-align:right;">TOTAUX :</div>
                <div style="padding:10px 12px; background:#fef08a; font-weight:700; text-align:right;">${money(t.estimatedProfit)}</div>
              </div>
              <div style="display:grid; grid-template-columns: 1fr 180px; border:1px solid var(--line);">
                <div style="padding:10px 12px; text-align:center;">
                  ${socialStatusLabel}<br>
                  <span style="color:var(--muted); font-size:13px;">${socialDetailLabel}</span>
                </div>
                <div style="padding:10px 12px; text-align:right;">
                  ${hasExcessSocialRefund
      ? `+ ${money(excessSocialRefund)}`
      : `${isExemptSocial ? '+' : '-'} ${money(isExemptSocial ? taxAndSocial : socialTotalContribution)}`}
                </div>
              </div>
            </div>
          </div>
        </section>
      `;
}


function startLoanEditor(index = -1) {
  loanEditor = {index, value: index < 0 ? {id:crypto.randomUUID(),label:'',startDate:'',initialCapital:'',professionalPercent:'',endDate:'',outstandingDate:'',outstandingCapital:'',scheduleConfirmedThrough:'',payments:[]} : structuredClone(data.loans[index])};
  render();
}
function readLoanEditor() {
  const form=document.getElementById('loanEditorForm');
  if(!form || !loanEditor)return;
  const values=new FormData(form),next=loanEditor.value;
  for(const key of ['label','startDate','endDate','initialCapital','professionalPercent','privateDeposit','fundingMode','outstandingDate','outstandingCapital','scheduleConfirmedThrough'])next[key]=String(values.get(key) ?? '');
  next.policies=(next.policies||[]).map((_,i)=>({label:values.get('policy'+i),premium:values.get('premium'+i),period:values.get('period'+i)}));
  next.payments=(next.payments||[]).map((payment,index)=>({...payment,...Object.fromEntries(['date','total','capital','interest','insurance'].map(key=>[key,String(values.get('p'+index+'-'+key) ?? '')])),planned:values.get('p'+index+'-planned')==='on'}));
}
function addLoanPayment(planned=false) {readLoanEditor();loanEditor.value.payments.push({date:'',total:'',capital:'',interest:'',insurance:'',planned});render();}
async function saveLoanEditor(event) {
  event.preventDefault();readLoanEditor();
  const loan=structuredClone(loanEditor.value);
  if(!loan.label.trim() || !loan.startDate || BastLoans.amount(loan.initialCapital)===null || BastLoans.amount(loan.professionalPercent)===null || Number(loan.professionalPercent)>100){alert('Renseignez le libellé, la date, le capital initial et la part professionnelle (0 à 100 %).');return;}
  if(loan.endDate && loan.endDate<loan.startDate){alert('La fin du prêt doit être postérieure au début.');return;}
  if((loan.payments||[]).some(p=>!p.planned&&p.date>BastLoans.today())){alert('Une mensualité future doit être marquée comme prévue, pas comme payée.');return;}
  if(loan.payments.some(p=>p.bankBalance!=null)){
    const check=BastLoans.position({...loan,outstandingDate:'',scheduleConfirmedThrough:loan.endDate,payments:loan.payments.map(p=>({...p,planned:false}))},loan.endDate);
    if(!check.complete||check.capital!==0)return alert('Ces modifications ne correspondent plus aux soldes du tableau bancaire.');
  }
  if(BastLoans.funding(loan,BastLoans.today()).incomplete)return alert('Vérifiez les paiements financés à titre privé avant enregistrement.');
  if(loanEditor.index<0)data.loans.push(loan);else data.loans[loanEditor.index]=loan;
  loanEditor=null;notifyPortalBusinessChange('Emprunt modifié');
  localStorage.setItem(STORAGE_KEY,JSON.stringify(data));
  render();
  // Only accounting files are saved. No purchase/client synchronization here.
  const synced=googleAccessToken ? await saveCurrentYearJsonToDrive(false) : false;
  const backup=synced ? await saveSyncToDrive(false) : false;
  alert(synced&&backup ? 'Emprunt sauvegardé sur Cloudflare.' : 'Emprunt conservé localement. Sauvegarde Cloudflare à confirmer avec la disquette.');
}
function renderLoanEditor() {
  if(!loanEditor)return '';
  const v=loanEditor.value;
  const field=(label,key,type='number')=>`<label>${label}<input aria-label="${label}" name="${key}" type="${type}" ${type==='number'?'min="0" step="0.01"':''} value="${escapeAttr(v[key] ?? '')}"></label>`;
  return `<form id="loanEditorForm" class="card" oninput="readLoanEditor()" onsubmit="saveLoanEditor(event)"><h3>${loanEditor.index<0?'Nouvel emprunt':'Modifier l’emprunt'}</h3>
    <div class="loan-fields">${field('Libellé de l’emprunt','label','text')}${field('Date de début du prêt','startDate','date')}${field('Date de fin prévue du prêt','endDate','date')}${field('Capital initial total emprunté','initialCapital')}${field('Part professionnelle (%)','professionalPercent')}</div>
    <h4>Financement privé</h4>
    <div class="loan-fields">${field('Apport privé initial total (€)','privateDeposit')}
      <label>Financement des mensualités<select name="fundingMode">
      ${[['manual','Compte professionnel / gestion manuelle'],['private','Compte privé'],['reimbursed','Compte professionnel remboursé intégralement par le privé']].map(([key,title])=>`<option value="${key}" ${v.fundingMode===key?'selected':''}>${title}</option>`).join('')}</select></label>
    </div>
    <p class="hint">L’apport initial est repris au début du prêt, au prorata professionnel. En financement privé, confirmer une mensualité confirme aussi son financement personnel intégral. La part professionnelle alimente le compte de l’exploitant et les intérêts et primes incluses passent en charges. Ne les encodez pas une seconde fois. Aucun mouvement bancaire automatique.</p>
    <h4>Solde communiqué par la banque (facultatif)</h4><div class="loan-fields">${field('Date du capital restant dû','outstandingDate','date')}${field('Capital restant dû total','outstandingCapital')}</div>
    <p class="hint">Ce solde doit correspondre à la date du bilan. Sinon, complétez les remboursements et confirmez leur exhaustivité ci-dessous. Un champ vide signifie inconnu, pas zéro.</p>
    ${renderLoanPolicies(v)}
    <h4>Remboursements</h4><div style="overflow:auto"><table><thead><tr>${['Date','Mensualité totale','Capital remboursé','Intérêts','Assurance / frais','Échéance prévue (non payée)'].map(s=>`<th>${s}</th>`).join('')}</tr></thead><tbody>${(v.payments||[]).map((p,i)=>`<tr>${['date','total','capital','interest','insurance'].map(key=>`<td><input aria-label="${({date:'Date mensualité',total:'Mensualité totale',capital:'Capital mensualité',interest:'Intérêts mensualité',insurance:'Assurance mensualité'})[key]} ${i+1}" type="${key==='date'?'date':'number'}" ${key==='date'?'':'min="0" step="0.01"'} name="p${i}-${key}" value="${escapeAttr(p[key] ?? '')}"></td>`).join('')}<td><input aria-label="Échéance prévue ${i+1}" type="checkbox" name="p${i}-planned" ${p.planned?'checked':''}></td></tr>`).join('')}</tbody></table></div>
    <button type="button" onclick="addLoanPayment()">Ajouter un paiement effectué</button> <button type="button" onclick="addLoanPayment(true)">Ajouter une échéance prévue</button>
    <div class="loan-fields">${field('Tableau bancaire saisi et vérifié jusqu’au','scheduleConfirmedThrough','date')}</div>
    <p class="hint">Ce champ décrit la couverture du tableau bancaire saisi, pas la fin du prêt. Saisissez aussi ses échéances futures et cochez « prévue » : elles ne seront jamais marquées payées automatiquement. Sans ventilation bancaire, aucun capital ni intérêt n’est estimé.</p>
    <button type="submit">Enregistrer l’emprunt</button> <button type="button" onclick="loanEditor=null;render()">Annuler</button></form>`;
}
function renderFunding(loan,asOf){
  const x=BastLoans.funding(loan,asOf);
  if(!x.deposit&&!['private','reimbursed'].includes(loan.fundingMode))return '';
  return `<h4>Financement privé · ${escapeHtml(asOf.slice(0,4))}</h4>
    <p>${loan.fundingMode==='reimbursed'?'Compte professionnel remboursé intégralement par le privé':loan.fundingMode==='private'?'Compte privé':'Apport initial'}</p>
    <p>Apports professionnels issus du privé : ${money(x.deposit)} au départ + ${money(x.instalments)} de mensualités. Charges incluses : ${money(x.interest)} d’intérêts et ${money(x.insurance)} d’assurance / frais.</p>
    ${x.incomplete?'<strong>Ventilation à vérifier. Mensualités exclues du calcul des apports.</strong>':''}`;
}
function renderRepayment(loan){
  const s=BastLoans.repayment(loan);
  const fmt=value=>BastLoans.amount(value)===null?'À compléter':money(value);
  const displayDate=d=>/^\d{4}-\d{2}-\d{2}$/.test(d)?d.split('-').reverse().join('/'):'À préciser';
  const item=(title,value)=>`<div><span>${title}</span><strong>${value}</strong></div>`;
  if(!s.rows.length)return '<p class="hint">Ajoutez un échéancier complet pour connaître le total restant à payer.</p>';
  const today=BastLoans.today();
  return `<section class="repayment">
    ${s.complete?`<div class="repay-head"><div>Reste à payer · assurance et frais inclus<strong>${money(s.total)}</strong></div>
      <div>Déjà versé<strong>${money(s.paidTotal)}</strong></div></div>
      <progress aria-label="Échéances payées" value="${s.paid}" max="${s.rows.length}"></progress>
      <div>${s.paid} sur ${s.rows.length} payées · ${s.remaining} restantes · ${(100*s.paid/s.rows.length).toLocaleString('fr-BE',{maximumFractionDigits:1})} %</div>
      <div class="repay-grid">
        ${item('Capital restant',money(s.capital))}${item('Intérêts restants',money(s.interest))}
        ${item('Assurance / frais restants',money(s.insurance))}${item('Part professionnelle du total',money(s.share))}
      </div>`:`<strong>Reste à payer à compléter</strong><p>Vérifiez les montants et la couverture du tableau jusqu’à la dernière échéance. ${s.rows.length} ligne(s) saisie(s).</p>`}
    <div class="repay-grid">
      ${s.next?item('Prochaine échéance',displayDate(s.next.date)+' · '+fmt(s.next.total)):''}
      ${item('Fin prévue',displayDate(s.end))}
    </div>
    ${s.pending?`<p role="status">${s.pending} échéance(s) à confirmer, encore comptées dans le reste à payer.</p>`:''}
    <p class="hint">Suivi des paiements à ce jour, indépendant de la date du bilan. Seules les primes intégrées aux mensualités sont incluses. Les assurances séparées sont exclues.</p>
    <details><summary>Voir les échéances (${s.rows.length})</summary>
      <div class="repay-list"><table><thead><tr><th>N°</th><th>Date</th><th>État</th><th>Total</th><th>Capital</th><th>Intérêts</th><th>Assurance / frais</th></tr></thead>
      <tbody>${s.rows.map((r,i)=>`<tr><td>${i+1}</td><td>${displayDate(r.date)}</td><td>${!r.planned?'Payée':r.date<=today?'À confirmer':'Prévue'}</td>${['total','capital','interest','insurance'].map(k=>`<td>${fmt(r[k])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    </details></section><h4>Dette au bilan</h4>`;
}
function renderLoans() {
  const t=totals(),loans=t.loanSummary;
  return `<section class="page ${activePage==='loans'?'active':''}"><div class="card"><div class="section-head"><h2>Emprunts</h2><button type="button" ${loanPreview||loanEditor?"disabled":""} onclick="startLoanEditor()">Ajouter un emprunt</button></div>
    <div class="loan-date-settings"><label class="loan-auto-date"><input aria-label="Date du bilan automatique" type="checkbox" ${!data.settings.balanceDate?'checked':''} onchange="setField('settings.balanceDate',this.checked ? '' : '${escapeAttr(loans.asOf)}')"> Date automatique à chaque ouverture (heure de Belgique)</label><label>Date du bilan<input aria-label="Date du bilan" type="date" value="${escapeAttr(loans.asOf)}" onchange="setField('settings.balanceDate',this.value)"></label></div>
    <p class="hint">L’actif déjà limité à la part professionnelle n’est pas réduit une seconde fois. Seule la part professionnelle du capital restant dû confirmé est ajoutée au passif. Les mensualités ne sont pas déduites automatiquement de la banque ni reprises automatiquement dans les charges : rapprochez ces mouvements avec vos écritures existantes.</p>
    ${(data.loans||[]).map((loan,i)=>{const p=loans.positions[i],timeline=BastLoans.timeline(loan,loans.asOf);return `<div class="card"><h3>${escapeHtml(loan.label || 'Emprunt')}</h3>${renderFunding(loan,loans.asOf)}${renderRepayment(loan)}<div class="kv"><span>Capital initial total / part professionnelle</span><strong>${loan.initialCapital===''?'À compléter':money(loan.initialCapital)} / ${escapeHtml(loan.professionalPercent ?? '')} %</strong></div><div class="kv"><span>Dette professionnelle au ${escapeHtml(loans.asOf)}</span><strong>${p.complete?money(p.professionalCapital):'À compléter'}</strong></div><p class="hint">${escapeHtml(p.reason)}</p><div class="kv"><span>Fin prévue du prêt</span><strong>${escapeHtml(timeline.endDate || 'À renseigner')}</strong></div>${timeline.termReached?'<p class="hint">Terme prévu atteint : vérifiez le solde et les derniers paiements. Le prêt n’est pas clôturé automatiquement.</p>':''}<p class="hint">${timeline.awaitingConfirmation} échéance(s) arrivée(s) à terme, à confirmer.${timeline.nextDue?' Prochaine échéance prévue : '+escapeHtml(timeline.nextDue):''}</p>${timeline.projection?.complete?`<div class="kv"><span>Dette professionnelle théorique selon le tableau bancaire</span><strong>${money(timeline.projection.professionalCapital)}</strong></div><p class="hint">Projection uniquement, sans effet sur le passif confirmé, la banque ou les charges.</p>`:timeline.projection?'<p class="hint">Projection à compléter avec les montants du tableau bancaire.</p>':''}<p>Assurance / frais inclus sur l’échéancier saisi : ${money((loan.payments||[]).reduce((sum,p)=>sum+Number(p.insurance||0),0))}</p>${(loan.policies||[]).map(policy=>`<p>Assurance séparée · ${escapeHtml(policy.label)} · ${money(policy.premium)} · ${escapeHtml(policy.period)}</p>`).join("")}<button type="button" ${loanPreview||loanEditor?"disabled":""} onclick="startLoanEditor(${i})">Modifier l’emprunt</button></div>`;}).join('') || '<p>Aucun emprunt renseigné.</p>'}
    <div class="kv"><span>Dette professionnelle confirmée</span><strong>${money(loans.confirmedProfessionalDebt)}${loans.incomplete?' + à compléter':''}</strong></div>
    </div>${renderLoanImport()}${renderLoanEditor()}</section>`;
}
function renderAmortizationCheck() {
  const check=BastFixedAssets.reconcile({investments:data.investments,assets:data.assets,currentYear:parseInt(data.company.period,10)||new Date().getFullYear()});
  if(Math.abs(check.difference)<0.01)return '';
  return `<div class="card"><h3>Rapprochement des amortissements</h3><p>Écart entre la liste des immobilisations et les investissements repris au résultat : <strong>${money(check.difference)}</strong>.</p><p class="hint">Rapprochement indicatif par date, montant et durée. Vérifiez si les éléments ci-dessous sont déjà comptabilisés dans les achats avant de modifier les dotations. Aucun amortissement n’est corrigé automatiquement.</p><ul>${check.assetsOnly.map(row=>`<li>${escapeHtml(row.label||row.description||'Sans libellé')} : ${money(row.amortYear)}</li>`).join('')}</ul>${check.investmentsOnly.length?'<p>Certains investissements sont également absents de la liste des immobilisations.</p>':''}</div>`;
}
function renderBalance() {
  const t = totals();
  return `
        <section class="page two-cols ${activePage === 'balance' ? 'active' : ''}">
          <p class="hint" style="grid-column:1/-1">Situation au ${escapeHtml(t.loanSummary.asOf)}.${t.loanSummary.incomplete ? ` <strong>Passif partiel : ${t.loanSummary.incomplete} emprunt(s) à compléter. L’écart est provisoire.</strong>` : ""}</p>
          <div class="card">
            <div class="section-head"><h2>Bilan simplifié</h2></div>
            <div class="kv"><span>Immobilisations nettes</span><span>${money(t.netFixedAssets)}</span></div>
            <div class="kv"><span>Stock</span><span>${money(t.stockValue)}</span></div>
            <div class="kv"><span>TVA à recevoir</span><span>${money(t.receivableVat)}</span></div>
            <div class="kv"><span>Banque + caisse</span><span>${money(t.liquidities)}</span></div>
            <div class="kv"><span><strong>Total actif</strong></span><span><strong>${money(t.assetsSide)}</strong></span></div>
          </div>
          <div class="card">
            <div class="section-head"><h3>Passif simplifié</h3></div>
            <div class="kv"><span>Capital de départ</span><span>${money(data.settings.capitalStart)}</span></div>
            <div class="kv"><span>Résultat reporté</span><span>${money(data.settings.retainedEarnings)}</span></div>
            <div class="kv"><span>Compte de l’exploitant (dont apports sur emprunts ${money(t.loanContributions)})</span><span>${money(t.ownerAccountBalance)}</span></div>
            <div class="kv"><span>Résultat de l'exercice</span><span>${money(t.estimatedProfit)}</span></div>
            <div class="kv"><span>TVA à payer</span><span>${money(t.payableVat)}</span></div>
            <div class="kv"><span>Emprunts professionnels confirmés</span><span>${money(t.loanSummary.confirmedProfessionalDebt)}${t.loanSummary.incomplete ? " + à compléter" : ""}</span></div>
            <div class="kv"><span><strong>${t.loanSummary.incomplete ? "Total passif connu (partiel)" : "Total passif"}</strong></span><span><strong>${money(t.liabilitiesSide)}</strong></span></div>
            <div class="kv"><span>Écart</span><span class="${Math.abs(t.assetsSide - t.liabilitiesSide) < 0.01 ? 'status-good' : 'status-bad'}">${money(t.assetsSide - t.liabilitiesSide)}</span></div>
          </div>
        </section>
      `;
}


function renderVat() {
  ensureVatStructures();
  if (isVatExempt()) {
    return BastVatUi.exemptPage(activePage === 'vat');
  }
  const vatLedger = computeVatLedger();

  return `
        <section class="page ${activePage === 'vat' ? 'active' : ''}">
          <div class="card">
            <div class="section-head">
              <div>
                <h2>Suivi TVA</h2>
                <div class="hint">Les 4 trimestres de l’année affichée sont générés automatiquement. Les dates de début et fin s’adaptent au bon nombre de jours du mois. Une période clôturée devient verrouillée.</div>
              </div>
              <div class="inline-actions">
                <button type="button" onclick="openIntervat()">Intervat</button>
              </div>
            </div>

            ${BastVatUi.overview({ ...vatLedger, initialCredit: data.settings.vatCarryover }, money)}
            ${BastVatOrigin.render(vatLedger,data,{money,escapeHtml,printableDate,quarterLabel,isDateInRange})}

            <div class="muted-box" style="margin-bottom:16px;">
              <strong>Grilles principales :</strong><br>
              01 / 02 / 03 / 54 / 59 / 71 / 72 sont affichées en priorité.<br>
              Les autres codes Intervat restent disponibles sous <strong>Plus de codes</strong> pour les cas particuliers.<br>
              Le bouton <strong>Intervat</strong> ouvre directement le portail officiel de déclaration.
            </div>

            ${vatLedger.rows.map((row, i) => BastVatUi.declarationCard(row, i, {
    expanded: expandedVatDeclarationId === row.declaration.id,
    money,
    date: printableDate,
    situation: getVatSituationText,
    quarter: quarterLabel,
    escape: escapeHtml,
    attr: escapeAttr,
    num
  })).join('') || `<div class="muted-box">Aucune période TVA.</div>`}
          </div>
        </section>
      `;
}

function renderSettings() {
  return `
        <section class="page two-cols ${activePage === 'settings' ? 'active' : ''}">
          <div class="card">
            <div class="section-head">
              <div>
                <h2>Paramètres</h2>
                <div class="hint">Uniquement les réglages encore utiles au calcul.</div>
              </div>
            </div>
            <table>
              <tbody>
                <tr><td>Nom de l'entreprise</td><td><input value="${escapeAttr(data.company.name)}" onchange="setField('company.name', this.value)"></td></tr>
                <tr><td>Période</td><td><input value="${escapeAttr(data.company.period)}" onchange="setField('company.period', this.value)"></td></tr>
                <tr>
                  <td>Régime TVA</td>
                  <td>
                    <select onchange="setVatRegime(this.value)">
                      <option value="taxable" ${getVatRegime() === 'taxable' ? 'selected' : ''}>Assujetti TVA</option>
                      <option value="mixed" ${getVatRegime() === 'mixed' ? 'selected' : ''}>Assujetti mixte</option>
                      <option value="exempt_article_44" ${getVatRegime() === 'exempt_article_44' ? 'selected' : ''}>Exonéré TVA – article 44 (ex. infirmier)</option>
                    </select>
                    <div class="hint" style="margin-top:6px;">Ce choix adapte les ventes, la récupération de TVA sur les achats, les charges et l’onglet TVA.</div>
                  </td>
                </tr>
                <tr><td>Report TVA</td><td><input type="number" step="0.01" value="${num(data.settings.vatCarryover)}" ${isVatExempt() ? 'disabled title="Sans objet pour une activité exonérée article 44"' : ''} onchange="setField('settings.vatCarryover', parseFloat(this.value)||0)"></td></tr>
                <tr><td>Seuil exonération cotisations sociales</td><td><input type="number" step="0.01" value="${num(data.settings.socialExemptionThreshold)}" onchange="setField('settings.socialExemptionThreshold', parseFloat(this.value)||1881.76)"></td></tr>
                <tr><td>Taux cotisations sociales (%)</td><td><input type="number" step="0.01" value="${num(data.settings.socialContributionRate)}" onchange="setField('settings.socialContributionRate', parseFloat(this.value)||20.5)"></td></tr>
                <tr><td>Frais caisse sociale (%)</td><td><input type="number" step="0.01" value="${num(data.settings.socialContributionFeeRate)}" onchange="setField('settings.socialContributionFeeRate', parseFloat(this.value)||3.5)"></td></tr>
                <tr><td>Banque</td><td><input type="number" step="0.01" value="${num(data.settings.bankBalance)}" onchange="setField('settings.bankBalance', parseFloat(this.value)||0)"></td></tr>
                <tr><td>Caisse</td><td><input type="number" step="0.01" value="${num(data.settings.cashBalance)}" onchange="setField('settings.cashBalance', parseFloat(this.value)||0)"></td></tr>
                <tr><td>Capital de départ</td><td><input type="number" step="0.01" value="${num(data.settings.capitalStart)}" onchange="setField('settings.capitalStart', parseFloat(this.value)||0)"></td></tr>
                <tr><td>Résultat reporté</td><td><input type="number" step="0.01" value="${num(data.settings.retainedEarnings)}" onchange="setField('settings.retainedEarnings', parseFloat(this.value)||0)"></td></tr>
                <tr><td>Prélèvements de l'exploitant reportés</td><td><input type="number" step="0.01" value="${num(data.settings.ownerAccountCarryover)}" onchange="setField('settings.ownerAccountCarryover', parseFloat(this.value)||0)"><div class="hint" style="margin-top:6px;">Solde repris d'un exercice précédent. Les mouvements de l'année se saisissent dans l'onglet Prélèvements de l'exploitant.</div></td></tr>
              </tbody>
            </table>
          </div>
          <div class="card">
            <div class="section-head"><h3>Notes internes</h3></div>
            <textarea onchange="setField('company.notes', this.value)">${escapeHtml(data.company.notes || '')}</textarea>
            <div class="footer-note">Tu peux t'en servir pour noter des rappels comptables ou des points à vérifier.</div>

            <div class="section-head" style="margin-top:20px;">
              <div>
                <h3>Exercice suivant</h3>
                <div class="hint">Crée un nouveau fichier JSON pour l'année suivante en reprenant le stock, les immobilisations, les investissements, les paramètres et le résultat reporté. Tu choisis ensuite un téléchargement sur PC ou un envoi direct sur Cloudflare.</div>
              </div>
            </div>
            <div class="inline-actions">
              <button type="button" onclick="createNextExerciseFile()">Créer l'exercice suivant</button>
            </div>
          </div>
        </section>
      `;
}

function renderTablePage({ key, title, hint, addLabel, onAdd, headers, rows, footer, tableAttrs = '', colgroup = '' }) {
  const hasHint = Boolean(hint && hint.trim());
  const hasButton = Boolean(addLabel && addLabel.trim() && onAdd && onAdd.trim());

  return `
    <section class="page ${activePage === key ? 'active' : ''}">
      <div class="card">
        <div class="section-head">
          <div>
            <h2>${title}</h2>
            ${hasHint ? `<div class="hint">${hint}</div>` : ``}
          </div>
          ${hasButton ? `
            <div class="inline-actions">
              <button class="primary" onclick="${onAdd}">${addLabel}</button>
            </div>
          ` : ``}
        </div>
        <div style="overflow:auto;">
          <table ${tableAttrs}>
            ${colgroup}
            <thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead>
            <tbody>${rows || `<tr><td colspan="${headers.length}">Aucune ligne.</td></tr>`}</tbody>
          </table>
        </div>
        <div style="margin-top: 14px;">${footer || ''}</div>
      </div>
    </section>
  `;
}

function escapeHtml(str) {
  return BastFormatters.escapeHtml(str);
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/`/g, '&#096;');
}


function printableDate(value) {
  return BastAccountingReportTemplate.date(value, escapeHtml);
}

function buildPrintReportHtml() {
  const t = totals();
  const year = parseInt(data.company.period, 10) || new Date().getFullYear();
  const excessSocialRefund = t.excessSocialRefund;
  const vatLedger = computeVatLedger();
  const reportData = BastAccountingReportData.build({
    data,
    summary: t,
    vatLedger,
    vatExempt: isVatExempt(),
    purchaseVatAt: purchaseVatDisplay,
    format: {
      date: printableDate,
      escape: escapeHtml,
      money,
      num,
      quarter: quarterLabel,
      lossTypeLabel: getLossTypeLabel,
      privateMovementTypeLabel: getPrivateMovementTypeLabel
    }
  });
  const {
    vatRows: vatReportRows,
    salesRows,
    purchaseRows,
    investmentRows,
    assetRows,
    stockRows,
    lossRows,
    privateMovementRows,
    kmRows,
    exemptionThreshold,
    isExemptSocial,
    socialTotalContribution
  } = reportData;

  return BastAccountingReportTemplate.documentStart({
    title: `Export comptabilité ${escapeHtml(data.company.period || '')}`,
    companyName: escapeHtml(data.company.name || 'Entreprise'),
    period: escapeHtml(data.company.period || '—'),
    generatedAt: new Intl.DateTimeFormat('fr-BE', { dateStyle: 'full', timeStyle: 'short' }).format(new Date()),
    purchaseCount: data.purchases.length,
    salesCount: data.sales.length,
    metrics: [
      ['Ventes HTVA', money(t.salesNet)],
      ['Achats HTVA', money(t.purchasesNet)],
      ...(!isVatExempt() ? [['TVA nette', money(t.netVat)]] : []),
      ['Résultat estimé', money(t.estimatedProfit)]
    ]
  }) + `

    ${BastAccountingReportTemplate.keyValueGridSection("Vue d'ensemble", [
    ['Société', escapeHtml(data.company.name || '—')],
    ['Période', escapeHtml(data.company.period || '—')],
    ['Régime TVA', escapeHtml(getVatRegimeLabel())],
    ['Investissements', String(t.investmentComputed.length)],
    ['Immobilisations', String(data.assets.length)],
    ['Km encodés', `${num(t.kmTotal, 0)} km`],
    ["Prélèvements de l'exploitant", money(t.ownerAccountBalance)],
    ['Stock estimé', money(t.stockValue)]
  ], [
    ['TVA ventes', money(t.salesVat)],
    ['TVA achats récupérable', money(t.purchasesVat)],
    ['Report TVA', money(data.settings.vatCarryover)],
    ['Actif simplifié', money(t.assetsSide)],
    ['Passif simplifié', money(t.liabilitiesSide)],
    ['Écart bilan', money(t.assetsSide - t.liabilitiesSide)]
  ], { soft: true })}

    ${BastAccountingReportTemplate.tableSection('Ventes', ['Date', 'Client', 'N° facture', 'Description', 'Taux TVA', 'HTVA', 'TVA', 'TVAC'], salesRows, {}, [
    ['Total ventes HTVA', money(t.salesNet)],
    ['Total TVA ventes', money(t.salesVat)]
  ])}

    ${BastAccountingReportTemplate.tableSection('Achats', ['Date', 'Fournisseur', 'N° facture', 'Type', 'Taux TVA', 'HTVA', 'TVA déductible', 'TVA récup.', 'TVAC'], purchaseRows, { compact: true }, [
    ['Total achats en charges', money(t.purchasesNet)],
    ['Dont frais généraux', money(t.purchasesGeneralNet)],
    ['Dont marchandises', money(t.purchasesMerchandiseNet)],
    ['Total TVA récupérable', money(t.purchasesVat)]
  ])}

    ${BastAccountingReportTemplate.tableSection('Investissements', ['Date achat', 'Fournisseur', 'N° facture', 'Description', 'Montant HTVA', 'Durée', 'Amorti année', 'Amorti total', 'Valeur restante'], investmentRows, { compact: true })}

    ${BastAccountingReportTemplate.tableSection('Immobilisations', ['Date', 'Libellé', 'Fournisseur', 'Montant HTVA', 'Durée', 'Amorti année', 'Amorti total', 'Valeur nette'], assetRows, { compact: true })}

    ${BastAccountingReportTemplate.tableSection('Stock matériaux', ['Libellé', 'Quantité', 'Prix unitaire', 'Valeur'], stockRows)}

    ${BastAccountingReportTemplate.tableSection('Taxes et cotisations', ['Date', 'Type', 'Libellé', 'Quantité', 'Montant unitaire', 'Total'], lossRows)}

    ${BastAccountingReportTemplate.tableSection('Kilomètres', ['Date', 'Client / fournisseur / autre', 'Raison du déplacement', 'Km aller', 'Aller-retour', 'Km totaux'], kmRows, {}, kmReportTotals(year))}

    ${BastAccountingReportTemplate.tableSection("Prélèvements de l'exploitant", ['Date', 'Type', 'Motif / justification', 'Montant', 'Effet au passif'], privateMovementRows, {}, [
        ['Solde compte exploitant reporté', money(t.ownerAccountCarryover)],
        ["Mouvements de l'exploitant nets de l’exercice", money(t.privateMovementsNet)],
        ["Prélèvements de l'exploitant au passif", money(t.ownerAccountBalance)]
      ])}

    ${BastAccountingReportTemplate.resultSection([
      { label: 'Recettes des ventes', value: money(t.salesNet) },
      ...(excessSocialRefund > 0 ? [{ label: 'Excédent remboursement cotisations sociales', value: money(excessSocialRefund) }] : []),
      { label: '60 – Marchandises', value: money(t.purchasesMerchandiseNet) },
      { label: '61 – Frais généraux', value: money(t.purchasesGeneralNet+t.loanInsurance) },
      { label: '65 – Frais financiers / banque', value: money(t.financialChargesTotal) },
      { label: '63 – Amortissements', value: money(t.yearlyAmort) },
      { label: '64 – Taxes sans TVA récupérable', value: money(t.otherTaxesTotal) },
      { label: 'Cotisations sociales versées', value: money(t.socialContributionsTotal) },
      { label: 'Résultat estimé', value: money(t.estimatedProfit), total: true }
    ], [
    ['Exercice', String(year)],
    ['Seuil exonération sociale', money(exemptionThreshold)],
    ['Cotisations sociales estimées', money(socialTotalContribution)],
    ['Excédent remboursement (information)', money(excessSocialRefund)],
    ['Statut social', escapeHtml(isExemptSocial ? 'Exonéré' : 'Non exonéré')]
  ])}

    ${BastAccountingReportTemplate.keyValueGridSection('Bilan simplifié', [
    ['Immobilisations nettes', money(t.netFixedAssets)],
    ['Stock', money(t.stockValue)],
    ['TVA à recevoir', money(t.receivableVat)],
    ['Banque + caisse', money(t.liquidities)],
    ['Total actif', money(t.assetsSide)]
  ], [
    ['Capital de départ', money(data.settings.capitalStart)],
    ['Résultat reporté', money(data.settings.retainedEarnings)],
    ["Prélèvements de l'exploitant", money(t.ownerAccountBalance)],
    ['Résultat de l’exercice', money(t.estimatedProfit)],
    ['TVA à payer', money(t.payableVat)],
    ['Emprunts professionnels confirmés', money(t.loanSummary.confirmedProfessionalDebt)],
    ['Emprunts à compléter', String(t.loanSummary.incomplete)],
    [t.loanSummary.incomplete ? 'Total passif connu (partiel)' : 'Total passif', money(t.liabilitiesSide)]
  ])}

    ${BastAccountingReportTemplate.keyValueGridSection('Suivi TVA',
      vatReportRows.length ? vatReportRows : [['Aucune période TVA', '—']], [
    ['Report TVA initial', money(data.settings.vatCarryover)],
    ['TVA déclarée non payée', money(vatLedger.totalFiledUnpaid)],
    ['TVA non déclarée nette', money(vatLedger.totalUnfiledDue - vatLedger.totalUnfiledCredit)],
    ['Solde TVA ouvert', money(vatLedger.totalDueOpen)]
  ])}

    ${BastAccountingReportTemplate.keyValueGridSection('Paramètres', [
    ['Nom de l’entreprise', escapeHtml(data.company.name || '—')],
    ['Période', escapeHtml(data.company.period || '—')],
    ['Report TVA', money(data.settings.vatCarryover)],
    ['Banque', money(data.settings.bankBalance)],
    ['Caisse', money(data.settings.cashBalance)],
    ['Capital de départ', money(data.settings.capitalStart)],
    ['Résultat reporté', money(data.settings.retainedEarnings)],
    ["Prélèvements de l'exploitant reportés", money(data.settings.ownerAccountCarryover)]
  ], [
    ['Seuil exonération cotisations sociales', money(data.settings.socialExemptionThreshold)],
    ['Taux cotisations sociales', `${num(data.settings.socialContributionRate)} %`],
    ['Frais caisse sociale', `${num(data.settings.socialContributionFeeRate)} %`],
    ['Notes', escapeHtml((data.company.notes || '').trim() || '—')]
  ])}

  ` + BastAccountingReportTemplate.documentEnd();
}

function openPrintReport() {
  saveData(false);
  const reportWindow = window.open('', '_blank');
  if (!reportWindow) {
    alert('Le navigateur a bloqué l’ouverture de la fenêtre d’impression. Autorise les pop-ups puis réessaie.');
    return;
  }
  reportWindow.document.open();
  reportWindow.document.write(buildPrintReportHtml());
  reportWindow.document.close();
  reportWindow.focus();
}

function render() {
  ensureVatStructures();
  const t = totals();

  renderTabs();
  renderPages();

  const metricSales = document.getElementById('metricSales');
  const metricPurchases = document.getElementById('metricPurchases');
  const metricVat = document.getElementById('metricVat');
  const metricProfit = document.getElementById('metricProfit');
  const metricVatCard = document.getElementById('metricVatCard');
  const intervatTopButton = document.getElementById('intervatTopButton');

  if (metricSales) metricSales.textContent = money(t.salesNet);
  if (metricPurchases) metricPurchases.textContent = money(t.purchasesNet);
  if (metricVatCard) metricVatCard.style.display = isVatExempt() ? 'none' : '';
  if (intervatTopButton) intervatTopButton.style.display = isVatExempt() ? 'none' : '';
  if (metricVat && !isVatExempt()) {
    if (t.payableVat > 0) {
      metricVat.previousElementSibling.textContent = 'TVA à payer';
      metricVat.textContent = money(t.payableVat);
    } else if (t.receivableVat > 0) {
      metricVat.previousElementSibling.textContent = 'TVA à recevoir';
      metricVat.textContent = money(t.receivableVat);
    } else {
      metricVat.previousElementSibling.textContent = 'TVA';
      metricVat.textContent = money(0);
    }
  }
  if (metricProfit) metricProfit.textContent = money(t.estimatedProfit);
}


function getInvoiceImportTypeLabel(row) {
  return BastSalesImport.typeLabel(row);
}

async function importInvoiceSalesRowsFromPortal(payloadOrRows) {
  const plan = BastSalesImport.prepare(payloadOrRows);
  const { action, incomingRows, invoiceNumbers } = plan;

  if (!invoiceNumbers.length) {
    return { ok: false, count: 0, message: 'Aucun numéro de facture valide à traiter.' };
  }

  const existingRows = BastSalesImport.matchingRows(data.sales, invoiceNumbers);
  const lockedExisting = existingRows.find(row => getClosedVatDeclarationForDate(row.date || ''));
  if (lockedExisting) {
    const dec = getClosedVatDeclarationForDate(lockedExisting.date || '');
    return { ok: false, count: 0, message: getVatLockMessage(dec) };
  }

  if (action === 'cancel') {
    const result = BastSalesImport.apply(data.sales, plan);
    data.sales = result.sales;
    activePage = 'sales';
    await saveData(false);
    if (googleAccessToken) await saveCurrentYearJsonToDrive(false);
    render();

    return {
      ok: true,
      count: result.count,
      message: result.message
    };
  }

  if (!incomingRows.length) {
    return { ok: false, count: 0, message: 'Aucune donnée de facture valide à importer.' };
  }

  const lockedIncoming = incomingRows.find(row => getClosedVatDeclarationForDate(row.date || ''));
  if (lockedIncoming) {
    const dec = getClosedVatDeclarationForDate(lockedIncoming.date || '');
    return { ok: false, count: 0, message: getVatLockMessage(dec) };
  }

  const result = BastSalesImport.apply(data.sales, plan);
  data.sales = result.sales;
  activePage = 'sales';
  await saveData(false);
  if (googleAccessToken) await saveCurrentYearJsonToDrive(false);
  render();

  return {
    ok: true,
    count: result.count,
    message: result.message
  };
}

window.importInvoiceSalesRowsFromPortal = importInvoiceSalesRowsFromPortal;

document.addEventListener('click', (event) => {
  if (!event.target.closest('.dropdown')) {
    closeFileMenu();
  }
});

async function saveFromPortalGlobal(options = {}) {
  const interceptedAlerts = [];
  const originalAlert = window.alert;
  if (options?.silent) {
    window.alert = message => {
      interceptedAlerts.push(String(message || ''));
      console.info('Alerte Comptabilité interceptée pendant la sauvegarde globale:', message);
    };
  }

  try {
    ensureVatStructures();
    ensurePurchaseRowIds();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));

    const chantierSynced = await syncPurchasesToChantiers(false);
    let driveSynced = false;
    let driveError = '';

    if (googleAccessToken) {
      try {
        driveSynced = await saveCurrentYearJsonToDrive(false);
      } catch (error) {
        driveError = error?.message || String(error);
        console.error('Sauvegarde Cloudflare Comptabilité impossible.', error);
      }
    }

    render();
    return {
      ok: true,
      module: 'comptabilite',
      local: true,
      drive: !!googleAccessToken && driveSynced,
      chantierSynced,
      alertsIntercepted: interceptedAlerts.length,
      warnings: [driveError && `Cloudflare sync: ${driveError}`].filter(Boolean)
    };
  } finally {
    if (options?.silent) window.alert = originalAlert;
  }
}

window.BastComptaModule = {
  name: 'Comptabilité',
  save: saveFromPortalGlobal,
  saveData,
  getChangeSnapshot: () => data,
  getDashboardMetrics: () => {
    const summary = totals();
    return {
      salesNet: summary.salesNet,
      purchasesNet: summary.purchasesNet,
      payableVat: summary.payableVat,
      receivableVat: summary.receivableVat,
      estimatedProfit: summary.estimatedProfit,
      period: data.company?.period || String(new Date().getFullYear())
    };
  },
  getStatus: () => ({ ready: true, module: 'comptabilite' })
};


window.addEventListener('load', async () => {
  ensureVatStructures();
  applyVatRegimeRules();
  render();
  await initDriveClientOnly();

  try {
    window.parent.postMessage({
      type: 'BASTCOMPTA_DRIVE_STATUS_REQUEST'
    }, window.location.origin);
  } catch (error) {
    console.error('Impossible de demander le statut Cloudflare au portail.', error);
  }
});

// Navigation reçue depuis le menu latéral du portail.
window.addEventListener('message', event => {
  if (window.location.origin && window.location.origin !== 'null' && event.origin !== window.location.origin) return;
  const message = event.data || {};
  if (message.type === 'BASTCOMPTA_SET_ACTIVE_PAGE' && pageDefs.some(page => page.key === message.pageKey)) {
    activePage = message.pageKey;
    render();
  }
});

// Refresh date-dependent views when returning to the application, without saving data.
document.addEventListener('visibilitychange',()=>{if(!document.hidden && ['loans','balance'].includes(activePage))render();});
