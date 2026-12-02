if (new URLSearchParams(window.location.search).get("embedded") === "1") document.body.classList.add("bast-embedded");
// BastCompta - module Gestion commerciale

const STORAGE_KEY = window.BastComptaStorageKeys?.documents || 'devis-facture-style-vrai-document';
const DRIVE_SYNC_FILE_NAME = 'bastcompta-crm-sync.json';

let googleAccessToken = null;
let googleDriveFiles = [];
let selectedDriveFileId = '';
let selectedDriveFileIds = [];

function notifyPortalBusinessChange(detail, beforeSnapshot = null) {
  try {
    window.parent?.BastComptaPortal?.markChanged?.('devis-facture', detail, beforeSnapshot);
  } catch (error) {
    console.warn('Signalement de modification indisponible', error);
  }
}

function saveBusinessData(detail = 'Donnée de Gestion commerciale modifiée') {
  notifyPortalBusinessChange(detail);
  return saveData(false);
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
  googleAccessToken = null;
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

const defaultLines = () => ([
  {
    description: '',
    qty: 1,
    unit: 'p',
    unitPrice: 0,
    costPrice: 0,
    discount: 0,
    vatRate: 21
  }
]);

const defaultData = {
  company: {
    name: '',
    address: '',
    city: '',
    phone: '',
    email: '',
    website: '',
    vat: '',
    iban: '',
    bic: '',
    conditions: '',
    logo: ''
  },
  quote: {
    documentNumber: '',
    clientNumber: '',
    clientVat: '',
    clientId: '',
    clientName: '',
    clientEmail: '',
    address: '',
    date: '',
    validity: '',
    siteName: '',
    chantierId: '',
    lines: defaultLines(),
    suppliesEnabled: false,
    suppliesLines: defaultLines(),
    notes: ''
  },
  invoice: {
    documentNumber: '',
    clientNumber: '',
    clientVat: '',
    clientId: '',
    clientName: '',
    clientEmail: '',
    address: '',
    date: '',
    dueDate: '',
    siteName: '',
    chantierId: '',
    paidAmount: 0,
    status: 'draft',
    linkedInvoiceNumber: '',
    creditNoteReason: '',
    lines: defaultLines(),
    suppliesEnabled: false,
    suppliesLines: defaultLines(),
    notes: ''
  },
  reminder: {
    documentNumber: '',
    clientNumber: '',
    clientVat: '',
    clientId: '',
    clientName: '',
    clientEmail: '',
    address: '',
    date: '',
    dueDate: '',
    siteName: '',
    chantierId: '',
    paidAmount: 0,
    lines: defaultLines(),
    suppliesEnabled: false,
    suppliesLines: defaultLines(),
    notes: ''
  },
  communication: {
    clientNumber: '',
    invoiceYear: '',
    invoiceNumber: '',
    controlNumber: '',
    formatted: ''
  },
  tarifs: {
    categories: [],
    items: []
  },
  clients: [],
  mail: {
    recentEmails: [],
    sender: {
      name: '',
      email: ''
    },
    defaultCc: '',
    sentItems: [],
    quoteSubject: 'Votre devis {documentNumber}',
    quoteBody: `Bonjour {clientName},

Veuillez trouver ci-joint votre devis {documentNumber}.

Cordialement,
{companyName}`,
    invoiceSubject: 'Votre facture {documentNumber}',
    invoiceBody: `Bonjour {clientName},

Veuillez trouver ci-joint votre facture {documentNumber} d'un montant de {totalTTC}.

Cordialement,
{companyName}`,
    reminderSubject: 'Votre rappel {documentNumber}',
    reminderBody: `Bonjour {clientName},

Veuillez trouver ci-joint votre rappel {documentNumber} concernant le solde restant de {totalTTC}.

Cordialement,
{companyName}`
  }
};

const pageDefs = [
  { key: 'quote', label: 'Devis' },
  { key: 'invoice', label: 'Facture' },
  { key: 'tarifs', label: 'Tarifs' },
  { key: 'suppliers', label: 'Fournisseurs', external: 'fournisseurs.html?embedded=1' },
  { key: 'reminder', label: 'Rappel' },
  { key: 'sent', label: 'Messages envoyés' },
  { key: 'communication', label: 'Communication structurée' },
  { key: 'peppol', label: 'Peppol / Doccle' },
  { key: 'settings', label: 'Paramètres' }
];

let data = loadData();
let activePage = 'quote';
let crmExpandedClientId = '';
const manualChantierEditors = new Set();
let crmSearchTerm = '';
let driveFileIndex = {};
let tarifsLocalDirty = false;
let tarifsLastLocalEditAt = Number(data?.tarifs?.updatedAt || 0) || 0;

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

async function saveData(showAlert = true) {
  const btn = document.getElementById('saveButton');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Sauvegarde...';
  }

  try {
    syncCommunicationFromInvoice(false);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    const chantierLinked = await syncAllDocumentsToChantiers(showAlert && !!googleAccessToken);

    if (showAlert) {
      if (googleAccessToken) {
        let syncSaved = false;
        let exportedDocs = [];

        try {
          syncSaved = await saveSyncToDrive(false);
          if (syncSaved) tarifsLocalDirty = false;
        } catch (error) {
          console.error(error);
        }

        try {
          exportedDocs = await exportAvailableDocumentsToDrive(false);
        } catch (error) {
          console.error(error);
        }

        if (syncSaved && exportedDocs.length) {
          alert(`Données sauvegardées localement, CRM synchronisé, ${chantierLinked ? 'suivi client synchronisé, ' : ''}et documents exportés sur Cloudflare : ${exportedDocs.join(', ')}`);
        } else if (syncSaved) {
          alert(`Données sauvegardées localement et synchronisées avec Cloudflare (CRM, paramètres, documents${chantierLinked ? ' et suivis client' : ''}).`);
        } else if (exportedDocs.length) {
          alert(`Données sauvegardées localement, ${chantierLinked ? 'suivi client synchronisé, ' : ''}et documents exportés sur Cloudflare : ${exportedDocs.join(', ')}`);
        } else {
          alert(`Données sauvegardées localement${chantierLinked ? ' et suivi client synchronisé' : ''}.`);
        }
      } else {
        alert(`Données sauvegardées localement${chantierLinked ? ' et suivi client synchronisé' : ''}.`);
      }
    }

    render();

  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Sauvegarder';
    }
  }
}

function exportDataLocal() {
  syncCommunicationFromInvoice(false);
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
    const docType = normalizeDocTypeFromName(file.name || '');

    if (docType === 'quote' && parsed.quote) {
      data.quote = mergeDeep(structuredClone(defaultData.quote), parsed.quote);
      activePage = 'quote';
    } else if (docType === 'invoice' && parsed.invoice) {
      data.invoice = mergeDeep(structuredClone(defaultData.invoice), parsed.invoice);
      activePage = 'invoice';
    } else if (docType === 'reminder' && parsed.reminder) {
      data.reminder = mergeDeep(structuredClone(defaultData.reminder), parsed.reminder);
      activePage = 'reminder';
    } else {
      throw new Error('Type de document inconnu.');
    }

    syncCommunicationFromInvoice(false);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    render();
    alert(`Import réussi : ${file.name}`);
  } catch (error) {
    console.error(error);
    alert("Le fichier sélectionné n'est pas un JSON valide.");
  } finally {
    event.target.value = '';
  }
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
function getDriveDocsByType(type) {
  return googleDriveFiles.filter(file => normalizeDocTypeFromName(file.name) === type);
}

function renderDriveColumn(type, title) {
  const docs = getDriveDocsByType(type);
  const items = docs.map(file => {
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
              <div class="hint">Radio = charger. Case = télécharger ou supprimer.</div>
            </div>
            <div class="drive-file-date">${escapeHtml(dateLabel)}</div>
          </div>
        `;
  }).join('');

  return `
        <div class="crm-drive-column">
          <h3 style="margin:0 0 10px; font-size:18px;">${escapeHtml(title)}${docs.length ? ` (${docs.length})` : ''}</h3>
          <div class="drive-file-list">
            ${items || `<div class="simple-box">Aucun ${escapeHtml(title.toLowerCase())} sur Cloudflare.</div>`}
          </div>
        </div>
      `;
}

function getDriveFileName(docKey = '') {
  const numbers = {
    quote: String(data.quote.documentNumber || '').trim(),
    invoice: String(data.invoice.documentNumber || '').trim(),
    reminder: String(data.reminder?.documentNumber || '').trim()
  };
  const prefixes = {
    quote: 'devis',
    invoice: 'facture',
    reminder: 'rappel'
  };

  if (docKey && numbers[docKey]) {
    return `${prefixes[docKey]}-${numbers[docKey]}.json`;
  }

  if (activePage === 'quote' && numbers.quote) return `devis-${numbers.quote}.json`;
  if (activePage === 'invoice' && numbers.invoice) return `facture-${numbers.invoice}.json`;
  if (activePage === 'reminder' && numbers.reminder) return `rappel-${numbers.reminder}.json`;
  if (numbers.quote) return `devis-${numbers.quote}.json`;
  if (numbers.invoice) return `facture-${numbers.invoice}.json`;
  if (numbers.reminder) return `rappel-${numbers.reminder}.json`;

  return 'devis-facture-sans-numero.json';
}

async function loadDriveFiles(showAlert = true) {
  if (!googleAccessToken) {
    if (showAlert) alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  try {
    const list = await driveFilesList({
      spaces: 'appDataFolder',
      q: `mimeType='application/json' and trashed=false`,
      orderBy: 'modifiedTime desc',
      pageSize: 100,
      fields: 'files(id, name, modifiedTime)'
    });

    if (!list) return;

    googleDriveFiles = (list.result.files || []).filter(file => {
      const hiddenSyncNames = ['bastcompta-devis-facture-sync.json', DRIVE_SYNC_FILE_NAME];
      const name = String(file.name || '');
      return !hiddenSyncNames.includes(name)
        && (name.includes('devis-') || name.includes('facture-') || name.includes('rappel-') || name.includes('NC-'));
    });
    const validIds = new Set(googleDriveFiles.map(file => file.id));
    selectedDriveFileIds = selectedDriveFileIds.filter(id => validIds.has(id));

    if (selectedDriveFileId && !validIds.has(selectedDriveFileId)) {
      selectedDriveFileId = '';
    }

    if (!selectedDriveFileId && googleDriveFiles.length) {
      selectedDriveFileId = googleDriveFiles[0].id;
    }

    driveFileIndex = Object.fromEntries(
      Object.entries(driveFileIndex).filter(([id]) => validIds.has(id))
    );

    render();

    // Ne construit plus automatiquement l'index complet de tous les documents Cloudflare.
    // Cet index est chargé à la demande à l'ouverture du CRM, ou plus tard en arrière-plan.
    if (activePage === 'crm') {
      ensureDriveIndexForCrm(false).catch(console.error);
    }

  } catch (error) {
    console.error(error);

    if (showAlert) alert("Impossible de charger la liste des sauvegardes Cloudflare. Vérifie la connexion Cloudflare dans le portail.");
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

  await loadDriveJsonFileById(selectedDriveFileId, true);
}

async function downloadSelectedJsonFromDrive() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return;
  }

  const fileIds = selectedDriveFileIds.length ? [...selectedDriveFileIds] : (selectedDriveFileId ? [selectedDriveFileId] : []);

  if (!fileIds.length) {
    activePage = 'crm';
    render();
    alert('Choisis au moins une sauvegarde Cloudflare.');
    return;
  }

  try {
    for (const fileId of fileIds) {
      const file = googleDriveFiles.find(f => f.id === fileId);

      const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: {
          Authorization: `Bearer ${googleAccessToken}`
        }
      });

      if (!res) return;

      if (!res.ok) {
        throw new Error(await res.text());
      }

      const content = await res.text();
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

  if (!confirm(fileIds.length === 1
    ? 'Supprimer cette sauvegarde définitivement ?'
    : `Supprimer définitivement ces ${fileIds.length} sauvegardes ?`)) return;

  try {
    for (const fileId of fileIds) {
      const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${googleAccessToken}`
        }
      });
      if (!res) return;
      if (!res.ok) throw new Error(await res.text());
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

      const metadata = {
        name: file.name,
        parents: ['appDataFolder']
      };

      const existing = await driveFilesList({
        spaces: 'appDataFolder',
        q: `name='${escapeDriveQueryValue(file.name)}' and trashed=false`,
        fields: 'files(id, name)'
      });

      if (!existing) return;
      const files = existing.result.files || [];

      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append('file', new Blob([JSON.stringify(parsed, null, 2)], { type: 'application/json' }));

      let url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name';
      let method = 'POST';

      if (isUpdate) {
        url = `https://www.googleapis.com/upload/drive/v3/files/${files[0].id}?uploadType=multipart&fields=id,name`;
        method = 'PATCH';
      }

      const res = await googleDriveFetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${googleAccessToken}`
        },
        body: form
      });

      if (!res) return;

      if (!res.ok) {
        throw new Error(await res.text());
      }

      const saved = await res.json();
      selectedDriveFileId = saved.id;
      importedCount += 1;
    }

    await loadDriveFiles();

    alert(importedCount === 1
      ? '1 fichier local a été envoyé vers Cloudflare.'
      : `${importedCount} fichiers locaux ont été envoyés vers Cloudflare.`);
  } catch (error) {
    console.error(error);
    alert("Échec de l'envoi du fichier local vers Cloudflare.");
  } finally {
    event.target.value = '';
  }
}

function money(value) {
  return new Intl.NumberFormat('fr-BE', {
    style: 'currency',
    currency: 'EUR'
  }).format(Number(value || 0));
}

function num(value, digits = 2) {
  return Number(value || 0).toFixed(digits);
}

function toNumber(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function escapeHtml(str) {
  return BastFormatters.escapeHtml(str);
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/`/g, '&#096;');
}

function autoResize(el) {
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

function setField(path, value) {
  const keys = path.split('.');
  let ref = data;
  for (let i = 0; i < keys.length - 1; i++) ref = ref[keys[i]];
  const lastKey = keys[keys.length - 1];
  const previousValue = ref[lastKey];
  const beforeSnapshot = getDevisFactureChangeSnapshot();
  ref[lastKey] = value;
  if (String(previousValue ?? '') !== String(value ?? '')) {
    const documentLabel = ({ quote: 'Devis', invoice: 'Facture', reminder: 'Rappel' })[keys[0]] || 'Document';
    notifyPortalBusinessChange(`${documentLabel} modifié`, beforeSnapshot);
  }
  saveData(false);
}


function getDocumentLabel(docKey) {
  return ({ quote: 'Devis', invoice: 'Facture', reminder: 'Rappel' })[docKey] || 'Document';
}

function setDocumentField(docKey, field, value, extraChanges = null) {
  const doc = data[docKey];
  if (!doc) return;
  const previousValue = doc[field];
  const beforeSnapshot = getDevisFactureChangeSnapshot();
  doc[field] = value;
  if (typeof extraChanges === 'function') extraChanges(doc);
  if (String(previousValue ?? '') !== String(value ?? '')) {
    notifyPortalBusinessChange(`${getDocumentLabel(docKey)} modifié`, beforeSnapshot);
  }
  saveData(false);
}

function setDocumentLineField(docKey, section, index, field, value) {
  const row = data?.[docKey]?.[section]?.[index];
  if (!row) return;
  const previousValue = row[field];
  const beforeSnapshot = getDevisFactureChangeSnapshot();
  const legacyTotal = row.costTotal !== undefined && row.costTotal !== null && row.costTotal !== '';
  if (field === 'qty' && legacyTotal) {
    row.costPrice = BastDocumentCalculations.lineUnitCost(row);
    delete row.costTotal;
  }
  row[field] = value;
  // Une nouvelle saisie unitaire remplace l’ancien champ de coût total.
  if (field === 'costPrice') delete row.costTotal;
  if (String(previousValue ?? '') !== String(value ?? '') || (field === 'costPrice' && legacyTotal)) {
    const fieldLabels = {
      description: 'description',
      qty: 'quantité',
      unit: 'unité',
      unitPrice: 'prix unitaire',
      costPrice: 'prix de revient',
      costTotal: 'prix de revient total',
      discount: 'remise',
      vatRate: 'TVA'
    };
    notifyPortalBusinessChange(`${getDocumentLabel(docKey)} : ${fieldLabels[field] || 'ligne'} modifiée`, beforeSnapshot);
  }
  saveData(false);
}

function lineBase(row) {
  return BastDocumentCalculations.lineBase(row);
}

function lineDiscountAmount(row) {
  return BastDocumentCalculations.lineDiscountAmount(row);
}

function lineNet(row) {
  return BastDocumentCalculations.lineNet(row);
}

function lineVat(row) {
  return BastDocumentCalculations.lineVat(row);
}

function lineTvac(row) {
  return BastDocumentCalculations.lineTvac(row);
}

function lineCost(row) {
  return BastDocumentCalculations.lineCost(row);
}

function lineSupplyMargin(row) {
  return BastDocumentCalculations.lineSupplyMargin(row);
}

function totalsFor(docKey) {
  return BastDocumentCalculations.totalsForDocument(data[docKey]);
}

const CHANTIERS_STORAGE_KEY = window.BastComptaStorageKeys?.clients || 'bastcompta-chantiers-v1';
const CHANTIERS_DRIVE_SYNC_FILE_NAME = 'bastcompta-chantiers-sync.json';

function chantierSlug(value) {
  return BastCrmModel.slug(value) || 'chantier';
}

function loadChantiersLocalData() {
  try {
    const raw = localStorage.getItem(CHANTIERS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      version: parsed.version || 1,
      projects: Array.isArray(parsed.projects) ? parsed.projects : []
    };
  } catch (error) {
    console.error('Impossible de lire les suivis client locaux.', error);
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

function getClientTrackingKey(doc) {
  return BastCrmModel.trackingKey(doc);
}

function normalizeClientTrackingTitle(doc) {
  return String(doc.clientName || doc.clientNumber || 'Client').trim() || 'Client';
}

function findOrCreateChantierProject(chantiersData, doc) {
  const clientName = String(doc.clientName || '').trim();
  if (!clientName) return null;

  const clientId = String(doc.clientId || '').trim();
  const clientRef = String(doc.clientNumber || '').trim();
  const fallbackClientSlug = chantierSlug(clientName || clientRef || clientId);

  const matches = chantiersData.projects.filter(item => BastCrmModel.sameDocumentClient(item, doc));
  let project = matches.find(item => item.id === doc.chantierId)
    || BastProjectLinks.findProject(matches, doc, getClientTrackingKey)
    || (matches.length === 1 ? matches[0] : null);

  if (!project) {
    project = {
      id: `client-${fallbackClientSlug}-${Date.now().toString(36)}`,
      title: normalizeClientTrackingTitle(doc),
      clientId,
      clientName,
      clientRef,
      address: doc.address || '',
      description: '',
      status: 'active',
      startDate: doc.date || '',
      endDate: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      quoteAmount: 0,
      linkedQuotes: [],
      linkedInvoices: [],
      linkedReminders: [],
      costs: [],
      documents: [],
      tasks: [],
      notes: [],
      timeline: []
    };
    chantiersData.projects.unshift(project);
  } else {
    project.title = project.clientName || normalizeClientTrackingTitle(doc);
    project.clientId = project.clientId || clientId;
    project.clientName = project.clientName || clientName;
    project.clientRef = project.clientRef || clientRef;
    project.address = project.address || doc.address || '';
    BastProjectLinks.ensureCollections(project);
  }

  doc.chantierId = project.id;
  return project;
}

function upsertProjectMoneyItem(list, payload) {
  return BastProjectLinks.upsertMoneyItem(list, payload,
    () => `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
}

function addChantierTimeline(project, text) {
  BastProjectLinks.addTimelineEvent(project, text, {
    createId: () => `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    now: () => new Date().toISOString()
  });
}

function syncDocumentToChantiers(docKey) {
  const doc = data[docKey];
  if (!doc) return false;

  const siteName = String(doc.siteName || '').trim();
  const clientName = String(doc.clientName || '').trim();
  const documentNumber = String(doc.documentNumber || '').trim();
  if (!clientName || !documentNumber) return false;

  const chantiersData = loadChantiersLocalData();
  const project = findOrCreateChantierProject(chantiersData, doc);
  if (!project) return false;

  const totals = totalsFor(docKey);
  const item = {
    id: `${docKey}-${documentNumber}`,
    documentUid: `${docKey}-${documentNumber}`,
    date: doc.date || '',
    ref: documentNumber,
    description: `${docKey === 'quote' ? 'Devis' : docKey === 'invoice' ? 'Facture' : 'Rappel'} ${documentNumber}`,
    // Suivi client : total facturé au client = prestations + fournitures.
    amount: roundMoney(totals.htva),
    clientHtva: roundMoney(totals.htva),
    totalClientHtva: roundMoney(totals.htva),
    workHtva: roundMoney(totals.workHtva ?? totals.htva),
    htva: roundMoney(totals.workHtva ?? totals.htva),
    vat: roundMoney(totals.vat),
    tvac: roundMoney(totals.tvac),
    suppliesSaleHtva: roundMoney(totals.suppliesSaleHtva ?? totals.suppliesHtva ?? 0),
    suppliesHtva: roundMoney(totals.suppliesSaleHtva ?? totals.suppliesHtva ?? 0),
    suppliesCost: roundMoney(totals.suppliesCostHtva ?? 0),
    suppliesCostHtva: roundMoney(totals.suppliesCostHtva ?? 0),
    costHtva: roundMoney(totals.suppliesCostHtva ?? 0),
    suppliesVat: roundMoney(totals.suppliesVat ?? 0),
    suppliesTvac: roundMoney(totals.suppliesTvac ?? 0),
    source: 'devis-facture',
    docKey,
    clientId: doc.clientId || '',
    clientName,
    clientRef: doc.clientNumber || '',
    siteName,
    suiviClientId: project.id,
    chantierId: project.id,
    ...(docKey === 'invoice' ? { rawDocument: structuredClone(doc) } : {})
  };

  if (docKey === 'quote') {
    upsertProjectMoneyItem(project.linkedQuotes, item);
    if (!project.quoteAmount || project.quoteAmount < item.htva) project.quoteAmount = item.htva;
  } else if (docKey === 'invoice') {
    upsertProjectMoneyItem(project.linkedInvoices, item);
  } else if (docKey === 'reminder') {
    if (!Array.isArray(project.linkedReminders)) project.linkedReminders = [];
    upsertProjectMoneyItem(project.linkedReminders, item);
  }

  project.updatedAt = new Date().toISOString();
  addChantierTimeline(project, `${item.description} synchronisé dans le suivi client global.`);
  saveChantiersLocalData(chantiersData);
  return true;
}

async function syncAllDocumentsToChantiers(saveDrive = false) {
  // Ne pas utiliser .some() ici : il s’arrête au premier document lié.
  // On veut synchroniser devis + facture + rappel dans le même passage.
  const results = ['quote', 'invoice', 'reminder'].map(docKey => syncDocumentToChantiers(docKey));
  const changed = results.some(Boolean);
  if (changed && saveDrive && googleAccessToken) {
    await saveChantiersSyncToDrive(false);
  }
  return changed;
}

async function saveChantiersSyncToDrive(showErrorAlert = false) {
  if (!googleAccessToken) return false;

  try {
    const chantiersData = loadChantiersLocalData();
    const content = JSON.stringify(chantiersData, null, 2);
    const existing = await driveFilesList({
      spaces: 'appDataFolder',
      q: `name='${CHANTIERS_DRIVE_SYNC_FILE_NAME}' and trashed=false`,
      fields: 'files(id, name)'
    }, false);

    if (!existing) return false;
    const files = existing.result.files || [];
    const isUpdate = files.length > 0;

    const metadata = isUpdate
      ? { name: CHANTIERS_DRIVE_SYNC_FILE_NAME }
      : { name: CHANTIERS_DRIVE_SYNC_FILE_NAME, parents: ['appDataFolder'] };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([content], { type: 'application/json' }));

    let url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name';
    let method = 'POST';
    if (isUpdate) {
      url = `https://www.googleapis.com/upload/drive/v3/files/${files[0].id}?uploadType=multipart&fields=id,name`;
      method = 'PATCH';
    }

    const res = await googleDriveFetch(url, {
      method,
      headers: { Authorization: `Bearer ${googleAccessToken}` },
      body: form
    }, false);

    return !!res && res.ok;
  } catch (error) {
    console.error(error);
    if (showErrorAlert) alert('La synchronisation des suivis client vers Cloudflare a échoué.');
    return false;
  }
}

async function syncCurrentDocumentToChantierFromButton(docKey) {
  const ok = syncDocumentToChantiers(docKey);
  if (ok && googleAccessToken) await saveChantiersSyncToDrive(false);
  alert(ok
    ? 'Le document est lié au chantier.'
    : 'Indique au minimum un client, un nom de chantier et un numéro de document.');
}

function roundMoney(value) {
  return Math.round((toNumber(value) + Number.EPSILON) * 100) / 100;
}

const DOCUMENT_NUMBER_CONFIG = BastDocumentNumbering.config;

function getCurrentDocumentYear() {
  return String(new Date().getFullYear());
}

function formatDocumentNumber(kind, year, sequence) {
  return BastDocumentNumbering.format(kind, year, sequence);
}

function parseBusinessDocumentNumber(value) {
  return BastDocumentNumbering.parse(value);
}

function addDocumentNumberCandidate(candidates, value, source = '') {
  const parsed = parseBusinessDocumentNumber(value);
  if (!parsed || !parsed.kind || !parsed.sequence) return;
  candidates.push({ ...parsed, source });
}

function collectDocumentNumberCandidates() {
  const candidates = [];

  addDocumentNumberCandidate(candidates, data.quote?.documentNumber, 'quote.current');
  addDocumentNumberCandidate(candidates, data.invoice?.documentNumber, 'invoice.current');
  addDocumentNumberCandidate(candidates, data.reminder?.documentNumber, 'reminder.current');

  (googleDriveFiles || []).forEach(file => {
    addDocumentNumberCandidate(candidates, file?.name, 'drive.name');
  });

  for (const project of loadChantiersLocalData().projects) {
    for (const item of project.linkedInvoices || []) {
      addDocumentNumberCandidate(candidates, item.ref, 'suivi-client.invoice');
    }
  }

  Object.values(driveFileIndex || {}).forEach(meta => {
    addDocumentNumberCandidate(candidates, meta?.documentNumber, 'drive.index');
  });

  return candidates;
}

function getHighestDocumentSequence(kind, year = getCurrentDocumentYear()) {
  return BastDocumentNumbering.highest(kind, year, collectDocumentNumberCandidates());
}

function generateNextDocumentNumber(kind, year = getCurrentDocumentYear()) {
  return BastDocumentNumbering.next(kind, year, collectDocumentNumberCandidates());
}

async function refreshDocumentNumberSources() {
  if (!googleAccessToken || !window.gapi?.client) return;
  try {
    await loadDriveFiles(false);
    await ensureDriveFileIndex(true);
  } catch (error) {
    console.error('Impossible de rafraîchir les sources de numérotation.', error);
  }
}

function setAutomaticDocumentNumber(docKey, kind = docKey, force = false) {
  const doc = data[docKey];
  if (!doc) return '';
  if (!force && String(doc.documentNumber || '').trim()) return doc.documentNumber;
  const nextNumber = generateNextDocumentNumber(kind);
  doc.documentNumber = nextNumber;
  return nextNumber;
}

function setDefaultDocumentDates(docKey) {
  const doc = data[docKey];
  if (!doc) return;
  const today = new Date().toISOString().slice(0, 10);
  if (!doc.date) doc.date = today;
}

async function prepareNewDocument(docKey, kind = docKey) {
  await refreshDocumentNumberSources();
  setAutomaticDocumentNumber(docKey, kind, true);
  setDefaultDocumentDates(docKey);
}

const INVOICE_STATUS_LABELS = {
  unpaid: 'À payer',
  paid: 'Payée',
  partial: 'Partiellement payée',
  overpaid: 'Trop payée',
  credit_note: 'Note de crédit'
};

function getInvoiceStatusLabel(status) {
  return INVOICE_STATUS_LABELS[status] || INVOICE_STATUS_LABELS.unpaid;
}

function getEffectiveInvoiceStatus(doc = data.invoice) {
  const totals = totalsFor('invoice');
  return BastDocumentCalculations.invoiceStatus(totals.tvac, doc?.paidAmount);
}

function setInvoiceStatus(status) {
  // Le statut facture est maintenant calculé automatiquement.
  saveData(false);
}

function cancelInvoice() {
  // Statut annulé supprimé.
  saveData(false);
}

function makeCreditNoteNumber(originalNumber) {
  return generateNextDocumentNumber('credit_note');
}

async function createCreditNoteFromInvoice() {
  const original = String(data.invoice.documentNumber || '').trim();
  if (!original) {
    alert('Indique d’abord un numéro de facture avant de créer une note de crédit.');
    return;
  }
  if (!confirm(`Créer une note de crédit liée à la facture ${original} ?\n\nUn numéro NC sera attribué automatiquement et les lignes seront reprises en négatif pour corriger la vente et la TVA.`)) return;

  notifyPortalBusinessChange('Note de crédit créée');
  await refreshDocumentNumberSources();
  const creditNumber = makeCreditNoteNumber(original);
  Object.assign(data.invoice, BastCreditNote.prepare(data.invoice, {
    originalNumber: original,
    creditNumber
  }));
  saveData(false);
  activePage = 'invoice';
  render();
}

function getInvoiceAccountingRowsForComptabilite() {
  const invoice = data.invoice || {};
  const status = getEffectiveInvoiceStatus(invoice);
  return BastDocumentCalculations.invoiceAccountingPayload(invoice, status);
}

window.getInvoiceAccountingRowsForComptabilite = getInvoiceAccountingRowsForComptabilite;

async function archiveInvoiceForAccounting(invoiceNumber) {
  const expected = normalizeInvoiceLookupValue(invoiceNumber);
  if (!expected || normalizeInvoiceLookupValue(data.invoice?.documentNumber) !== expected) return null;
  return await exportDocTypeToDrive('invoice', false);
}
window.archiveInvoiceForAccounting = archiveInvoiceForAccounting;


function sendInvoiceToAccountingFromIframe() {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'BASTCOMPTA_SEND_INVOICE_TO_ACCOUNTING' }, window.location.origin);
      return;
    }
  } catch (error) {
    console.error(error);
  }
  alert('Cette action doit être utilisée depuis le portail BastCompta.');
}

window.sendInvoiceToAccountingFromIframe = sendInvoiceToAccountingFromIframe;

function createEmptyLine() {
  return {
    description: '',
    qty: 1,
    unit: 'p',
    unitPrice: 0,
    costPrice: 0,
    discount: 0,
    vatRate: 21
  };
}

function addLine(docKey, section = 'lines', position = null) {
  const rows = data?.[docKey]?.[section];
  if (!Array.isArray(rows)) return;
  const index = position === null ? rows.length : Number(position);
  if (!Number.isInteger(index) || index < 0 || index > rows.length) return;
  notifyPortalBusinessChange('Ligne ajoutée au document');
  rows.splice(index, 0, createEmptyLine());
  saveData(false);
}

function moveDocumentLine(docKey, section, index, offset) {
  const rows = data?.[docKey]?.[section];
  const target = index + offset;
  if (!Array.isArray(rows) || !Number.isInteger(index) || ![-1, 1].includes(offset)
    || index < 0 || index >= rows.length || target < 0 || target >= rows.length) return;
  notifyPortalBusinessChange('Ordre des lignes du document modifié');
  const [row] = rows.splice(index, 1);
  rows.splice(target, 0, row);
  saveData(false);
}

function deleteLine(docKey, section, index) {
  if (!confirm('Supprimer cette ligne ?')) return;
  notifyPortalBusinessChange('Ligne supprimée du document');
  data[docKey][section].splice(index, 1);
  if (!data[docKey][section].length) {
    data[docKey][section].push(createEmptyLine());
  }
  saveData(false);
}

function toggleSupplies(docKey, checked) {
  notifyPortalBusinessChange(checked ? 'Fournitures activées' : 'Fournitures désactivées');
  data[docKey].suppliesEnabled = checked;
  if (!Array.isArray(data[docKey].suppliesLines) || !data[docKey].suppliesLines.length) {
    data[docKey].suppliesLines = defaultLines();
  }
  saveData(false);
}

async function copyQuoteToInvoice() {
  if (!confirm('Reprendre les données du devis dans la facture ? Cela remplacera les données actuelles de la facture.')) return;

  Object.assign(data.invoice, BastDocumentTransfer.quoteToInvoice(data.quote));

  await prepareNewDocument('invoice', 'invoice');

  notifyPortalBusinessChange('Devis repris dans la facture');
  saveData(false);
  activePage = 'invoice';
  render();
}

async function copyInvoiceToReminder() {
  if (!confirm('Reprendre les données de la facture dans le rappel ? Cela remplacera les données actuelles du rappel.')) return;

  Object.assign(data.reminder, BastDocumentTransfer.invoiceToReminder(data.invoice));

  await prepareNewDocument('reminder', 'reminder');

  notifyPortalBusinessChange('Facture reprise dans le rappel');
  saveData(false);
  activePage = 'reminder';
  render();
}

async function resetDocumentLocal(docKey) {
  const labels = {
    quote: 'devis',
    invoice: 'facture',
    reminder: 'rappel'
  };
  const label = labels[docKey] || 'document';

  if (!confirm(`Créer un nouveau ${label} ?\n\nLe document actuel sera vidé localement et un nouveau numéro sera attribué automatiquement.`)) return;

  data[docKey] = structuredClone(defaultData[docKey]);
  await prepareNewDocument(docKey, docKey);

  if (docKey === 'invoice') {
    syncCommunicationFromInvoice(false);
  }

  // Un nouveau document vide devient simplement le brouillon courant.
  // Il ne sera signalé comme modifié qu'après une vraie saisie.
  saveData(false);
  render();
}


function closeToolbarMenus() {
  document.querySelectorAll('.menu-panel.open').forEach(panel => panel.classList.remove('open'));
}

function toggleToolbarMenu(event, menuId) {
  event.stopPropagation();
  const target = document.getElementById(menuId);
  if (!target) return;

  const shouldOpen = !target.classList.contains('open');
  closeToolbarMenus();
  if (shouldOpen) {
    target.classList.add('open');
  }
}

function getInvoicePaymentText() {
  const totals = totalsFor('invoice');
  const balance = BastDocumentCalculations.paymentBalance(totals.tvac, data.invoice.paidAmount);

  return `Paiement : ${money(balance)}
Compte : ${data.company.iban || 'IBAN'}
Communication : ${data.communication.formatted || '+++...+++'}`;
}

function normalizeClientNumber(value) {
  return BastDocumentCalculations.normalizeClientNumber(value);
}

function normalizeYear(value) {
  return BastDocumentCalculations.normalizeYear(value);
}

function normalizeInvoiceNumber(value) {
  return BastDocumentCalculations.normalizeInvoiceNumber(value);
}

function computeStructuredCommunication(clientNumber, invoiceYear, invoiceNumber) {
  return BastDocumentCalculations.structuredCommunication(clientNumber, invoiceYear, invoiceNumber);
}

function syncCommunicationFromInvoice(shouldRender = true) {
  // On force l'utilisation des données de la facture uniquement
  const clientSource = data.invoice.clientNumber;
  const yearSource = data.invoice.date ? String(data.invoice.date).slice(0, 4) : '';

  const invoiceDigits = String(data.invoice.documentNumber || '').replace(/\D/g, '');
  const invoiceShort = invoiceDigits ? invoiceDigits.slice(-2) : '';

  const result = computeStructuredCommunication(clientSource, yearSource, invoiceShort);

  data.communication.clientNumber = normalizeClientNumber(clientSource);
  data.communication.invoiceYear = normalizeYear(yearSource);
  data.communication.invoiceNumber = normalizeInvoiceNumber(invoiceShort);
  data.communication.controlNumber = result.control;
  data.communication.formatted = result.formatted;

  if (shouldRender) render();
  return result;
}


function getSyncDriveFileName() {
  return DRIVE_SYNC_FILE_NAME;
}

async function saveSyncToDrive(showErrorAlert = false) {
  if (!googleAccessToken) return false;

  try {
    const fileName = getSyncDriveFileName();
    const syncPayload = {
      company: mergeDeep(structuredClone(defaultData.company), data.company || {}),
      clients: Array.isArray(data.clients) ? data.clients : [],
      mail: {
        recentEmails: Array.isArray(data.mail?.recentEmails) ? data.mail.recentEmails : [],
        sender: mergeDeep(structuredClone(defaultData.mail.sender), data.mail?.sender || {}),
        defaultCc: data.mail?.defaultCc || '',
        sentItems: Array.isArray(data.mail?.sentItems) ? data.mail.sentItems.slice(0, 500) : [],
        quoteSubject: data.mail?.quoteSubject || defaultData.mail.quoteSubject,
        quoteBody: data.mail?.quoteBody || defaultData.mail.quoteBody,
        invoiceSubject: data.mail?.invoiceSubject || defaultData.mail.invoiceSubject,
        invoiceBody: data.mail?.invoiceBody || defaultData.mail.invoiceBody,
        reminderSubject: data.mail?.reminderSubject || defaultData.mail.reminderSubject,
        reminderBody: data.mail?.reminderBody || defaultData.mail.reminderBody
      },
      tarifs: {
        updatedAt: Number(data.tarifs?.updatedAt || tarifsLastLocalEditAt || 0),
        categories: Array.isArray(data.tarifs?.categories) ? cleanTarifCategories(data.tarifs.categories) : [],
        subcategories: cleanTarifSubcategories(data.tarifs?.subcategories || []),
        items: Array.isArray(data.tarifs?.items) ? data.tarifs.items.map(normalizeTarifItem) : []
      }
    };
    const content = JSON.stringify(syncPayload, null, 2);

    const existing = await driveFilesList({
      spaces: 'appDataFolder',
      q: `name='${escapeDriveQueryValue(fileName)}' and trashed=false`,
      fields: 'files(id, name)'
    });

    if (!existing) return false;
    const files = existing.result.files || [];
    const isUpdate = files.length > 0;
    const metadata = isUpdate
      ? { name: fileName }
      : { name: fileName, parents: ['appDataFolder'] };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([content], { type: 'application/json' }));

    let url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name';
    let method = 'POST';

    if (isUpdate) {
      url = `https://www.googleapis.com/upload/drive/v3/files/${files[0].id}?uploadType=multipart&fields=id,name`;
      method = 'PATCH';
    }

    const res = await googleDriveFetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${googleAccessToken}`
      },
      body: form
    });

    if (!res) return false;

    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(errorText);
    }

    tarifsLocalDirty = false;
    return true;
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
    const list = await driveFilesList({
      spaces: 'appDataFolder',
      q: `name='${escapeDriveQueryValue(fileName)}' and trashed=false`,
      orderBy: 'modifiedTime desc',
      pageSize: 1,
      fields: 'files(id, name, modifiedTime)'
    });

    if (!list) return false;
    const file = (list.result.files || [])[0];
    if (!file) return false;

    const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`, {
      headers: {
        Authorization: `Bearer ${googleAccessToken}`
      }
    }, false);

    if (!res) return false;

    if (!res.ok) {
      throw new Error(await res.text());
    }

    const parsed = await res.json();
    if (parsed.company && typeof parsed.company === 'object') {
      data.company = mergeDeep(structuredClone(defaultData.company), parsed.company);
    }
    if (Array.isArray(parsed.clients)) {
      data.clients = parsed.clients.map(normalizeClient).filter(client => client.name);
    }
    if (parsed.mail && typeof parsed.mail === 'object') {
      const localSentItems = Array.isArray(data.mail?.sentItems) ? data.mail.sentItems : [];
      data.mail = mergeDeep(structuredClone(defaultData.mail), parsed.mail);
      data.mail.sentItems = BastMailHistory.merge(localSentItems, data.mail.sentItems);
    }
    if (parsed.tarifs && typeof parsed.tarifs === 'object') {
      ensureTarifsData();
      const localTarifsUpdatedAt = Number(data.tarifs?.updatedAt || tarifsLastLocalEditAt || 0);
      const driveTarifsUpdatedAt = Number(parsed.tarifs.updatedAt || 0);
      const localHasTarifs = Array.isArray(data.tarifs?.items) && data.tarifs.items.length > 0;
      const driveHasTarifs = Array.isArray(parsed.tarifs.items) && parsed.tarifs.items.length > 0;

      // Ne jamais écraser une saisie locale Tarifs non envoyée par la disquette.
      // C'était la cause du texte qui disparaissait après un rafraîchissement/focus.
      if (!tarifsLocalDirty && (!localHasTarifs || driveTarifsUpdatedAt > localTarifsUpdatedAt || (driveHasTarifs && !localTarifsUpdatedAt))) {
        data.tarifs = {
          updatedAt: driveTarifsUpdatedAt,
          categories: cleanTarifCategories(parsed.tarifs.categories || []),
          subcategories: cleanTarifSubcategories(parsed.tarifs.subcategories || []),
          items: Array.isArray(parsed.tarifs.items) ? parsed.tarifs.items.map(normalizeTarifItem) : []
        };
        tarifsLastLocalEditAt = driveTarifsUpdatedAt;
      }
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
}

async function downloadHiddenCrmSyncFromDrive() {
  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return false;
  }

  try {
    const fileName = getSyncDriveFileName();
    const list = await driveFilesList({
      spaces: 'appDataFolder',
      q: `name='${escapeDriveQueryValue(fileName)}' and trashed=false`,
      orderBy: 'modifiedTime desc',
      pageSize: 1,
      fields: 'files(id, name, modifiedTime)'
    }, false);

    if (!list) return false;
    const file = (list.result.files || [])[0];
    if (!file) {
      alert('Aucun fichier CRM caché trouvé sur Cloudflare.');
      return false;
    }

    const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`, {
      headers: {
        Authorization: `Bearer ${googleAccessToken}`
      }
    });

    if (!res) return false;

    if (!res.ok) {
      throw new Error(await res.text());
    }

    const content = await res.text();
    BastFileUtils.downloadBlob(new Blob([content], { type: 'application/json' }), file.name || fileName);

    alert(`Téléchargement terminé : ${file.name || fileName}`);
    return true;
  } catch (error) {
    console.error(error);
    alert("Échec du téléchargement du fichier CRM caché depuis Cloudflare.");
    return false;
  }
}


function createEmptyClient() {
  return BastCrmModel.empty(() => `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
}

function normalizeClient(client = {}) {
  return BastCrmModel.normalize(client, { createId: () => `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
}

function getClients() {
  const clients = Array.isArray(data.clients) ? data.clients : [];
  return BastCrmModel.sort(clients, { createId: () => `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
}

function clientLabel(client) {
  return BastCrmModel.label(client);
}

function saveClientRecord(client, shouldAlert = true) {
  const normalized = normalizeClient(client);

  if (!normalized.name) {
    if (shouldAlert) {
      alert('Renseigne au minimum le nom du client.');
    }
    return;
  }

  notifyPortalBusinessChange('Fiche client enregistrée');
  const list = Array.isArray(data.clients) ? [...data.clients] : [];
  const normalizedClientNumber = String(normalized.clientNumber || '').trim();

  let index = -1;

  if (normalized.id) {
    index = list.findIndex(item => item.id === normalized.id);
  }

  if (index < 0 && normalizedClientNumber) {
    index = list.findIndex(item =>
      String(item?.clientNumber || '').trim() === normalizedClientNumber
    );

    if (index >= 0) {
      normalized.id = list[index].id;
    }
  }

  if (index >= 0) {
    list[index] = {
      ...list[index],
      ...normalized
    };
  } else {
    list.push(normalized);
  }

  data.clients = list.filter(item => String(item?.name || '').trim());
  crmExpandedClientId = normalized.id;

  if (normalized.email) rememberClientEmail(normalized.email);
  saveData(false);

  if (shouldAlert) alert("Client enregistré dans le carnet d'adresses.");
}

function saveCurrentClientFromDoc(docKey) {
  const doc = data[docKey] || {};
  saveClientRecord({
    id: doc.clientId || '',
    name: doc.clientName || '',
    email: doc.clientEmail || '',
    address: doc.address || '',
    clientNumber: doc.clientNumber || '',
    vat: doc.clientVat || '',
    phone: '',
    contact: '',
    notes: ''
  }, false);

  const savedClient = getClients().find(client =>
    String(client.clientNumber || '').trim() === String(doc.clientNumber || '').trim()
  );

  if (savedClient) {
    data[docKey].clientId = savedClient.id;
    saveData(false);
  }
}

function applyClientToDocument(docKey, clientId) {
  const client = getClients().find(item => item.id === clientId);
  if (!client) return;

  data[docKey].clientId = client.id;
  data[docKey].clientName = client.name || '';
  data[docKey].clientEmail = client.email || '';
  data[docKey].address = client.address || '';
  data[docKey].clientNumber = client.clientNumber || '';
  data[docKey].clientVat = client.vat || '';
  if (client.email) rememberClientEmail(client.email);
  notifyPortalBusinessChange(`Client appliqué au ${docKey === 'quote' ? 'devis' : docKey === 'invoice' ? 'facture' : 'document'}`);
  saveData(false);
}

function deleteClient(clientId) {
  const client = getClients().find(item => item.id === clientId);
  if (!client) return;
  if (!confirm(`Supprimer le client ${client.name || 'sans nom'} ?`)) return;
  notifyPortalBusinessChange('Client supprimé');
  data.clients = (data.clients || []).filter(item => item.id !== clientId);
  ['quote', 'invoice'].forEach(docKey => {
    if (data[docKey].clientId === clientId) {
      data[docKey].clientId = '';
    }
  });
  saveData(false);
}

function duplicateClient(clientId) {
  const client = getClients().find(item => item.id === clientId);
  if (!client) return;
  saveClientRecord({
    ...client,
    id: '',
    name: `${client.name} (copie)`,
    favorite: false,
    createdAt: new Date().toISOString()
  }, false);
  alert('Client dupliqué.');
}

function createNewClient() {
  notifyPortalBusinessChange('Nouveau client créé');
  const client = normalizeClient({
    name: `Nouveau client ${(Array.isArray(data.clients) ? data.clients.length : 0) + 1}`,
    createdAt: new Date().toISOString()
  });
  data.clients = [...(Array.isArray(data.clients) ? data.clients : []), client];
  crmExpandedClientId = client.id;
  saveData(false);
}

function toggleClientExpanded(clientId) {
  crmExpandedClientId = crmExpandedClientId === clientId ? '' : clientId;
  render();
}

function getClientStats(clientId) {
  const quoteCount = data.quote?.clientId === clientId ? 1 : 0;
  const invoiceCount = data.invoice?.clientId === clientId ? 1 : 0;
  const invoiceTotal = data.invoice?.clientId === clientId ? totalsFor('invoice').tvac : 0;
  return { quoteCount, invoiceCount, invoiceTotal };
}

function renderClientOptions(selectedId = '') {
  const options = getClients().map(client => `
        <option value="${escapeAttr(client.id)}" ${selectedId === client.id ? 'selected' : ''}>${escapeHtml(client.name || 'Client sans nom')}</option>
      `).join('');
  return `<option value="">-- Choisir un client enregistré --</option>${options}`;
}


function setCrmSearchTerm(value) {
  crmSearchTerm = String(value || '');

  const crmPage = document.querySelector('.page[data-page="crm"]');
  if (!crmPage) return;

  const oldPanel = crmPage.querySelector('.comm-panel');
  if (!oldPanel) return;

  const wrapper = document.createElement('div');
  wrapper.innerHTML = renderCRMInner();
  const newPanel = wrapper.firstElementChild;

  if (newPanel) {
    oldPanel.replaceWith(newPanel);
  }

  const searchInput = document.getElementById('crmSearchInput');
  if (searchInput) {
    searchInput.focus();
    const len = searchInput.value.length;
    try {
      searchInput.setSelectionRange(len, len);
    } catch (e) { }
  }
}

function normalizeClientNumberForMatch(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits || String(value || '').trim().toLowerCase();
}

function normalizeDocTypeFromName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.startsWith('devis-')) return 'quote';
  if (lower.startsWith('facture-')) return 'invoice';
  if (lower.startsWith('note-credit-') || lower.startsWith('credit-note-')) return 'invoice';
  if (lower.startsWith('rappel-')) return 'reminder';
  return '';
}

function getDriveDocMetaFromParsed(parsed, fileName, modifiedTime = '') {
  const type = normalizeDocTypeFromName(fileName);
  const source = type === 'invoice'
    ? (parsed.invoice || {})
    : type === 'reminder'
      ? (parsed.reminder || {})
      : (parsed.quote || {});
  return {
    type,
    documentNumber: String(source.documentNumber || '').trim(),
    clientNumber: String(source.clientNumber || '').trim(),
    clientName: String(source.clientName || '').trim(),
    modifiedTime: modifiedTime || ''
  };
}

async function fetchDriveFileParsed(fileId) {
  const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: {
      Authorization: `Bearer ${googleAccessToken}`
    }
  }, false);

  if (!res) {
    throw new Error('Session Cloudflare expirée.');
  }

  if (!res.ok) {
    throw new Error(await res.text());
  }

  return res.json();
}

async function ensureDriveFileIndex(force = false) {
  if (!googleAccessToken) return [];
  if (!googleDriveFiles.length) return [];

  const filesToRead = force
    ? googleDriveFiles
    : googleDriveFiles.filter(file => !driveFileIndex[file.id]);

  if (filesToRead.length) {
    const summaries = await Promise.all(filesToRead.map(async (file) => {
      try {
        const parsed = await fetchDriveFileParsed(file.id);
        return [file.id, {
          id: file.id,
          name: file.name,
          modifiedTime: file.modifiedTime || '',
          ...getDriveDocMetaFromParsed(parsed, file.name, file.modifiedTime || '')
        }];
      } catch (error) {
        console.error(error);
        return [file.id, {
          id: file.id,
          name: file.name,
          modifiedTime: file.modifiedTime || '',
          type: normalizeDocTypeFromName(file.name),
          documentNumber: '',
          clientNumber: '',
          clientName: ''
        }];
      }
    }));
    for (const [id, summary] of summaries) {
      driveFileIndex[id] = summary;
    }
  }

  return googleDriveFiles.map(file => driveFileIndex[file.id]).filter(Boolean);
}


let driveIndexBuildPromise = null;
let driveIndexBackgroundHandle = null;

async function ensureDriveIndexForCrm(force = false) {
  if (!googleAccessToken || !googleDriveFiles.length) return [];

  if (!driveIndexBuildPromise) {
    driveIndexBuildPromise = ensureDriveFileIndex(force)
      .finally(() => {
        driveIndexBuildPromise = null;
      });
  }

  const result = await driveIndexBuildPromise;
  if (activePage === 'crm') render();
  return result;
}

function scheduleDriveIndexInBackground() {
  if (!googleAccessToken || !googleDriveFiles.length || driveIndexBuildPromise || driveIndexBackgroundHandle) return;

  const run = () => {
    driveIndexBackgroundHandle = null;
    ensureDriveIndexForCrm(false).catch(error => {
      console.error('Erreur pendant l’indexation différée de Cloudflare :', error);
    });
  };

  if ('requestIdleCallback' in window) {
    driveIndexBackgroundHandle = window.requestIdleCallback(run, { timeout: 3000 });
  } else {
    driveIndexBackgroundHandle = window.setTimeout(run, 1500);
  }
}

function getIndexedDriveDocsForClient(client) {
  const clientKey = normalizeClientNumberForMatch(client.clientNumber);
  const docs = Object.values(driveFileIndex).filter(doc => normalizeClientNumberForMatch(doc.clientNumber) === clientKey);

  const sortDocs = (a, b) => {
    const aNum = String(a.documentNumber || '');
    const bNum = String(b.documentNumber || '');
    return aNum.localeCompare(bNum, 'fr', { numeric: true, sensitivity: 'base' });
  };

  return {
    quotes: docs.filter(doc => doc.type === 'quote').sort(sortDocs),
    invoices: docs.filter(doc => doc.type === 'invoice').sort(sortDocs),
    reminders: docs.filter(doc => doc.type === 'reminder').sort(sortDocs)
  };
}

function clientMatchesSearch(client) {
  const term = crmSearchTerm.trim().toLowerCase();
  if (!term) return true;

  const baseFields = [
    client.name,
    client.clientNumber,
    client.email,
    client.vat
  ].map(value => String(value || '').toLowerCase());

  if (baseFields.some(value => value.includes(term))) return true;

  const linked = getIndexedDriveDocsForClient(client);
  const docs = [...linked.quotes, ...linked.invoices, ...linked.reminders];
  return docs.some(doc => [
    doc.documentNumber,
    doc.clientNumber,
    doc.clientName,
    doc.name
  ].some(value => String(value || '').toLowerCase().includes(term)));
}

async function loadDriveJsonFileById(fileId, showAlert = true) {
  if (!fileId) {
    if (showAlert) alert("Aucun fichier sélectionné.");
    return null;
  }

  if (!googleAccessToken) {
    if (showAlert) alert("Connecte Cloudflare depuis le portail BastCompta.");
    return null;
  }

  try {
    const file = googleDriveFiles.find(item => item.id === fileId) || driveFileIndex[fileId] || null;
    const parsed = await fetchDriveFileParsed(fileId);

    // Dans le suivi client, les documents viennent parfois de l'index CRM (driveFileIndex)
    // et pas directement de googleDriveFiles. On détecte donc le type par ordre de fiabilité :
    // 1) contenu du JSON, 2) index CRM, 3) nom du fichier.
    let docType = '';
    if (parsed && parsed.quote) docType = 'quote';
    else if (parsed && parsed.invoice) docType = 'invoice';
    else if (parsed && parsed.reminder) docType = 'reminder';
    else docType = driveFileIndex[fileId]?.type || normalizeDocTypeFromName(file?.name || '');

    if (docType === 'quote' && parsed.quote) {
      data.quote = mergeDeep(structuredClone(defaultData.quote), parsed.quote);
      activePage = 'quote';
    } else if (docType === 'invoice' && parsed.invoice) {
      data.invoice = mergeDeep(structuredClone(defaultData.invoice), parsed.invoice);
      activePage = 'invoice';
    } else if (docType === 'reminder' && parsed.reminder) {
      data.reminder = mergeDeep(structuredClone(defaultData.reminder), parsed.reminder);
      activePage = 'reminder';
    } else {
      console.warn('Document Cloudflare non reconnu', { fileId, file, parsed });
      throw new Error('Type de document inconnu.');
    }

    syncCommunicationFromInvoice(false);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    selectedDriveFileId = fileId;
    render();

    setTimeout(() => window.scrollTo({ top: 0, behavior: 'smooth' }), 0);

    if (showAlert) {
      alert(`Import réussi : ${file ? file.name : 'fichier sélectionné'}`);
    }

    return parsed;
  } catch (error) {
    console.error(error);
    if (showAlert) {
      alert("Échec de l'import depuis Cloudflare. Ouvre la console pour voir le détail.");
    }
    return null;
  }
}

async function downloadDriveFileById(fileId, showAlert = true) {
  if (!googleAccessToken) {
    if (showAlert) alert("Connecte Cloudflare depuis le portail BastCompta.");
    return false;
  }

  try {
    const file = googleDriveFiles.find(item => item.id === fileId);
    const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
      headers: {
        Authorization: `Bearer ${googleAccessToken}`
      }
    });

    if (!res) return false;

    if (!res.ok) {
      throw new Error(await res.text());
    }

    const content = await res.text();
    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file?.name || 'sauvegarde-drive.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    if (showAlert) {
      alert('Téléchargement terminé.');
    }
    return true;
  } catch (error) {
    console.error(error);
    if (showAlert) {
      alert("Échec du téléchargement depuis Cloudflare.");
    }
    return false;
  }
}

async function deleteDriveFileById(fileId, showAlert = true) {
  if (!googleAccessToken) {
    if (showAlert) alert("Connecte Cloudflare depuis le portail BastCompta.");
    return false;
  }

  const file = googleDriveFiles.find(item => item.id === fileId);
  if (!confirm(`Supprimer définitivement ${file?.name || 'cette sauvegarde'} ?`)) return false;

  try {
    const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${googleAccessToken}`
      }
    });
    if (!res) return false;
    if (!res.ok) throw new Error(await res.text());

    delete driveFileIndex[fileId];
    googleDriveFiles = googleDriveFiles.filter(item => item.id !== fileId);
    selectedDriveFileIds = selectedDriveFileIds.filter(id => id !== fileId);
    if (selectedDriveFileId === fileId) {
      selectedDriveFileId = googleDriveFiles[0]?.id || '';
    }
    render();

    if (showAlert) {
      alert('Sauvegarde supprimée.');
    }
    return true;
  } catch (error) {
    console.error(error);
    if (showAlert) {
      alert('Erreur lors de la suppression.');
    }
    return false;
  }
}


function getClientDriveDocIds(clientId) {
  const client = getClients().find(item => item.id === clientId);
  if (!client) return [];
  const linkedDocs = getIndexedDriveDocsForClient(client);
  return [...linkedDocs.quotes, ...linkedDocs.invoices, ...linkedDocs.reminders].map(doc => doc.id);
}

function getSelectedDriveIdsForClient(clientId) {
  const allowedIds = new Set(getClientDriveDocIds(clientId));
  const checkedIds = selectedDriveFileIds.filter(id => allowedIds.has(id));
  if (checkedIds.length) return checkedIds;
  if (selectedDriveFileId && allowedIds.has(selectedDriveFileId)) return [selectedDriveFileId];
  return [];
}

function selectAllDriveFilesForClient(clientId) {
  const ids = getClientDriveDocIds(clientId);
  if (!ids.length) {
    alert('Aucun fichier Cloudflare lié à ce client.');
    return;
  }
  selectedDriveFileIds = [...new Set([...selectedDriveFileIds, ...ids])];
  if (!selectedDriveFileId) {
    selectedDriveFileId = ids[0] || '';
  }
  render();
}

function clearDriveFileSelectionForClient(clientId) {
  const ids = new Set(getClientDriveDocIds(clientId));
  selectedDriveFileIds = selectedDriveFileIds.filter(id => !ids.has(id));
  if (selectedDriveFileId && ids.has(selectedDriveFileId)) {
    selectedDriveFileId = '';
  }
  render();
}

async function importSelectedClientJsonFromDrive(clientId) {
  const ids = getSelectedDriveIdsForClient(clientId);
  if (!ids.length) {
    alert('Choisis d’abord un fichier lié à ce client.');
    return null;
  }
  selectedDriveFileId = ids[0];
  return loadDriveJsonFileById(selectedDriveFileId);
}

async function downloadSelectedClientJsonFromDrive(clientId) {
  const fileIds = getSelectedDriveIdsForClient(clientId);
  if (!fileIds.length) {
    alert('Choisis au moins un fichier lié à ce client.');
    return false;
  }

  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return false;
  }

  try {
    for (const fileId of fileIds) {
      const file = googleDriveFiles.find(f => f.id === fileId);
      const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: { Authorization: `Bearer ${googleAccessToken}` }
      });
      if (!res) return false;
      if (!res.ok) throw new Error(await res.text());
      const content = await res.text();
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
    alert(fileIds.length === 1 ? 'Téléchargement terminé.' : `${fileIds.length} fichiers ont été téléchargés vers ce PC.`);
    return true;
  } catch (error) {
    console.error(error);
    alert("Échec du téléchargement depuis Cloudflare.");
    return false;
  }
}

async function deleteSelectedClientJsonFromDrive(clientId) {
  const fileIds = getSelectedDriveIdsForClient(clientId);
  if (!fileIds.length) {
    alert('Coche au moins une sauvegarde liée à ce client à supprimer.');
    return false;
  }

  if (!googleAccessToken) {
    alert("Connecte Cloudflare depuis le portail BastCompta.");
    return false;
  }

  if (!confirm(fileIds.length === 1
    ? 'Supprimer cette sauvegarde définitivement ?'
    : `Supprimer définitivement ces ${fileIds.length} sauvegardes ?`)) return false;

  try {
    for (const fileId of fileIds) {
      const res = await googleDriveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${googleAccessToken}` }
      });
      if (!res) return false;
      if (!res.ok) throw new Error(await res.text());
      delete driveFileIndex[fileId];
    }

    googleDriveFiles = googleDriveFiles.filter(item => !fileIds.includes(item.id));
    selectedDriveFileIds = selectedDriveFileIds.filter(id => !fileIds.includes(id));
    if (selectedDriveFileId && fileIds.includes(selectedDriveFileId)) {
      selectedDriveFileId = '';
    }

    render();
    alert(fileIds.length === 1 ? 'Sauvegarde supprimée.' : `${fileIds.length} sauvegardes supprimées.`);
    return true;
  } catch (error) {
    console.error(error);
    alert('Erreur lors de la suppression.');
    return false;
  }
}

async function exportDocTypeToDrive(docKey, showAlert = true) {
  if (!googleAccessToken) {
    if (showAlert) alert("Connecte Cloudflare depuis le portail BastCompta.");
    return null;
  }

  try {
    const doc = data[docKey] || {};
    const prefixes = { quote: 'devis', invoice: 'facture', reminder: 'rappel' };
    const prefix = prefixes[docKey] || 'document';
    const docNumber = String(doc.documentNumber || '').trim();
    if (!docNumber) {
      return null;
    }
    const fileName = `${prefix}-${docNumber}.json`;
    const content = JSON.stringify(data, null, 2);

    const existing = await driveFilesList({
      spaces: 'appDataFolder',
      q: `name='${escapeDriveQueryValue(fileName)}' and trashed=false`,
      fields: 'files(id, name)'
    });

    const files = existing.result.files || [];
    const isUpdate = files.length > 0;

    if (isUpdate) {
      const ok = confirm(
        `${fileName} existe déjà sur Cloudflare.\n\n` +
        `Si vous continuez, l'ancien document sera remplacé.\n\n` +
        `Voulez-vous vraiment remplacer ce fichier ?`
      );

      if (!ok) {
        if (showAlert) alert("Export annulé : ce numéro existe déjà.");
        return null;
      }
    }

    const metadata = isUpdate
      ? { name: fileName }
      : { name: fileName, parents: ['appDataFolder'] };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', new Blob([content], { type: 'application/json' }));

    let url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name';
    let method = 'POST';

    if (isUpdate) {
      url = `https://www.googleapis.com/upload/drive/v3/files/${files[0].id}?uploadType=multipart&fields=id,name`;
      method = 'PATCH';
    }

    const res = await googleDriveFetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${googleAccessToken}`
      },
      body: form
    });

    if (!res) return null;

    if (!res.ok) {
      throw new Error(await res.text());
    }

    const saved = await res.json();
    await loadDriveFiles();
    selectedDriveFileId = saved.id;

    if (showAlert) {
      alert(`Export Cloudflare réussi : ${saved.name}`);
    }
    return saved;
  } catch (error) {
    console.error(error);
    if (showAlert) {
      alert("Échec de l'export vers Cloudflare.");
    }
    return null;
  }
}

function renderCrmDriveDocList(docs, emptyLabel) {
  if (!docs.length) {
    return `<div class="crm-drive-empty">${escapeHtml(emptyLabel)}</div>`;
  }

  return `<div class="crm-drive-doc-list">${docs.map(doc => {
    const isImportSelected = selectedDriveFileId === doc.id;
    const isChecked = isDriveFileChecked(doc.id);
    return `
    <div class="crm-drive-doc-item">
      <div style="display:grid; grid-template-columns:22px 22px 1fr; gap:10px; align-items:start;">
        <input type="radio" name="driveImportFile" ${isImportSelected ? 'checked' : ''} onchange="selectDriveFileForImport('${escapeAttr(doc.id)}')" title="Choisir ce fichier pour le charger dans l’application">
        <input type="checkbox" ${isChecked ? 'checked' : ''} onchange="toggleDriveFileSelection('${escapeAttr(doc.id)}', this.checked)" title="Ajouter ce fichier à la sélection pour téléchargement ou suppression">
        <div>
          <div class="crm-drive-doc-title">${escapeHtml(doc.documentNumber || doc.name || 'Document')}</div>
          <div class="crm-drive-doc-meta">
            ${escapeHtml(doc.name || '')}<br>
            ${doc.modifiedTime ? `Modifié le ${escapeHtml(new Date(doc.modifiedTime).toLocaleString('fr-BE'))}` : 'Date inconnue'}
          </div>
          <div class="inline-actions no-print">
            <button type="button" data-drive-load-id="${escapeAttr(doc.id)}">Charger</button>
            <button type="button" data-drive-download-id="${escapeAttr(doc.id)}">Télécharger</button>
            <button type="button" class="danger" data-drive-delete-id="${escapeAttr(doc.id)}">Supprimer</button>
          </div>
        </div>
      </div>
    </div>
  `;
  }).join('')}</div>`;
}


function getClientChantiers(client) {
  const chantiersData = loadChantiersLocalData();
  const clientId = String(client.id || '').trim();
  const clientRef = String(client.clientNumber || '').trim();
  const clientNameKey = chantierSlug(client.name || '');

  return (chantiersData.projects || [])
    .filter(project => {
      const projectClientRef = String(project.clientRef || '').trim();
      const projectClientId = String(project.clientId || '').trim();
      const projectClientNameKey = chantierSlug(project.clientName || '');
      return (clientId && projectClientId === clientId)
        || (clientRef && projectClientRef === clientRef)
        || (!!clientNameKey && projectClientNameKey === clientNameKey);
    })
    .map(project => ({
      ...project,
      linkedQuotes: Array.isArray(project.linkedQuotes) ? project.linkedQuotes : [],
      linkedInvoices: Array.isArray(project.linkedInvoices) ? project.linkedInvoices : [],
      linkedReminders: Array.isArray(project.linkedReminders) ? project.linkedReminders : [],
      costs: Array.isArray(project.costs) ? project.costs : [],
      documents: Array.isArray(project.documents) ? project.documents : [],
      tasks: Array.isArray(project.tasks) ? project.tasks : []
    }))
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}


function getChantiersForDocument(doc) {
  const chantiersData = loadChantiersLocalData();
  const clientId = String(doc?.clientId || '').trim();
  const clientRef = String(doc?.clientNumber || '').trim();
  const clientNameKey = chantierSlug(doc?.clientName || '');

  return (chantiersData.projects || [])
    .filter(project => {
      const projectClientId = String(project.clientId || '').trim();
      const projectClientRef = String(project.clientRef || '').trim();
      const projectClientNameKey = chantierSlug(project.clientName || '');
      return (clientId && projectClientId === clientId)
        || (clientRef && projectClientRef === clientRef)
        || (!!clientNameKey && projectClientNameKey === clientNameKey)
        || (!clientId && !clientRef && !clientNameKey);
    })
    .sort((a, b) => `${a.clientName || ''} ${a.title || ''}`.localeCompare(`${b.clientName || ''} ${b.title || ''}`, 'fr', { sensitivity: 'base' }));
}

function renderChantierOptionsForDocument(doc, docKey) {
  const projects = getChantiersForDocument(doc);
  const selectedId = String(doc?.chantierId || '').trim();
  const manualSelected = manualChantierEditors.has(docKey) || (!selectedId && !!String(doc?.siteName || '').trim());
  const rows = [`<option value="" ${!selectedId && !manualSelected ? 'selected' : ''}>Aucun chantier</option>`];
  projects.forEach(project => {
    const label = `${project.clientName || 'Client'} — ${project.title || 'Chantier'}`;
    rows.push(`<option value="${escapeAttr(project.id)}" ${selectedId === String(project.id) ? 'selected' : ''}>${escapeHtml(label)}</option>`);
  });
  rows.push(`<option value="__custom__" ${manualSelected ? 'selected' : ''}>＋ Saisir un autre chantier</option>`);
  return rows.join('');
}

function setDocumentChantierChoice(docKey, choice) {
  const doc = data[docKey];
  if (!doc) return;

  if (choice === '__custom__') {
    manualChantierEditors.add(docKey);
    doc.chantierId = '';
    doc.siteName = '';
    render();
    requestAnimationFrame(() => document.getElementById(`${docKey}-custom-chantier`)?.focus());
    return;
  }

  manualChantierEditors.delete(docKey);
  if (!choice) doc.siteName = '';
  setDocumentChantier(docKey, choice);
}

function setCustomDocumentChantier(docKey, value) {
  manualChantierEditors.delete(docKey);
  setDocumentField(docKey, 'siteName', value, doc => { doc.chantierId = ''; });
}

function setDocumentChantier(docKey, projectId) {
  notifyPortalBusinessChange(`${docKey === 'quote' ? 'Devis' : docKey === 'invoice' ? 'Facture' : 'Document'} : chantier modifié`);
  const doc = data[docKey];
  if (!doc) return;
  const chantiersData = loadChantiersLocalData();
  const project = (chantiersData.projects || []).find(item => String(item.id || '') === String(projectId || ''));

  doc.chantierId = project?.id || '';
  if (project) {
    doc.siteName = project.title || doc.siteName || '';
    doc.clientId = project.clientId || doc.clientId || '';
    doc.clientName = project.clientName || doc.clientName || '';
    doc.clientNumber = project.clientRef || doc.clientNumber || '';
    doc.address = doc.address || project.address || '';
  }
  saveData(false);
}

function chantierProjectTotals(project) {
  const quoteAmount = toNumber(project.quoteAmount) || (project.linkedQuotes || []).reduce((sum, item) => sum + toNumber(item.tvac ?? item.amount), 0);
  const invoices = (project.linkedInvoices || []).reduce((sum, item) => sum + toNumber(item.tvac ?? item.amount), 0);
  const costs = (project.costs || []).reduce((sum, item) => sum + toNumber(item.amount), 0);
  const margin = invoices - costs;
  return { quoteAmount, invoices, costs, margin };
}

function createChantierFromCrmClient(clientId) {
  const client = getClients().find(c => c.id === clientId);
  if (!client) return;

  const title = prompt('Nom du nouveau chantier pour ce client :', 'Nouveau chantier');
  if (!String(title || '').trim()) return;

  const chantiersData = loadChantiersLocalData();
  const project = {
    id: `chantier-${chantierSlug(client.name || client.clientNumber)}-${chantierSlug(title)}-${Date.now().toString(36)}`,
    title: String(title).trim(),
    clientId: client.id || '',
    clientName: client.name || '',
    clientRef: client.clientNumber || '',
    address: client.address || '',
    description: '',
    status: 'planned',
    startDate: '',
    endDate: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    quoteAmount: 0,
    linkedQuotes: [],
    linkedInvoices: [],
    linkedReminders: [],
    costs: [],
    documents: [],
    tasks: [],
    notes: [],
    timeline: [{
      id: `evt-${Date.now().toString(36)}`,
      date: new Date().toISOString(),
      text: 'Chantier créé depuis le CRM.'
    }]
  };

  chantiersData.projects.unshift(project);
  saveChantiersLocalData(chantiersData);
  render();
  openChantierFromCrm(project.id);
}

function openChantierFromCrm(projectId) {
  try {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({
        type: 'BASTCOMPTA_OPEN_CHANTIER',
        projectId
      }, window.location.origin);
      return;
    }
  } catch (error) {
    console.error(error);
  }

  alert('Ouvre le module Suivi client depuis le portail pour afficher cette fiche client.');
}

function renderCrmChantiersForClient(client) {
  const clientFollowups = getClientChantiers(client);

  if (!clientFollowups.length) {
    return `
          <div class="simple-box" style="margin-top:16px; margin-bottom:16px;">
            <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; justify-content:space-between;">
              <div>
                <strong>Suivi client global lié</strong><br>
                <span class="hint">Aucun suivi client n’est encore lié à ce client.</span>
              </div>
              <button type="button" class="no-print" onclick="createChantierFromCrmClient('${escapeAttr(client.id)}')">Créer un suivi client</button>
            </div>
          </div>
        `;
  }

  return `
        <div class="simple-box" style="margin-top:16px; margin-bottom:16px;">
          <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; justify-content:space-between; margin-bottom:12px;">
            <div>
              <strong>Suivi client global lié à ce client</strong><br>
              <span class="hint">Ce suivi global regroupe les devis, factures et rappels de ce client.</span>
            </div>
            <button type="button" class="no-print" onclick="createChantierFromCrmClient('${escapeAttr(client.id)}')">Créer un suivi client</button>
          </div>

          <div class="crm-drive-doc-list">
            ${clientFollowups.map(project => {
    const totals = chantierProjectTotals(project);
    const openTasks = (project.tasks || []).filter(task => !task.done).length;
    const statusLabel = ({ planned: 'Prévu', active: 'En cours', waiting: 'En attente', closed: 'Clôturé', cancelled: 'Annulé' })[project.status] || project.status || '—';
    return `
                <div class="crm-drive-doc-item">
                  <div class="crm-drive-doc-title">${escapeHtml(project.title || 'Chantier sans nom')}</div>
                  <div class="crm-drive-doc-meta">
                    Statut : ${escapeHtml(statusLabel)}<br>
                    Devis : ${escapeHtml(money(totals.quoteAmount))} • Facturé : ${escapeHtml(money(totals.invoices))} • Coûts : ${escapeHtml(money(totals.costs))}<br>
                    Marge : ${escapeHtml(money(totals.margin))} • Documents : ${(project.documents || []).length} • Tâches ouvertes : ${openTasks}
                  </div>
                  <div class="inline-actions no-print">
                    <button type="button" onclick="openChantierFromCrm('${escapeAttr(project.id)}')">Ouvrir le chantier</button>
                  </div>
                </div>
              `;
  }).join('')}
          </div>
        </div>
      `;
}

function renderCRMInner() {
  const clients = getClients().filter(clientMatchesSearch);
  const cards = clients.map((client, index) => {
    const stats = getClientStats(client.id);
    const isExpanded = crmExpandedClientId === client.id;
    const linkedDocs = getIndexedDriveDocsForClient(client);

    return `
      <div class="simple-box" style="margin-bottom:14px;">
        <div class="crm-card-header">
          <button type="button" style="flex:1; text-align:left; box-shadow:none;" onclick="toggleClientExpanded('${escapeAttr(client.id)}')">
            ${escapeHtml(client.name || `Client ${index + 1}`)} ${client.favorite ? '★' : ''}${client.clientNumber ? ` — N° ${escapeHtml(client.clientNumber)}` : ''}
          </button>
          <div class="inline-actions no-print">
            <button type="button" onclick="duplicateClient('${escapeAttr(client.id)}')">Dupliquer</button>
            <button type="button" class="danger" onclick="deleteClient('${escapeAttr(client.id)}')">Supprimer</button>
          </div>
        </div>
        ${isExpanded ? `
          <div style="margin-top:12px;" class="settings-grid">
            <div class="stack">
              <div class="field">
                <label>Nom / société</label>
                <input value="${escapeAttr(client.name)}" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), name: this.value }, false)">
              </div>
              <div class="field">
                <label>Email</label>
                <input type="email" value="${escapeAttr(client.email)}" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), email: this.value }, false)">
              </div>
              <div class="field">
                <label>Adresse</label>
                <textarea oninput="autoResize(this)" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), address: this.value }, false)">${escapeHtml(client.address)}</textarea>
              </div>
              <div class="field">
                <label>Notes</label>
                <textarea oninput="autoResize(this)" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), notes: this.value }, false)">${escapeHtml(client.notes)}</textarea>
              </div>
            </div>
            <div class="stack">
              <div class="field">
                <label>N° client</label>
                <input value="${escapeAttr(client.clientNumber)}" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), clientNumber: this.value }, false)">
              </div>
              <div class="field">
                <label>N° TVA</label>
                <input value="${escapeAttr(client.vat)}" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), vat: this.value }, false)">
              </div>
              <div class="field">
                <label>Téléphone</label>
                <input value="${escapeAttr(client.phone)}" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), phone: this.value }, false)">
              </div>
              <div class="field">
                <label>Personne de contact</label>
                <input value="${escapeAttr(client.contact)}" onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), contact: this.value }, false)">
              </div>
              <div class="field">
                <label>Favori</label>
                <select onchange="saveClientRecord({ ...(getClients().find(c => c.id === '${escapeAttr(client.id)}') || {}), favorite: this.value === 'true' }, false)">
                  <option value="false" ${!client.favorite ? 'selected' : ''}>Non</option>
                  <option value="true" ${client.favorite ? 'selected' : ''}>Oui</option>
                </select>
              </div>
              <div class="simple-box" style="line-height:1.7;">
                <strong>Historique local</strong><br>
                Devis liés : ${stats.quoteCount}<br>
                Factures liées : ${stats.invoiceCount}<br>
                Total facture lié : ${escapeHtml(money(stats.invoiceTotal))}
              </div>
            </div>
          </div>

          ${renderCrmChantiersForClient(client)}

          <div class="simple-box" style="margin-top:16px; margin-bottom:16px;">
            <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; justify-content:space-between;">
              <div>
                <strong>Documents Cloudflare liés à ce client</strong><br>
                <span class="hint">Radio = charger. Case = télécharger ou supprimer.</span>
              </div>
              <div class="inline-actions no-print">
                <button type="button" onclick="pickLocalJsonForDrive()">Importer des fichiers du PC vers Cloudflare</button>
              </div>
            </div>
            <div class="inline-actions no-print" style="margin-top:12px;">
              <button type="button" onclick="downloadSelectedClientJsonFromDrive('${escapeAttr(client.id)}')">Télécharger la sélection</button>
              <button type="button" onclick="selectAllDriveFilesForClient('${escapeAttr(client.id)}')">Tout cocher</button>
              <button type="button" onclick="clearDriveFileSelectionForClient('${escapeAttr(client.id)}')">Tout décocher</button>
              <button type="button" class="danger" onclick="deleteSelectedClientJsonFromDrive('${escapeAttr(client.id)}')">Supprimer la sélection</button>
            </div>
          </div>

<div class="simple-box no-print" style="margin-top:14px;">
    <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; justify-content:space-between;">
      <div>
        <strong>Documents Cloudflare liés à ce client</strong><br>
        <span class="hint">Radio = charger. Case = télécharger ou supprimer.</span>
      </div>
      <div class="inline-actions">
        <button type="button" onclick="downloadSelectedClientJsonFromDrive('${escapeAttr(client.id)}')">Télécharger la sélection</button>
        <button type="button" onclick="selectAllDriveFilesForClient('${escapeAttr(client.id)}')">Tout cocher</button>
        <button type="button" onclick="clearDriveFileSelectionForClient('${escapeAttr(client.id)}')">Tout décocher</button>
        <button type="button" class="danger" onclick="deleteSelectedClientJsonFromDrive('${escapeAttr(client.id)}')">Supprimer la sélection</button>
      </div>
    </div>
  </div>

  <div class="crm-drive-grid" style="grid-template-columns: repeat(3, minmax(0, 1fr));">
    <div class="crm-drive-column">
      <strong>Devis</strong>
      ${renderCrmDriveDocList(linkedDocs.quotes, 'Aucun devis lié à ce client.')}
    </div>

    <div class="crm-drive-column">
      <strong>Factures</strong>
      ${renderCrmDriveDocList(linkedDocs.invoices, 'Aucune facture liée à ce client.')}
    </div>

    <div class="crm-drive-column">
      <strong>Rappels</strong>
      ${renderCrmDriveDocList(linkedDocs.reminders, 'Aucun rappel lié à ce client.')}
    </div>
  </div>
` : ''}
      </div>
    `;
  }).join('');

  return `
    <div class="comm-panel">
      <h2>Carnet d'adresses / CRM</h2>

      <div class="simple-box" style="margin-bottom:16px; line-height:1.7;">
        Le bouton <strong>Sauvegarder</strong> met à jour automatiquement le CRM sur Cloudflare sans créer de doublon quand la connexion Cloudflare est active.
        À la reconnexion, le CRM est rechargé automatiquement.
      </div>

      <div class="simple-box" style="margin-bottom:16px;">
        <label for="crmSearchInput"><strong>Recherche</strong></label>
        <input
          id="crmSearchInput"
          class="crm-search-input"
          type="text"
          placeholder="Chercher par nom, n° client, n° devis ou n° facture"
          value="${escapeAttr(crmSearchTerm)}"
          oninput="setCrmSearchTerm(this.value)"
        >
      </div>

      ${cards || '<div class="simple-box">Aucun client enregistré pour le moment.</div>'}
    </div>
  `;
}

function renderCRM() {
  return `
    <section class="page ${activePage === 'crm' ? 'active' : ''}" data-page="crm">
      <div class="sheet">
<div class="toolbar no-print">
  <div class="hint">Le CRM se gère ici, puis devis et facture récupèrent simplement les infos client.</div>
  <div class="inline-actions">
    <button class="primary" onclick="createNewClient()">Nouveau client</button>
    <button onclick="loadDriveFiles()">Actualiser Cloudflare</button>
    <button onclick="pickLocalJsonForDrive()">Importer des fichiers du PC vers Cloudflare</button>
    <button onclick="downloadHiddenCrmSyncFromDrive()">Télécharger le CRM caché</button>
  </div>
</div>
        </div>

        ${renderCRMInner()}
      </div>
    </section>
  `;
}

function sanitizeEmail(email) {
  return BastCrmModel.sanitizeEmail(email);
}

function rememberClientEmail(email) {
  const clean = sanitizeEmail(email).toLowerCase();
  if (!clean || !clean.includes('@')) return;

  const current = Array.isArray(data.mail?.recentEmails) ? data.mail.recentEmails : [];
  const next = [clean, ...current.filter(item => String(item || '').toLowerCase() !== clean)].slice(0, 20);
  data.mail.recentEmails = next;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function getEmailSuggestions() {
  const recent = Array.isArray(data.mail?.recentEmails) ? data.mail.recentEmails : [];
  const live = [data.quote?.clientEmail, data.invoice?.clientEmail].filter(Boolean);
  return [...new Set([...live, ...recent].map(sanitizeEmail).filter(Boolean))];
}

function renderEmailDatalist() {
  const options = getEmailSuggestions().map(email => `<option value="${escapeAttr(email)}"></option>`).join('');
  return `<datalist id="client-email-suggestions">${options}</datalist>`;
}

function setClientEmail(docKey, value) {
  notifyPortalBusinessChange(`${docKey === 'quote' ? 'Devis' : docKey === 'invoice' ? 'Facture' : 'Document'} : email client modifié`);
  data[docKey].clientEmail = value;
  rememberClientEmail(value);
  saveData(false);
}

function formatMailTemplate(template, docKey) {
  const doc = data[docKey] || {};
  const totals = totalsFor(docKey);
  const replacements = {
    clientName: doc.clientName || '',
    clientEmail: doc.clientEmail || '',
    documentNumber: doc.documentNumber || '',
    companyName: data.company.name || '',
    totalHTVA: money(totals.htva),
    totalTVA: money(totals.vat),
    totalTTC: money(totals.tvac),
    date: doc.date || '',
    dueDate: doc.dueDate || '',
    validity: doc.validity || ''
  };

  return String(template || '').replace(/\{(clientName|clientEmail|documentNumber|companyName|totalHTVA|totalTVA|totalTTC|date|dueDate|validity)\}/g, (_, key) => replacements[key] || '');
}

const BASTCOMPTA_MAIL_WORKER_URL = 'https://bastcompta-mail.qvalc-be.workers.dev/';
let bastComptaFirebaseTokenWaiter = null;

function requestBastComptaFirebaseToken() {
  if (window.parent === window) return Promise.resolve('');
  if (bastComptaFirebaseTokenWaiter) return bastComptaFirebaseTokenWaiter;

  bastComptaFirebaseTokenWaiter = new Promise(resolve => {
    const timeout = window.setTimeout(() => {
      bastComptaFirebaseTokenWaiter = null;
      resolve('');
    }, 5000);

    const handler = event => {
      if (event.origin !== window.location.origin || event.data?.type !== 'BASTCOMPTA_FIREBASE_TOKEN') return;
      window.removeEventListener('message', handler);
      window.clearTimeout(timeout);
      const token = String(event.data?.token || '');
      bastComptaFirebaseTokenWaiter = null;
      resolve(token);
    };

    window.addEventListener('message', handler);
    window.parent.postMessage({ type: 'BASTCOMPTA_FIREBASE_TOKEN_REQUEST' }, window.location.origin);
  });

  return bastComptaFirebaseTokenWaiter;
}


async function callBastComptaMailWorker(action, payload = {}) {
  const firebaseToken = await requestBastComptaFirebaseToken();
  return BastDocumentMail.callWorker(BASTCOMPTA_MAIL_WORKER_URL, firebaseToken, action, payload);
}

function getConfiguredMailSender() {
  if (!data.mail || typeof data.mail !== 'object') data.mail = structuredClone(defaultData.mail);
  if (!data.mail.sender || typeof data.mail.sender !== 'object') data.mail.sender = structuredClone(defaultData.mail.sender);
  return data.mail.sender;
}

function updateMailSenderIdentity(field, value) {
  const sender = getConfiguredMailSender();
  const next = String(value || '').trim();
  if (String(sender[field] || '') === next) return;
  sender[field] = next;
  saveData(false);
}

function recordSentMail({ docKey, doc, to, cc, subject, body, pdfName, attachmentFileId, attachmentDriveName, messageId, senderEmail, replyTo }) {
  data.mail.sentItems = BastMailHistory.add(data.mail.sentItems, { docKey, doc, to, cc, subject, body, pdfName, attachmentFileId, attachmentDriveName, messageId, senderEmail, replyTo });
}

async function persistSentMailHistory() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  if (googleAccessToken) await saveSyncToDrive(false);
  render();
}

function viewSentMailItem(id) {
  const item = (data.mail?.sentItems || []).find(entry => entry.id === id);
  if (!item) return;
  BastDocumentMail.openSentItem(item, {
    formatDate: formatSentMailDate,
    onViewAttachment: viewSentMailAttachment,
    onDownloadAttachment: downloadSentMailAttachment
  });
}

async function archiveSentMailAttachment(pdfBase64, pdfName) {
  return BastMailAttachments.archive({
    accessToken: googleAccessToken,
    pdfBase64,
    pdfName
  });
}

async function readSentMailAttachment(item) {
  return BastMailAttachments.read(item, { accessToken: googleAccessToken });
}

async function viewSentMailAttachment(item) {
  const previewWindow = window.open('about:blank', '_blank');
  try {
    const blob = await readSentMailAttachment(item);
    const url = URL.createObjectURL(blob);
    if (previewWindow) previewWindow.location.href = url;
    else window.open(url, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) {
    previewWindow?.close();
    console.error(error);
    alert(error?.message || 'Impossible d’ouvrir la pièce jointe.');
  }
}

async function downloadSentMailAttachment(item) {
  try {
    const blob = await readSentMailAttachment(item);
    BastFileUtils.downloadBlob(blob, item.pdfName || 'document.pdf');
  } catch (error) {
    console.error(error);
    alert(error?.message || 'Impossible de télécharger la pièce jointe.');
  }
}

async function deleteSentMailItem(id) {
  if (!await BastUI.confirm('Supprimer cette trace de message envoyé ?',{type:'danger',title:'Supprimer de l’historique'})) return;
  const item = (data.mail?.sentItems || []).find(entry => entry.id === id);
  if (item?.attachmentFileId && googleAccessToken) {
    try {
      await BastMailAttachments.remove(item, { accessToken: googleAccessToken });
    } catch (error) {
      console.warn('Suppression du PDF archivé impossible.', error);
    }
  }
  data.mail.sentItems = BastMailHistory.remove(data.mail.sentItems, id);
  await persistSentMailHistory();
}

async function clearSentMailHistory() {
  if (!(data.mail.sentItems || []).length) return;
  if (!await BastUI.confirm('Vider tout l’historique des messages envoyés ?',{type:'danger',title:'Vider l’historique',confirmLabel:'Vider définitivement'})) return;
  if (googleAccessToken) {
    await BastMailAttachments.removeAll(data.mail.sentItems, { accessToken: googleAccessToken });
  }
  data.mail.sentItems = [];
  await persistSentMailHistory();
}

function formatSentMailDate(value) {
  return BastMailHistory.formatDate(value);
}

function renderSentMails() {
  const items = Array.isArray(data.mail?.sentItems) ? data.mail.sentItems : [];
  const rows = items.length ? items.map(item => `
    <tr>
      <td>${escapeHtml(formatSentMailDate(item.sentAt))}</td>
      <td><strong>${escapeHtml(item.to || '')}</strong>${item.clientName ? `<div class="muted-small">${escapeHtml(item.clientName)}</div>` : ''}</td>
      <td>${escapeHtml(item.subject || '')}<div class="muted-small">${escapeHtml(item.documentNumber || '')}</div></td>
      <td>${escapeHtml(item.senderEmail || '')}</td>
      <td>${item.pdfName ? `📎 ${escapeHtml(item.pdfName)}` : '—'}</td>
      <td><div class="sent-mail-actions"><button class="secondary small" type="button" onclick="viewSentMailItem('${escapeAttr(item.id)}')">Consulter</button><button class="danger small" type="button" onclick="deleteSentMailItem('${escapeAttr(item.id)}')">Supprimer</button></div></td>
    </tr>`).join('') : `<tr><td colspan="6" class="empty-cell">Aucun message envoyé depuis BastCompta.</td></tr>`;

  return `
    <section class="page ${activePage === 'sent' ? 'active' : ''}" data-page="sent">
      <div class="simple-box sent-mail-page">
        <div class="section-title-row">
          <div>
            <h2>Messages envoyés</h2>
            <p class="muted-small">Historique local des devis, factures et rappels envoyés via BastCompta.</p>
          </div>
          <button type="button" class="secondary" onclick="clearSentMailHistory()" ${items.length ? '' : 'disabled'}>Vider l’historique</button>
        </div>
        <div class="table-scroll">
          <table class="sent-mail-table">
            <thead><tr><th>Date</th><th>Destinataire</th><th>Objet / document</th><th>Expéditeur</th><th>Pièce jointe</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    </section>`;
}

function mailTextToHtml(text) {
  return BastDocumentMail.textToHtml(text);
}

function safePdfFileName(docKey, doc) {
  return BastDocumentPdf.safeFileName(docKey, doc);
}

async function generateDocumentPdfBase64(docKey) {
  const snapshot = cloneForBackup(data);
  await prepareBastComptaDocumentForBackupPdf(snapshot, docKey);

  try {
    const page = document.querySelector(`.page[data-page="${docKey}"].active`) || document.querySelector('.page.active');
    const sheet = page?.querySelector('.sheet');
    if (!sheet) throw new Error('Document introuvable pour la génération PDF.');

    return await BastDocumentPdf.elementToBase64(sheet);
  } finally {
    await restoreBastComptaAfterBackupPdf();
  }
}

function openMailPreview(docKey, defaults) {
  return BastDocumentMail.openPreview(defaults, { sanitizeEmail });
}

async function sendDocumentEmail(docKey) {
  const doc = data[docKey] || {};
  const email = sanitizeEmail(doc.clientEmail || '');
  if (!email) {
    alert("Renseigne d'abord l'adresse email du client.");
    return;
  }

  const sender = getConfiguredMailSender();
  const senderName = String(sender.name || data.company?.name || '').trim();
  const replyTo = sanitizeEmail(sender.email || data.company?.email || '');
  if (!senderName || !replyTo) {
    alert("Configure d'abord le nom affiché et l'adresse de réponse dans Paramètres du module > E-mail d'envoi.");
    activePage = 'settings';
    render();
    return;
  }

  rememberClientEmail(email);

  const isQuote = docKey === 'quote';
  const isReminder = docKey === 'reminder';
  const subjectTemplate = isQuote
    ? data.mail?.quoteSubject
    : isReminder
      ? data.mail?.reminderSubject
      : data.mail?.invoiceSubject;
  const bodyTemplate = isQuote
    ? data.mail?.quoteBody
    : isReminder
      ? data.mail?.reminderBody
      : data.mail?.invoiceBody;
  const defaultSubject = formatMailTemplate(subjectTemplate, docKey);
  const defaultBody = formatMailTemplate(bodyTemplate, docKey);
  const pdfName = safePdfFileName(docKey, doc);

  const preview = await openMailPreview(docKey, {
    to: email,
    cc: sanitizeEmail(data.mail?.defaultCc || ''),
    subject: defaultSubject,
    body: defaultBody,
    pdfName
  });
  if (!preview) return;

  try {
    const pdfBase64 = await generateDocumentPdfBase64(docKey);
    const currentDoc = data[docKey] || doc;
    const finalPdfName = safePdfFileName(docKey, currentDoc);
    const result = await callBastComptaMailWorker('send', {
      senderName,
      replyTo,
      to: preview.to,
      cc: preview.cc,
      subject: preview.subject,
      html: mailTextToHtml(preview.body),
      pdfBase64,
      pdfName: finalPdfName
    });

    let attachmentArchive = null;
    try {
      attachmentArchive = await archiveSentMailAttachment(pdfBase64, finalPdfName);
    } catch (error) {
      console.warn('Archivage Cloudflare du PDF envoyé impossible.', error);
    }

    recordSentMail({
      docKey,
      doc: currentDoc,
      to: preview.to,
      cc: preview.cc,
      subject: preview.subject,
      body: preview.body,
      pdfName: finalPdfName,
      attachmentFileId: attachmentArchive?.fileId || '',
      attachmentDriveName: attachmentArchive?.driveName || '',
      messageId: result.messageId || '',
      senderEmail: result.senderEmail || 'documents@bast-amenagement.com',
      replyTo
    });
    await persistSentMailHistory();
    const archiveText = attachmentArchive
      ? ' Une copie du PDF est archivée dans Cloudflare.'
      : ' Le message est conservé, mais le PDF n’a pas pu être archivé dans Cloudflare.';
    alert(`${isQuote ? 'Devis' : isReminder ? 'Rappel' : 'Facture'} envoyé(e) par e-mail avec le PDF en pièce jointe.${archiveText}`);
  } catch (error) {
    console.error('Envoi e-mail Brevo impossible :', error);
    alert(`Envoi impossible : ${error?.message || 'erreur inconnue'}`);
  }
}

function copyCommunication() {
  syncCommunicationFromInvoice(false);
  navigator.clipboard.writeText(data.communication.formatted || '');
  alert('Communication structurée copiée.');
}

function escapeDriveQueryValue(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function normalizeInvoiceLookupValue(value) {
  return String(value || '')
    .trim()
    .replace(/^facture-/i, '')
    .replace(/\.json$/i, '')
    .trim()
    .toLowerCase();
}

function invoiceFileMatchesNumber(file, invoiceNumber) {
  const wanted = normalizeInvoiceLookupValue(invoiceNumber);
  const fileName = String(file?.name || '');
  const fileNumber = normalizeInvoiceLookupValue(fileName);
  return !!wanted && /^facture-.+\.json$/i.test(fileName) && fileNumber === wanted;
}

async function findInvoiceDriveFileByNumber(invoiceNumber, preferredFileId = '') {
  if (!googleAccessToken) {
    return null;
  }

  const normalized = String(invoiceNumber || '').trim();
  if (!normalized) {
    alert('Numéro de facture manquant.');
    return null;
  }

  if (preferredFileId) {
    const preferred = (googleDriveFiles || []).find(file => file.id === preferredFileId);
    if (preferred) return preferred;
    return { id: preferredFileId, name: `facture-${normalized}.json` };
  }

  let cachedFile = (googleDriveFiles || []).find(file => invoiceFileMatchesNumber(file, normalized));
  if (cachedFile) return cachedFile;

  await loadDriveFiles();
  cachedFile = (googleDriveFiles || []).find(file => invoiceFileMatchesNumber(file, normalized));
  if (cachedFile) return cachedFile;

  const searchValue = escapeDriveQueryValue(normalized);
  const list = await driveFilesList({
    spaces: 'appDataFolder',
    q: `name='facture-${searchValue}.json' and trashed=false`,
    orderBy: 'modifiedTime desc',
    pageSize: 20,
    fields: 'files(id, name, modifiedTime)'
  });

  if (!list) return null;
  return (list.result.files || []).find(file => invoiceFileMatchesNumber(file, normalized)) || null;
}

let isOpeningInvoiceFromAccounting = false;
let deferredFullRenderHandle = null;

function scheduleFullRenderAfterInvoiceOpen() {
  const runFullRender = () => {
    deferredFullRenderHandle = null;

    try {
      // Une fois la facture visible, on charge normalement toutes les autres pages
      // afin de conserver l'ensemble des fonctions du module Gestion commerciale.
      render();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      scheduleDriveIndexInBackground();
    } catch (error) {
      console.error('Erreur pendant le chargement différé du module Gestion commerciale :', error);
    } finally {
      isOpeningInvoiceFromAccounting = false;
    }
  };

  // Laisse d'abord au navigateur le temps d'afficher la facture.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if ('requestIdleCallback' in window) {
        deferredFullRenderHandle = window.requestIdleCallback(runFullRender, { timeout: 600 });
      } else {
        deferredFullRenderHandle = window.setTimeout(runFullRender, 0);
      }
    });
  });
}

async function openInvoicePreviewByNumberFromDrive(invoiceNumber, preferredFileId = '', sale = {}) {
  isOpeningInvoiceFromAccounting = true;

  try {
    const normalized = String(invoiceNumber || '').trim();
    const matchesClientAndNumber = doc => normalized && normalizeInvoiceLookupValue(doc?.documentNumber) === normalizeInvoiceLookupValue(normalized)
      && (!sale.client || BastCrmModel.sameDocumentClient(doc, { clientName: sale.client }));
    const matches = doc => matchesClientAndNumber(doc)
      && (!sale.date || doc.date === sale.date);
    let file;
    let invoice;
    try {
      file = await findInvoiceDriveFileByNumber(normalized, preferredFileId);
      if (file) invoice = (await fetchDriveFileParsed(file.id))?.invoice;
    } catch (error) {
      console.warn('Lecture de la facture Cloudflare impossible.', error);
    }
    const archivedFile = file;
    const archivedInvoice = invoice;

    if (!matches(invoice) && matches(data.invoice)) {
      activePage = 'invoice';
      renderInvoiceFirst();
      isOpeningInvoiceFromAccounting = false;
      return true;
    }
    if (!matches(invoice)) {
      file = null;
      const copies = loadChantiersLocalData().projects.flatMap(project =>
        (project.linkedInvoices || []).map(item => item.rawDocument)
      ).filter(doc => matches(doc) && Array.isArray(doc.lines));
      const uniqueCopies = new Map(copies.map(doc => [JSON.stringify(doc), doc]));
      if (uniqueCopies.size === 1) invoice = copies[0];
    }
    if (!matches(invoice) && googleAccessToken) {
      try {
        const sync = await driveFilesList({
          spaces: 'appDataFolder',
          q: `name='${getSyncDriveFileName()}' and trashed=false`,
          fields: 'files(id,name)'
        }, false);
        const syncFile = sync?.result?.files?.[0];
        if (syncFile) invoice = (await fetchDriveFileParsed(syncFile.id))?.invoice;
      } catch (error) {
        console.warn('Lecture de la copie de synchronisation impossible.', error);
      }
    }
    // Une date de saisie différente peut être rapprochée par client et ventilation TVA.
    const matchedArchiveByTax = !matches(invoice) && sale.client && sale.date && sale.taxRows?.length
      && archivedFile && invoiceFileMatchesNumber(archivedFile, normalized)
      && matchesClientAndNumber(archivedInvoice)
      && invoiceMatchesSalesTaxRows(archivedInvoice, sale.taxRows);
    if (matchedArchiveByTax) {
      invoice = archivedInvoice;
      file = archivedFile;
    } else if (!matches(invoice)) {
      isOpeningInvoiceFromAccounting = false;
      if (!sale.quietMissing) alert(`Aucune copie exploitable de la facture ${normalized} pour cette écriture. Si tu as le fichier JSON d’origine, tu peux le réimporter depuis le Suivi client.`);
      return false;
    }

    // Ne remplace jamais tout "data" : seul le document demandé est chargé.
    data.invoice = mergeDeep(structuredClone(defaultData.invoice), invoice);
    selectedDriveFileId = file?.id || '';
    activePage = 'invoice';
    syncCommunicationFromInvoice(false);

    // Premier affichage ciblé : la facture modifiable apparaît immédiatement.
    renderInvoiceFirst();

    // Le reste du module est construit juste après, sans bloquer l'ouverture.
    scheduleFullRenderAfterInvoiceOpen();

    // L'impression automatique a volontairement été supprimée.
    // L'utilisateur peut employer le bouton Imprimer une fois la facture ouverte.
    return true;
  } catch (error) {
    isOpeningInvoiceFromAccounting = false;
    console.error(error);
    if (!sale.quietMissing) alert("Impossible d’ouvrir cette facture.");
    return false;
  }
}

function invoiceMatchesSalesTaxRows(invoice, taxRows) {
  const { rows } = BastDocumentCalculations.invoiceAccountingPayload(invoice);
  if (!rows.length || rows.length !== taxRows.length) return false;
  return rows.every(row => taxRows.filter(sale =>
    Number(sale.rate) === row.rate && Math.round(Number(sale.tvac) * 100) === Math.round(row.tvac * 100)
  ).length === 1);
}

window.openInvoicePreviewByNumberFromDrive = openInvoicePreviewByNumberFromDrive;

let restoreDocumentPrint = null;

function prepareDocumentPrint() {
  if (restoreDocumentPrint) return;
  const page = document.querySelector(`.page[data-page="${activePage}"]`);
  if (!page) return;
  page.classList.add('print-include');
  const replacements = [];
  page.querySelectorAll('.sheet input, .sheet textarea, .sheet select').forEach(control => {
    if (control.closest('.no-print') || ['hidden', 'checkbox', 'radio', 'file', 'button', 'submit'].includes(control.type)) return;
    const text = document.createElement('div');
    text.className = 'document-print-value';
    text.textContent = getBackupControlText(control);
    control.classList.add('document-print-control');
    control.after(text);
    replacements.push({ control, text });
  });
  restoreDocumentPrint = () => {
    replacements.forEach(({control, text}) => {
      control.classList.remove('document-print-control');
      text.remove();
    });
    page.classList.remove('print-include');
    restoreDocumentPrint = null;
  };
}

window.addEventListener('beforeprint', prepareDocumentPrint);
window.addEventListener('afterprint', () => restoreDocumentPrint?.());

function printCurrentPage() {
  const pages = Array.from(document.querySelectorAll('.page'));
  pages.forEach(page => page.classList.remove('print-include'));
  const active = document.querySelector(`.page[data-page="${activePage}"]`);
  if (active) active.classList.add('print-include');
  prepareDocumentPrint();
  try { window.print(); }
  finally {
    restoreDocumentPrint?.();
    if (active) active.classList.remove('print-include');
  }
}

window.addEventListener('message', async (event) => {
  if (event.origin !== window.location.origin) return;

  const message = event.data || {};

  if (message.type === 'BASTCOMPTA_GOOGLE_TOKEN') {
    googleAccessToken = message.accessToken || null;

    if (googleAccessToken && window.gapi?.client) {
      try {
        gapi.client.setToken({ access_token: googleAccessToken });

        // Charge uniquement la liste légère des fichiers au démarrage.
        // La lecture du contenu de tous les documents est différée pour ne pas bloquer
        // l'ouverture d'une facture depuis la comptabilité.
        await loadDriveFiles(false);

        const loadRemainingData = async () => {
          try {
            await loadSyncDataFromDriveIfAvailable();
            render();
            scheduleDriveIndexInBackground();
          } catch (error) {
            console.error('Erreur pendant le chargement différé des données Cloudflare :', error);
          }
        };

        if ('requestIdleCallback' in window) {
          window.requestIdleCallback(loadRemainingData, { timeout: 1500 });
        } else {
          window.setTimeout(loadRemainingData, 300);
        }
      } catch (error) {
        console.error(error);
      }
    }

    render();
  }

  if (message.type === 'BASTCOMPTA_SET_ACTIVE_PAGE') {
    const pageKey = message.pageKey || message.docKey || '';
    if (pageDefs.some(page => page.key === pageKey)) {
      if (!canAccessDevisPage(pageKey)) {
        window.parent?.postMessage({ type: 'BASTCOMPTA_OPEN_SUBSCRIPTION', pack: 'accounting' }, window.location.origin);
        return;
      }
      data = loadData();
      activePage = pageKey;
      render();
    }
  }

  if (message.type === 'BASTCOMPTA_GOOGLE_LOGOUT') {
    googleAccessToken = null;
    googleDriveFiles = [];
    selectedDriveFileId = '';
    selectedDriveFileIds = [];

    if (window.gapi?.client) {
      gapi.client.setToken(null);
    }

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

async function exportAvailableDocumentsToDrive(showAlert = true) {
  const savedNames = [];
  try {
    syncCommunicationFromInvoice(false);
    for (const docKey of ['quote', 'invoice', 'reminder']) {
      const doc = data[docKey];
      const docNumber = String(doc?.documentNumber || '').trim();
      const clientName = String(doc?.clientName || '').trim();

      if (!docNumber || !clientName) continue;

      const saved = await exportDocTypeToDrive(docKey, false);
      if (saved?.name) savedNames.push(saved.name);
    }
    await syncAllDocumentsToChantiers(!!googleAccessToken);
    await loadDriveFiles();
    if (showAlert) {
      alert(savedNames.length
        ? `Export Cloudflare réussi : ${savedNames.join(', ')}`
        : 'Aucun devis, facture ou rappel numéroté à exporter.');
    }
    return savedNames;
  } catch (error) {
    console.error(error);
    if (showAlert) alert("Échec de l'export vers Cloudflare.");
    return savedNames;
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

function openDoccle() {
  window.open('https://secure.doccle.be/ui/company', '_blank', 'noopener,noreferrer');
}

function printInvoiceFromPeppol() {
  activePage = 'invoice';
  render();

  setTimeout(() => {
    printCurrentPage();
  }, 50);
}

function peppolTrim(value) {
  return BastPeppol.trim(value);
}

function peppolAmount(value) {
  return BastPeppol.amount(value);
}

function xmlEscape(value) {
  return BastPeppol.escapeXml(value);
}

function normalizeVatNumber(value) {
  return BastDocumentCalculations.normalizeVatNumber(value);
}

function getBelgianEnterpriseNumber(value) {
  return BastDocumentCalculations.belgianEnterpriseNumber(value);
}

function isValidBelgianEnterpriseNumber(value) {
  return BastDocumentCalculations.isValidBelgianEnterpriseNumber(value);
}

function getVatCountry(vatNumber) {
  return BastPeppol.country(vatNumber);
}

function isBelgianVat(value) {
  return normalizeVatNumber(value).startsWith('BE');
}

function peppolSafeFileName(value, fallback = 'facture') {
  return String(value || fallback)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;
}

function getInvoiceLinesForPeppol() {
  return BastPeppol.invoiceLines(data.invoice || {});
}

function getPeppolChecks() {
  return BastPeppol.validationChecks({ invoice: data.invoice, company: data.company });
}

function renderPeppolChecklist() {
  return getPeppolChecks().map(item => `
        <div class="peppol-check ${item.ok ? 'ok' : 'ko'}">
          <span>${item.ok ? '✓' : '✕'}</span>
          <strong>${escapeHtml(item.label)}</strong>
        </div>
      `).join('');
}

function getPeppolReadiness() {
  return BastPeppol.readiness(getPeppolChecks());
}

function getPeppolHistory() {
  if (!Array.isArray(data.invoice.peppolHistory)) data.invoice.peppolHistory = [];
  return data.invoice.peppolHistory;
}

function addPeppolHistory(label) {
  getPeppolHistory().unshift({
    id: `peppol-${Date.now().toString(36)}`,
    date: new Date().toISOString(),
    label
  });
  data.invoice.peppolHistory = getPeppolHistory().slice(0, 30);
  saveData(false);
  render();
}

function setInvoicePeppolStatus(status) {
  notifyPortalBusinessChange('Statut Peppol modifié');
  data.invoice.peppolStatus = status;
  const labels = {
    ready: 'Facture marquée prête à envoyer',
    sent: 'Facture marquée comme envoyée',
    paid: 'Facture marquée comme payée'
  };
  if (status === 'paid') {
    data.invoice.status = 'paid';
    data.invoice.paidAmount = totalsFor('invoice').tvac;
  }
  addPeppolHistory(labels[status] || 'Statut mis à jour');
}

function copyInvoiceEmailText() {
  const invoice = data.invoice || {};
  const totals = totalsFor('invoice');
  const subject = peppolTrim(data.mail?.invoiceSubject || 'Votre facture {documentNumber}');
  const body = peppolTrim(data.mail?.invoiceBody || 'Bonjour {clientName},\n\nVeuillez trouver ci-joint votre facture {documentNumber}.\n\nCordialement,\n{companyName}');
  const replacements = {
    '{clientName}': invoice.clientName || '',
    '{clientEmail}': invoice.clientEmail || '',
    '{documentNumber}': invoice.documentNumber || '',
    '{companyName}': data.company.name || '',
    '{totalHTVA}': money(totals.htva),
    '{totalTVA}': money(totals.vat),
    '{totalTTC}': money(totals.tvac),
    '{date}': invoice.date || '',
    '{dueDate}': invoice.dueDate || ''
  };
  const replaceTokens = text => Object.entries(replacements).reduce((acc, [key, value]) => acc.replaceAll(key, value), text);
  const fullText = `Objet : ${replaceTokens(subject)}\n\n${replaceTokens(body)}`;
  navigator.clipboard?.writeText(fullText).then(() => {
    addPeppolHistory('Texte email copié');
    alert('Texte email copié.');
  }).catch(() => {
    prompt('Copie le texte email :', fullText);
  });
}

function buildPeppolXml() {
  return BastPeppol.buildInvoiceXml({
    invoice: data.invoice,
    company: data.company,
    communication: data.communication
  });
}

function downloadPeppolXmlForCurrentInvoice() {
  const readiness = getPeppolReadiness();
  if (readiness.level === 'danger' && !confirm('La facture est encore incomplète. Exporter quand même le XML ?')) return;
  let xml;
  try {
    xml = buildPeppolXml();
  } catch (error) {
    alert(error?.message || 'Impossible de générer le fichier Peppol.');
    return;
  }

  const number = peppolSafeFileName(data.invoice.documentNumber, 'facture');
  const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
  BastFileUtils.downloadBlob(blob, `${number}-peppol.xml`);
  addPeppolHistory('XML Peppol exporté');
}

function renderPeppolHistory() {
  const history = getPeppolHistory();
  if (!history.length) return '<div class="peppol-history-empty">Aucune action enregistrée pour cette facture.</div>';
  return history.map(item => {
    const date = item.date ? new Date(item.date) : null;
    const dateText = date && !Number.isNaN(date.getTime()) ? date.toLocaleString('fr-BE') : '—';
    return `<div class="peppol-history-item"><strong>${escapeHtml(dateText)}</strong><span>${escapeHtml(item.label)}</span></div>`;
  }).join('');
}

function renderPeppol() {
  const invoice = data.invoice || {};
  const totals = totalsFor('invoice');
  const readiness = getPeppolReadiness();
  const clientVat = normalizeVatNumber(invoice.clientVat);
  const clientType = clientVat
    ? (isBelgianVat(clientVat) ? 'Entreprise belge / B2B probable' : 'Entreprise étrangère / TVA intracom probable')
    : 'Client non identifié fiscalement';
  const statusLabel = {
    ready: 'Prête',
    sent: 'Envoyée',
    paid: 'Payée'
  }[invoice.peppolStatus] || 'Non envoyée';

  return `
    <section class="page ${activePage === 'peppol' ? 'active' : ''}" data-page="peppol">
      <div class="sheet">
        <div class="toolbar no-print">
          <div class="toolbar-meta">
            <div class="toolbar-title">Assistant facture électronique</div>
            <div class="toolbar-subtitle">Contrôle, export XML Peppol, suivi d’envoi et paiement de la facture en cours.</div>
          </div>
          <div class="toolbar-actions">
            <button onclick="printInvoiceFromPeppol()">Imprimer / PDF</button>
            <button onclick="copyInvoiceEmailText()">Copier email</button>
            <button class="primary" onclick="downloadPeppolXmlForCurrentInvoice()">Exporter XML Peppol</button>
            <button onclick="openDoccle()">Ouvrir Doccle</button>
          </div>
        </div>

        <div class="comm-panel peppol-panel">
          <div class="peppol-head">
            <div>
              <h2>Conformité & envoi</h2>
              <p>Basé sur la facture actuellement ouverte dans l’onglet Facture.</p>
            </div>
            <div class="peppol-status ${readiness.level}">
              <strong>${escapeHtml(readiness.title)}</strong>
              <span>${escapeHtml(readiness.text)}</span>
            </div>
          </div>

          <div class="peppol-summary-grid">
            <div class="simple-box">
              <strong>N° facture</strong><br>
              ${escapeHtml(invoice.documentNumber || '—')}
            </div>
            <div class="simple-box">
              <strong>Client</strong><br>
              ${escapeHtml(invoice.clientName || '—')}
            </div>
            <div class="simple-box">
              <strong>Total TVAC</strong><br>
              ${escapeHtml(money(totals.tvac))}
            </div>
            <div class="simple-box">
              <strong>Statut</strong><br>
              ${escapeHtml(statusLabel)}
            </div>
          </div>

          <div class="peppol-grid">
            <div class="simple-box">
              <h3>Checklist facture</h3>
              <div class="peppol-checklist">${renderPeppolChecklist()}</div>
            </div>

            <div class="simple-box">
              <h3>Analyse client</h3>
              <div class="peppol-client-card">
                <div><span>Type</span><strong>${escapeHtml(clientType)}</strong></div>
                <div><span>N° TVA</span><strong>${escapeHtml(clientVat || '—')}</strong></div>
                <div><span>Email</span><strong>${escapeHtml(invoice.clientEmail || '—')}</strong></div>
                <div><span>Adresse</span><strong>${escapeHtml(invoice.address || '—')}</strong></div>
              </div>
              <div class="peppol-note">
                L’export XML prépare un fichier UBL/Peppol à contrôler avant dépôt chez un prestataire Peppol ou une plateforme compatible.
              </div>
            </div>
          </div>

          <div class="simple-box peppol-actions-box no-print">
            <h3>Actions de suivi</h3>
            <div class="peppol-actions">
              <button onclick="setInvoicePeppolStatus('ready')">Marquer prête</button>
              <button onclick="setInvoicePeppolStatus('sent')">Marquer envoyée</button>
              <button onclick="setInvoicePeppolStatus('paid')">Marquer payée</button>
            </div>
          </div>

          <div class="simple-box">
            <h3>Historique</h3>
            <div class="peppol-history">${renderPeppolHistory()}</div>
          </div>
        </div>
      </div>
    </section>
  `;
}


function hasAccountingPackAccess() {
  try {
    const access = JSON.parse(sessionStorage.getItem('bastcompta_subscription_access') || '{}');
    return access.accounting === true || access.premium === true;
  } catch (error) {
    return false;
  }
}

function canAccessDevisPage(pageKey) {
  return pageKey !== 'peppol' || hasAccountingPackAccess();
}

async function openDevisPage(pageKey) {
  const pageDef = pageDefs.find(page => page.key === pageKey);
  if (pageDef?.external) {
    window.location.href = pageDef.external;
    return;
  }
  if (!canAccessDevisPage(pageKey)) {
    window.parent?.postMessage({ type: 'BASTCOMPTA_OPEN_SUBSCRIPTION', pack: 'accounting' }, window.location.origin);
    return;
  }

  activePage = pageKey;
  render();

  // Le CRM reste entièrement accessible dans la Gestion commerciale.
  // Son index Cloudflare est simplement construit au premier accès au lieu de ralentir
  // l'ouverture initiale d'une facture.
  if (pageKey === 'crm') {
    await ensureDriveIndexForCrm(false);
  }
}

function renderTabs() {
  const tabs = document.getElementById('tabs');
  tabs.innerHTML = pageDefs.map(page => {
    const locked = !canAccessDevisPage(page.key);
    return `<button class="tab ${activePage === page.key ? 'active' : ''} ${locked ? 'locked' : ''}" onclick="openDevisPage('${page.key}')" title="${locked ? 'Pack Comptabilité requis' : ''}">${page.label}${locked ? ' 🔒' : ''}</button>`;
  }).join('');
}

async function assignNextDocumentNumber(docKey) {
  const kind = docKey === 'invoice' && getEffectiveInvoiceStatus(data.invoice) === 'credit_note'
    ? 'credit_note'
    : docKey;
  await prepareNewDocument(docKey, kind);
  if (docKey === 'invoice') syncCommunicationFromInvoice(false);
  saveData(false);
  render();
}

function renderMetaTable(docKey, isQuote) {
  const doc = data[docKey];
  return `
        <div class="meta-table-wrap">
          <table class="meta-table">
            <thead>
              <tr>
                <th>N° document</th>
                <th>${isQuote ? 'Date de validité' : 'Date d’échéance'}</th>
                <th>Votre n° de client</th>
                <th>Votre n° TVA</th>
                <th>Date</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <div style="display:flex; gap:6px; align-items:center;">
                    <input value="${escapeAttr(doc.documentNumber)}" onchange="setDocumentField('${docKey}', 'documentNumber', this.value)">
                    <button type="button" class="no-print" style="padding:7px 9px; box-shadow:none;" title="Attribuer le prochain numéro automatique" onclick="assignNextDocumentNumber('${docKey}')">↻</button>
                  </div>
                </td>
                <td><input type="date" value="${escapeAttr(isQuote ? doc.validity : doc.dueDate)}" onchange="setDocumentField('${docKey}', '${isQuote ? 'validity' : 'dueDate'}', this.value)"></td>
                <td><input value="${escapeAttr(doc.clientNumber)}" onchange="setDocumentField('${docKey}', 'clientNumber', this.value)"></td>
                <td><input value="${escapeAttr(doc.clientVat)}" placeholder="Ex. BE0123456789" onchange="setDocumentField('${docKey}', 'clientVat', this.value)"></td>
                <td><input type="date" value="${escapeAttr(doc.date)}" onchange="setDocumentField('${docKey}', 'date', this.value)"></td>
              </tr>
            </tbody>
          </table>
        </div>
      `;
}

function renderLinesTable(docKey, section, title = '') {
  const rows = data[docKey][section] || [];

  return `
        ${title ? `<div class="section-title">${escapeHtml(title)}</div>` : ''}
        <div class="doc-table-wrap">
          <table class="doc-table ${section === 'suppliesLines' ? 'doc-table-supplies' : ''}">
            <thead>
              <tr>
                <th>Description</th>
                <th>Quantité</th>
                <th>Unité</th>
                <th>Pr. unit.</th>
                ${section === 'suppliesLines' ? '<th class="no-print">Revient unitaire HTVA</th>' : ''}
                <th>Remise</th>
                <th>Total</th>
                <th class="line-vat">TVA</th>
                <th class="no-print"></th>
              </tr>
            </thead>
            <tbody>
              ${rows.map((row, i) => `
                <tr>
                  <td>
  <textarea
  oninput="autoResize(this)"
  onchange="setDocumentLineField('${docKey}', '${section}', ${i}, 'description', this.value)"
>${escapeHtml(row.description || '')}</textarea>
</td>
                  <td><input type="number" step="0.01" value="${num(row.qty)}" onchange="setDocumentLineField('${docKey}', '${section}', ${i}, 'qty', parseFloat(this.value)||0)"></td>
                  <td><input value="${escapeAttr(row.unit)}" onchange="setDocumentLineField('${docKey}', '${section}', ${i}, 'unit', this.value)"></td>
                  <td><input type="number" step="0.01" value="${num(row.unitPrice)}" onchange="setDocumentLineField('${docKey}', '${section}', ${i}, 'unitPrice', parseFloat(this.value)||0)"></td>
                  ${section === 'suppliesLines' ? `<td class="no-print"><input type="number" step="0.01" value="${num(BastDocumentCalculations.lineUnitCost(row), 2)}" aria-label="Prix de revient unitaire HTVA" title="Coût HTVA d’une unité. Le revient total est la quantité multipliée par ce coût. Interne, non imprimé." onchange="setDocumentLineField('${docKey}', '${section}', ${i}, 'costPrice', parseFloat(this.value)||0)"><small>Revient total : ${money(lineCost(row))}</small></td>` : ''}
                  <td><input type="number" step="0.01" value="${num(row.discount)}" onchange="setDocumentLineField('${docKey}', '${section}', ${i}, 'discount', parseFloat(this.value)||0)"></td>
                  <td>${money(lineNet(row))}</td>
                  <td class="line-vat">
                    <select aria-label="TVA de la ${section === 'suppliesLines' ? 'fourniture' : 'ligne'} ${i + 1}" onchange="setDocumentLineField('${docKey}', '${section}', ${i}, 'vatRate', parseFloat(this.value)||0)">
                      <option value="0" ${toNumber(row.vatRate) === 0 ? 'selected' : ''}>0%</option>
                      <option value="6" ${toNumber(row.vatRate) === 6 ? 'selected' : ''}>6%</option>
                      <option value="12" ${toNumber(row.vatRate) === 12 ? 'selected' : ''}>12%</option>
                      <option value="21" ${toNumber(row.vatRate) === 21 ? 'selected' : ''}>21%</option>
                    </select>
                  </td>
                  <td class="no-print"><div class="document-line-actions">
                    <div class="document-line-move">
                      <button type="button" title="Monter la ligne" aria-label="Monter la ligne ${i + 1}" ${i === 0 ? 'disabled' : ''} onclick="moveDocumentLine('${docKey}', '${section}', ${i}, -1)">↑</button>
                      <button type="button" title="Descendre la ligne" aria-label="Descendre la ligne ${i + 1}" ${i === rows.length - 1 ? 'disabled' : ''} onclick="moveDocumentLine('${docKey}', '${section}', ${i}, 1)">↓</button>
                    </div>
                    <button type="button" class="document-line-delete icon-btn" title="Supprimer la ligne" aria-label="Supprimer la ligne ${i + 1}" onclick="deleteLine('${docKey}', '${section}', ${i})">×</button>
                  </div></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        <div class="line-add-actions no-print">
          <label class="document-line-position">Emplacement
            <select id="${docKey}-${section}-insert-position" aria-label="Emplacement de la nouvelle ${section === 'suppliesLines' ? 'fourniture' : 'ligne'}">
              <option value="0">Au début</option>
              ${rows.slice(0, -1).map((row, index) => `<option value="${index + 1}">Après la ligne ${index + 1}${row.description ? ` — ${escapeHtml(String(row.description).slice(0, 45))}` : ''}</option>`).join('')}
              ${rows.length ? `<option value="${rows.length}" selected>À la fin</option>` : ''}
            </select>
          </label>
          <button type="button" class="line-add-button" onclick="addLine('${docKey}', '${section}', Number(document.getElementById('${docKey}-${section}-insert-position').value))">+ ${section === 'suppliesLines' ? 'Fourniture' : 'Ligne'}</button>
        </div>
      `;
}

function renderVatBreakdown(doc) {
  const groups = BastDocumentCalculations.vatBreakdown(doc);
  if (!groups.length) return '';
  return `<div class="vat-breakdown"><h3>Détail de la TVA</h3>
    <table><thead><tr><th>Taux</th><th>Base HTVA</th><th>TVA</th></tr></thead>
    <tbody>${groups.map(group => `<tr><td>${escapeHtml(String(group.rate))} %</td><td>${money(group.base)}</td><td>${money(group.vat)}</td></tr>`).join('')}</tbody></table></div>`;
}

function renderCompanyBlock() {
  return `
    <div class="seller">

  <div class="seller-text">
    <h2>${escapeHtml(data.company.name || 'Nom de votre société')}</h2>
    <div class="seller-lines">${escapeHtml(
    [
      data.company.address || 'Adresse',
      data.company.city || 'Code postal - Ville',
      data.company.phone ? 'Tél. ' + data.company.phone : 'Tél. —',
      data.company.email || 'email@exemple.be',
      data.company.website || '',
      data.company.vat ? 'TVA ' + data.company.vat : 'TVA —'
    ].filter(Boolean).join('\n')
  )}</div>
  </div>

  ${data.company.logo ? `
    <div class="company-logo-wrap">
      <img src="${escapeAttr(data.company.logo)}" alt="Logo de l'entreprise" class="company-logo">
    </div>
  ` : ''}

</div>
  `;
}

function renderConditionsPages(docKey, label) {
  const content = escapeHtml(data.company.conditions || '');

  return `
        <div class="conditions-screen">
          <h3>Conditions</h3>
          <div class="conditions-content">${content || 'Aucune condition renseignée.'}</div>
        </div>

        <div class="conditions-print-page">
          <h3>${label} - Conditions</h3>
          <div class="conditions-content">${content}</div>
        </div>
      `;
}


const bastDocumentPhotoUrls = new Map();

function renderDocumentPhotos(docKey, doc) {
  const photos = Array.isArray(doc?.photos) ? doc.photos : [];
  if (!photos.length) return '';
  return `<div class="document-photos no-print">
    <div class="box-title">Photos liées au ${docKey === 'quote' ? 'devis' : 'document'} (${photos.length})</div>
    <div class="document-photo-grid">
      ${photos.map(photo => `<article class="document-photo-card">
        <button type="button" class="document-photo-open" data-doc-photo-id="${escapeAttr(photo.id || '')}" data-doc-photo-file="${escapeAttr(photo.driveFileId || '')}" title="Ouvrir la photo">
          <span>📷</span><img data-bast-drive-photo="${escapeAttr(photo.driveFileId || '')}" alt="Photo liée au devis" loading="lazy">
        </button>
        <div class="document-photo-meta"><small>${escapeHtml(photo.takenAt ? new Date(photo.takenAt).toLocaleString('fr-BE') : '')}</small>${photo.note ? `<span>${escapeHtml(photo.note)}</span>` : ''}</div>
      </article>`).join('')}
    </div>
    ${googleAccessToken ? '' : '<div class="hint">Connectez Cloudflare pour afficher les photos.</div>'}
  </div>`;
}

async function getBastDocumentPhotoUrl(fileId) {
  if (!fileId || !googleAccessToken) return '';
  if (bastDocumentPhotoUrls.has(fileId)) return bastDocumentPhotoUrls.get(fileId);
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${googleAccessToken}` }
  });
  if (!response.ok) return '';
  const url = URL.createObjectURL(await response.blob());
  bastDocumentPhotoUrls.set(fileId, url);
  return url;
}

async function hydrateBastDocumentPhotos() {
  if (!googleAccessToken) return;
  const images = [...document.querySelectorAll('img[data-bast-drive-photo]')];
  await Promise.all(images.map(async image => {
    const fileId = image.dataset.bastDrivePhoto;
    const url = await getBastDocumentPhotoUrl(fileId);
    if (url) {
      image.src = url;
      image.closest('.document-photo-card')?.classList.add('is-loaded');
    }
  }));
}

async function openBastDocumentPhoto(fileId) {
  const url = await getBastDocumentPhotoUrl(fileId);
  if (!url) return alert('Impossible de charger cette photo. Vérifiez la connexion Cloudflare.');
  const viewer = document.createElement('div');
  viewer.className = 'document-photo-viewer';
  viewer.innerHTML = `<button type="button" aria-label="Fermer">✕</button><img src="${escapeAttr(url)}" alt="Photo liée au devis">`;
  viewer.querySelector('button').addEventListener('click', () => viewer.remove());
  viewer.addEventListener('click', event => { if (event.target === viewer) viewer.remove(); });
  document.body.appendChild(viewer);
}

function renderDocumentPage(docKey) {
  const doc = data[docKey];
  const totals = totalsFor(docKey);
  const isQuote = docKey === 'quote';
  const isReminder = docKey === 'reminder';
  const invoiceStatus = docKey === 'invoice' ? getEffectiveInvoiceStatus(doc) : '';
  const docLabel = isQuote ? 'DEVIS' : (isReminder ? 'RAPPEL' : (invoiceStatus === 'credit_note' ? 'NOTE DE CRÉDIT' : 'FACTURE'));
  const emailLabel = isQuote ? 'Envoyer le devis' : (isReminder ? 'Envoyer le rappel' : 'Envoyer la facture');
  const notesLabel = isQuote ? 'Remarques du devis' : (isReminder ? 'Remarques du rappel' : 'Remarques');
  const paidAmount = isQuote ? 0 : toNumber(doc.paidAmount);
  const balance = isQuote ? totals.tvac : (totals.tvac - paidAmount);
  const totalLines = (Array.isArray(doc.lines) ? doc.lines.length : 0) + (doc.suppliesEnabled && Array.isArray(doc.suppliesLines) ? doc.suppliesLines.length : 0);
  const docSubtitle = isQuote
    ? `${totalLines} ligne${totalLines > 1 ? 's' : ''} • Total estimé ${money(totals.tvac)}`
    : `${totalLines} ligne${totalLines > 1 ? 's' : ''} • Solde ${money(balance)}`;

  return `
        <section class="page ${activePage === docKey ? 'active' : ''}" data-page="${docKey}">
          <div class="toolbar no-print">
            <div class="toolbar-meta">
              <div class="toolbar-title">Actions ${docLabel.toLowerCase()}</div>
              <div class="toolbar-subtitle">${docSubtitle}</div>
            </div>
            <div class="toolbar-actions icon-toolbar">
              <div class="toolbar-group secondary icon-action-group">
                ${docKey === 'invoice' ? `
                  <button class="toolbar-action-icon action-edit has-tooltip" type="button" data-tooltip="Reprendre le devis" aria-label="Reprendre le devis" onclick="copyQuoteToInvoice()">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M13.5 13.5 17 10a1.4 1.4 0 0 1 2 2l-3.5 3.5L13 16z"/><path d="m13 16-.5 2.5L15 18z"/></svg>
                  </button>
                  <button class="toolbar-action-icon action-accounting has-tooltip" type="button" data-tooltip="Envoyer en comptabilité" aria-label="Envoyer en comptabilité" onclick="sendInvoiceToAccountingFromIframe()">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="2.5" width="16" height="19" rx="2.5"/><path d="M7.5 6.5h9"/><path d="M8 11h1"/><path d="M12 11h1"/><path d="M16 11h1"/><path d="M8 15h1"/><path d="M12 15h1"/><path d="M16 15h1"/><path d="M8 18.5h1"/><path d="M12 18.5h5"/></svg>
                  </button>` : ''}
                ${docKey === 'reminder' ? `
                  <button class="toolbar-action-icon action-edit has-tooltip" type="button" data-tooltip="Reprendre la facture" aria-label="Reprendre la facture" onclick="copyInvoiceToReminder()">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M13.5 13.5 17 10a1.4 1.4 0 0 1 2 2l-3.5 3.5L13 16z"/><path d="m13 16-.5 2.5L15 18z"/></svg>
                  </button>` : ''}
                <button class="toolbar-action-icon action-client has-tooltip" type="button" data-tooltip="Enregistrer le client" aria-label="Enregistrer le client" onclick="saveCurrentClientFromDoc('${docKey}')">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="8" r="3.5"/><path d="M3.5 19c.7-3.5 3-5.5 6.5-5.5 2.1 0 3.8.7 4.9 2"/><circle cx="18" cy="18" r="4"/><path d="m16.4 18 1.1 1.1 2.2-2.4"/></svg>
                </button>
              </div>
              <div class="toolbar-group primary icon-action-group">
                <button class="toolbar-action-icon action-send has-tooltip" type="button" data-tooltip="${emailLabel}" aria-label="${emailLabel}" onclick="sendDocumentEmail('${docKey}')">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m21 3-7.4 18-4.2-7.2L3 10.5z"/><path d="M9.4 13.8 21 3"/></svg>
                </button>
                <button class="toolbar-action-icon action-print has-tooltip" type="button" data-tooltip="Imprimer ${isQuote ? 'le devis' : (isReminder ? 'le rappel' : 'la facture')}" aria-label="Imprimer ${isQuote ? 'le devis' : (isReminder ? 'le rappel' : 'la facture')}" onclick="printCurrentPage()">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V3h12v6"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="7" rx="1"/><path d="M18 12h.01"/></svg>
                </button>
                <button class="toolbar-action-icon action-json has-tooltip" type="button" data-tooltip="Exporter en JSON" aria-label="Exporter en JSON" onclick="exportDataLocal()">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h2v5H8"/><path d="M13 13h3v2h-3v3h3"/></svg>
                </button>
                ${docKey === 'invoice' ? `
                <button class="toolbar-action-icon action-credit has-tooltip" type="button" data-tooltip="Créer une note de crédit" aria-label="Créer une note de crédit" onclick="createCreditNoteFromInvoice()">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 14h8"/><path d="M12 10v8"/><path d="M16.5 18.5 19 21l3-3"/></svg>
                </button>` : ''}
                <button class="toolbar-action-icon action-new has-tooltip" type="button" data-tooltip="Nouveau document" aria-label="Nouveau document" onclick="resetDocumentLocal('${docKey}')">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 12v6"/><path d="M9 15h6"/></svg>
                </button>
              </div>
            </div>
          </div>

          <div class="sheet">
            <div class="doc-head">
  ${renderCompanyBlock()}

  <div class="doc-head-right">
    <div class="doc-title-top">${docLabel}</div>
    ${docKey === 'invoice' ? `
  <div class="client-box no-print" style="margin-bottom:10px;">
    <div class="box-title">Statut facture</div>
    <div class="invoice-status-display invoice-status-${escapeAttr(invoiceStatus)}">
      ${escapeHtml(getInvoiceStatusLabel(invoiceStatus))}
    </div>
    ${invoiceStatus === 'credit_note' ? `<input placeholder="Facture d’origine" value="${escapeAttr(doc.linkedInvoiceNumber || '')}" onchange="data.invoice.linkedInvoiceNumber=this.value; saveBusinessData('Facture modifiée')">` : ''}
      </div>
    ` : ''}

    <div class="client-box">
      <div class="box-title">Client</div>
      <div class="stack">
        <select class="no-print" onchange="applyClientToDocument('${docKey}', this.value)">
          ${renderClientOptions(doc.clientId || '')}
        </select>
        <input placeholder="Nom / société" value="${escapeAttr(doc.clientName)}" onchange="setDocumentField('${docKey}', 'clientName', this.value)">
        <input type="email" list="client-email-suggestions" placeholder="Email client" value="${escapeAttr(doc.clientEmail || '')}" onchange="setClientEmail('${docKey}', this.value)">
        <textarea placeholder="Adresse client" oninput="autoResize(this); data.${docKey}.address=this.value" onchange="saveBusinessData('${docKey === 'quote' ? 'Devis' : docKey === 'invoice' ? 'Facture' : 'Rappel'} modifié')">${escapeHtml(doc.address || '')}</textarea>
      </div>
    </div>

    <div class="client-box chantier-picker no-print" style="margin-top:10px;">
      <div class="box-title">Chantier</div>
      <div class="stack">
        <select aria-label="Choisir un chantier" onchange="setDocumentChantierChoice('${docKey}', this.value)">
          ${renderChantierOptionsForDocument(doc, docKey)}
        </select>
        ${manualChantierEditors.has(docKey) || (!doc.chantierId && String(doc.siteName || '').trim()) ? `
          <input id="${docKey}-custom-chantier" placeholder="Nom du nouveau chantier" value="${escapeAttr(doc.siteName || '')}" onchange="setCustomDocumentChantier('${docKey}', this.value)">
          <div class="chantier-picker-hint">Indiquez simplement le nom du chantier.</div>
        ` : ''}
      </div>
    </div>
  </div>
</div>

            ${renderMetaTable(docKey, isQuote)}
            ${docKey === 'invoice' ? `<div class="simple-box" style="margin-bottom:12px;"><strong>Statut :</strong> ${escapeHtml(getInvoiceStatusLabel(invoiceStatus))}${doc.linkedInvoiceNumber ? ` · <strong>Facture liée :</strong> ${escapeHtml(doc.linkedInvoiceNumber)}` : ''}${doc.creditNoteReason ? `<br>${escapeHtml(doc.creditNoteReason)}` : ''}</div>` : ''}

            ${renderLinesTable(docKey, 'lines')}

            <div class="toggle-row no-print">
              <input class="check-inline" type="checkbox" id="${docKey}-supplies-toggle" ${doc.suppliesEnabled ? 'checked' : ''} onchange="toggleSupplies('${docKey}', this.checked)">
              <label for="${docKey}-supplies-toggle">Afficher le cadre Fournitures</label>
            </div>

            ${doc.suppliesEnabled ? renderLinesTable(docKey, 'suppliesLines', 'Fournitures') : ''}

            <div class="bottom">
  <div>
    <div class="notes-block">
      <div class="box-title">${notesLabel}</div>
      <textarea oninput="autoResize(this); data.${docKey}.notes=this.value" onchange="saveBusinessData('${docKey === 'quote' ? 'Devis' : docKey === 'invoice' ? 'Facture' : 'Rappel'} modifié')">${escapeHtml(doc.notes || '')}</textarea>
${!isQuote ? `<div style="margin-top:6px; white-space:pre-line; font-size:12px; line-height:1.35;">${escapeHtml(`Paiement : ${money(balance)}
Compte : ${data.company.iban || 'IBAN'}
Communication : ${data.communication.formatted || '+++...+++'}`)}</div>` : ``}
    </div>
  </div>

  <div>
    <div class="totals">
      <div class="row"><div>Total HTVA</div><div>${money(totals.htva)}</div></div>
      <div class="row"><div>Total TVA</div><div>${money(totals.vat)}</div></div>
      <div class="row final"><div>Total TVA incl.</div><div>${money(totals.tvac)}</div></div>
    </div>

    ${renderVatBreakdown(doc)}

    ${!isQuote ? `
      <div class="pay-block">
        <div class="field no-print" style="margin-bottom:10px;">
          <label>Montant payé</label>
          <input type="number" step="0.01" value="${num(doc.paidAmount)}" onchange="setDocumentField('${docKey}', 'paidAmount', parseFloat(this.value)||0)">
        </div>
        <div class="pay-line"><span>Payé</span><strong>${money(paidAmount)}</strong></div>
        <div class="pay-line"><span>Solde</span><strong>${money(balance)}</strong></div>
      </div>
    ` : ``}
  </div>
</div>

          ${renderConditionsPages(docKey, docLabel)}
        </section>
      `;
}

function renderQuote() {
  return renderDocumentPage('quote');
}

function renderInvoice() {
  syncCommunicationFromInvoice(false);
  return renderDocumentPage('invoice');
}

function renderReminder() {
  syncCommunicationFromInvoice(false);
  return renderDocumentPage('reminder');
}

function renderCommunication() {
  const result = syncCommunicationFromInvoice(false);

  return `
        <section class="page ${activePage === 'communication' ? 'active' : ''}" data-page="communication">
          <div class="comm-panel">
            <h2>Communication structurée</h2>
            <div class="footer-note" style="margin-top:0; margin-bottom:16px;">
            </div>

            <div class="comm-grid">
              <div class="field">
                <label>Numéro client</label>
                <input value="${escapeAttr(data.communication.clientNumber)}" onchange="setField('communication.clientNumber', this.value)">
              </div>
              <div class="field">
                <label>Année de facturation</label>
                <input value="${escapeAttr(data.communication.invoiceYear)}" onchange="setField('communication.invoiceYear', this.value)">
              </div>
              <div class="field">
                <label>Numéro de facture</label>
                <input value="${escapeAttr(data.communication.invoiceNumber)}" onchange="setField('communication.invoiceNumber', this.value)">
              </div>
              <div class="inline-actions no-print">
                <button class="primary" style="width:100%;" onclick="copyCommunication()">Copier</button>
              </div>
            </div>

            <div class="comm-result">${escapeHtml(result.formatted)}</div>

            <div class="comm-meta">
              <div class="simple-box"><strong>Base utilisée</strong><br>${escapeHtml(result.base || '—')}</div>
              <div class="simple-box"><strong>Chiffre de contrôle</strong><br>${escapeHtml(result.control || '—')}</div>
              <div class="simple-box"><strong>Rappel</strong><br>Peut reprendre automatiquement les infos de l’onglet Facture.</div>
            </div>
          </div>
        </section>
      `;
}

function handleLogoUpload(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => {
    data.company.logo = reader.result;
    saveBusinessData('Logo modifié');
  };
  reader.readAsDataURL(file);
}

function removeLogo() {
  notifyPortalBusinessChange('Logo supprimé');
  data.company.logo = '';
  saveData(false);
}

function renderSettings() {
  return `
        <section class="page ${activePage === 'settings' ? 'active' : ''}" data-page="settings">
          <div class="sheet settings-page-shell">
            <header class="settings-page-head no-print">
              <div>
                <span class="settings-eyebrow">Configuration</span>
                <h2>Paramètres du module</h2>
                <p>Informations utilisées automatiquement dans vos devis, factures, rappels et e-mails.</p>
              </div>
              <span class="settings-save-state"><span aria-hidden="true">✓</span> Enregistrement automatique</span>
            </header>

            <div class="settings-backup-note no-print">
              <span class="settings-note-icon" aria-hidden="true">i</span>
              <div><strong>Sauvegardes centralisées</strong><span>Les sauvegardes et restaurations complètes se font depuis l’onglet <strong>Sauvegarde</strong> du portail BastCompta.</span></div>
            </div>

            <div class="settings-sections">
              <section class="settings-panel settings-company-panel">
                <div class="settings-panel-head"><div><h3>Identité de l’entreprise</h3><p>Coordonnées affichées sur vos documents commerciaux.</p></div></div>
                <div class="settings-company-layout">
                  <div class="settings-logo-card">
                    <span class="settings-logo-label">Logo</span>
                    <div class="settings-logo-preview ${data.company.logo ? 'has-logo' : ''}">
                      ${data.company.logo
      ? `<img src="${escapeAttr(data.company.logo)}" alt="Logo actuel de l’entreprise">`
      : `<div class="settings-logo-placeholder"><strong>${escapeHtml((data.company.name || 'Entreprise').slice(0, 2).toUpperCase())}</strong><span>Aucun logo</span></div>`}
                      <div class="settings-logo-actions no-print">
                        <label class="settings-logo-action settings-logo-replace" data-bast-iconified="1" title="${data.company.logo ? 'Remplacer le logo' : 'Ajouter un logo'}" aria-label="${data.company.logo ? 'Remplacer le logo' : 'Ajouter un logo'}">
                          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 14v5h14v-5"/></svg>
                          <input type="file" accept="image/*" onchange="handleLogoUpload(event)">
                        </label>
                        ${data.company.logo ? `<button type="button" class="settings-logo-action settings-logo-delete" data-bast-iconified="1" title="Supprimer le logo" aria-label="Supprimer le logo" onclick="removeLogo()"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="m18 7-1 13H7L6 7"/><path d="M10 11v5M14 11v5"/></svg></button>` : ''}
                      </div>
                    </div>
                    <span class="settings-logo-help">PNG ou JPG recommandé</span>
                  </div>
                  <div class="settings-fields-grid">
                    <div class="field settings-field-wide"><label>Nom de la société</label><input value="${escapeAttr(data.company.name)}" onchange="setField('company.name', this.value)"></div>
                    <div class="field settings-field-wide"><label>Adresse</label><input value="${escapeAttr(data.company.address)}" onchange="setField('company.address', this.value)"></div>
                    <div class="field"><label>Code postal / Ville</label><input value="${escapeAttr(data.company.city)}" onchange="setField('company.city', this.value)"></div>
                    <div class="field"><label>Téléphone</label><input value="${escapeAttr(data.company.phone)}" onchange="setField('company.phone', this.value)"></div>
                    <div class="field"><label>E-mail</label><input type="email" value="${escapeAttr(data.company.email)}" onchange="setField('company.email', this.value)"></div>
                    <div class="field"><label>Site web</label><input value="${escapeAttr(data.company.website)}" onchange="setField('company.website', this.value)"></div>
                  </div>
                </div>
              </section>

              <section class="settings-panel">
                <div class="settings-panel-head"><div><h3>Facturation et paiement</h3><p>Mentions légales et coordonnées bancaires reprises sur les documents.</p></div></div>
                <div class="settings-fields-grid settings-finance-grid">
                  <div class="field"><label>Numéro de TVA</label><input value="${escapeAttr(data.company.vat)}" onchange="setField('company.vat', this.value)"></div>
                  <div class="field"><label>IBAN</label><input value="${escapeAttr(data.company.iban)}" onchange="setField('company.iban', this.value)"></div>
                  <div class="field"><label>BIC</label><input value="${escapeAttr(data.company.bic)}" onchange="setField('company.bic', this.value)"></div>
                </div>
              </section>

              <section class="settings-panel">
                <div class="settings-panel-head"><div><h3>Expéditeur des e-mails</h3><p>Identité visible par vos clients lorsqu’ils reçoivent un document.</p></div><span class="mail-sender-status verified">✓ Prêt à envoyer</span></div>
                <div class="settings-email-grid">
                  <div class="field"><label>Nom affiché chez le destinataire</label><input value="${escapeAttr(data.mail?.sender?.name || data.company.name || '')}" onchange="updateMailSenderIdentity('name', this.value)" placeholder="Ex. Bast Aménagement"></div>
                  <div class="field"><label>Adresse de réponse (Reply-To)</label><input type="email" value="${escapeAttr(data.mail?.sender?.email || data.company.email || '')}" onchange="updateMailSenderIdentity('email', this.value)" placeholder="votre-adresse@gmail.com"><div class="muted-small">Les réponses de vos clients arriveront à cette adresse.</div></div>
                  <div class="field"><label>Copie (Cc) par défaut <span class="muted-small">— facultatif</span></label><input type="email" value="${escapeAttr(data.mail?.defaultCc || '')}" onchange="setField('mail.defaultCc', this.value)" placeholder="Aucune copie automatique"></div>
                  <div class="verified-sender-box">Expéditeur technique authentifié : <strong>documents@bast-amenagement.com</strong></div>
                </div>
              </section>

              <section class="settings-panel">
                <div class="settings-panel-head"><div><h3>Modèles de messages</h3><p>Textes proposés automatiquement lors de l’envoi d’un document.</p></div></div>
                <div class="settings-template-grid">
                  <article class="settings-template-card"><h4>Devis</h4><div class="field"><label>Objet</label><input value="${escapeAttr(data.mail.quoteSubject || '')}" onchange="setField('mail.quoteSubject', this.value)"></div><div class="field"><label>Message</label><textarea oninput="autoResize(this); data.mail.quoteBody=this.value" onchange="saveBusinessData('Paramètres email modifiés')">${escapeHtml(data.mail.quoteBody || '')}</textarea></div></article>
                  <article class="settings-template-card"><h4>Facture</h4><div class="field"><label>Objet</label><input value="${escapeAttr(data.mail.invoiceSubject || '')}" onchange="setField('mail.invoiceSubject', this.value)"></div><div class="field"><label>Message</label><textarea oninput="autoResize(this); data.mail.invoiceBody=this.value" onchange="saveBusinessData('Paramètres email modifiés')">${escapeHtml(data.mail.invoiceBody || '')}</textarea></div></article>
                  <article class="settings-template-card"><h4>Rappel</h4><div class="field"><label>Objet</label><input value="${escapeAttr(data.mail.reminderSubject || '')}" onchange="setField('mail.reminderSubject', this.value)"></div><div class="field"><label>Message</label><textarea oninput="autoResize(this); data.mail.reminderBody=this.value" onchange="saveBusinessData('Paramètres email modifiés')">${escapeHtml(data.mail.reminderBody || '')}</textarea></div></article>
                </div>
                <div class="settings-variable-list"><strong>Variables disponibles</strong><span>{clientName}</span><span>{clientEmail}</span><span>{documentNumber}</span><span>{companyName}</span><span>{totalHTVA}</span><span>{totalTVA}</span><span>{totalTTC}</span><span>{date}</span><span>{dueDate}</span><span>{validity}</span></div>
              </section>

              <section class="settings-panel">
                <div class="settings-panel-head"><div><h3>Conditions générales</h3><p>Texte ajouté aux documents lorsque les conditions sont affichées.</p></div></div>
                <div class="field"><textarea class="settings-conditions" oninput="autoResize(this); data.company.conditions=this.value" onchange="saveBusinessData('Conditions modifiées')">${escapeHtml(data.company.conditions || '')}</textarea></div>
              </section>
            </div>
          </div>
        </section>
      `;
}


// ================================
// Bibliothèque de tarifs
// ================================
let tarifSearchTerm = '';
let tarifCategoryFilter = 'Toutes';
let selectedTarifId = '';
let tarifPostDrawerOpen = false;
let tarifCategoryDrawerOpen = false;
let tarifOpenCategoryGroups = new Set();
let lastTarifAddClickAt = 0;


function saveTarifsData() {
  ensureTarifsData();
  try {
    // Sécurité anti-perte : chaque saisie dans Tarifs est marquée comme plus récente
    // que la dernière version Cloudflare. Sans cela, le rafraîchissement automatique au
    // retour sur l'onglet pouvait recharger l'ancien fichier Cloudflare et effacer la saisie.
    data.tarifs.updatedAt = Date.now();
    tarifsLastLocalEditAt = data.tarifs.updatedAt;
    tarifsLocalDirty = true;

    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    try {
      window.dispatchEvent(new CustomEvent('BASTCOMPTA_TARIFS_CHANGED', {
        detail: { source: 'devis-facture', tarifs: data.tarifs, updatedAt: new Date().toISOString() }
      }));
    } catch { }
  } catch (error) {
    console.error('Sauvegarde tarifs impossible.', error);
  }
}

function makeTarifId() {
  return 'tarif_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function emptyTarifItem() {
  return {
    id: makeTarifId(),
    poste: '',
    categorie: '',
    mesure: '',
    prix: '',
    tva: '21',
    tags: '',
    remarque: '',
    prixSimple: '',
    prixMoyen: '',
    prixDifficile: '',
    historique: '',
    composants: []
  };
}

function emptyTarifComponent() {
  return { nom: '', unite: '', quantite: '', prixUnitaire: '' };
}


function normalizeTarifText(value) {
  return BastTariffsModel.normalizeText(value);
}

function tarifNumber(value) {
  return BastTariffsModel.number(value);
}

function cleanTarifCategories(list) {
  return BastTariffsModel.uniqueNames(list);
}

function getTarifCategories() {
  ensureTarifsData();
  return BastTariffsModel.categories(data.tarifs);
}

function tarifComponentTotal(component) {
  return BastTariffsModel.componentTotal(component);
}

function tarifTotalCost(tarif) {
  return BastTariffsModel.totalCost(tarif);
}

function getSelectedTarifIndex() {
  ensureTarifsData();
  return data.tarifs.items.findIndex(t => t.id === selectedTarifId);
}

function getSelectedTarif() {
  const index = getSelectedTarifIndex();
  return index >= 0 ? data.tarifs.items[index] : null;
}


function getFilteredTarifs() {
  ensureTarifsData();
  return BastTariffsModel.filter(data.tarifs.items, tarifSearchTerm, tarifCategoryFilter);
}

function renderTarifCategoryOptions(selected = '') {
  return BastTariffsUi.selectOptions(getTarifCategories(), selected);
}

function getTarifGroupKey(category) {
  return BastTariffsModel.groupKey(category);
}

function rememberTarifCategoryGroupState(key, isOpen) {
  if (!key) return;
  if (!(tarifOpenCategoryGroups instanceof Set)) {
    tarifOpenCategoryGroups = new Set();
  }
  if (isOpen) {
    tarifOpenCategoryGroups.add(key);
  } else {
    tarifOpenCategoryGroups.delete(key);
  }
}

function renderTarifActionMenu(items = []) {
  return BastTariffsUi.actionMenu(items);
}





function updateTarifSearch(value) {
  tarifSearchTerm = value || '';
  refreshTarifSearchResults();
}

function refreshTarifSearchResults() {
  const wrap = document.getElementById('tarifSearchResultsWrap');
  if (wrap) {
    wrap.innerHTML = renderTarifSearchResults();
  }
}


function renderTarifComponents(tarif) {
  if (!tarif.composants.length) {
    return '<tr><td colspan="6" class="tarifs-empty-row">Aucun composant. Clique sur « Ajouter un composant ».</td></tr>';
  }
  return tarif.composants.map((component, componentIndex) => `
    <tr>
      <td><input value="${escapeHtml(component.nom)}" oninput="updateTarifComponent(${componentIndex}, 'nom', this.value)" placeholder="Bloc, sable, ciment..."></td>
      <td><input value="${escapeHtml(component.unite)}" oninput="updateTarifComponent(${componentIndex}, 'unite', this.value)" placeholder="pièce, m³, sac..."></td>
      <td><input value="${escapeHtml(component.quantite)}" oninput="updateTarifComponent(${componentIndex}, 'quantite', this.value)" inputmode="decimal"></td>
      <td><input value="${escapeHtml(component.prixUnitaire)}" oninput="updateTarifComponent(${componentIndex}, 'prixUnitaire', this.value)" inputmode="decimal"></td>
      <td>${money(tarifComponentTotal(component))}</td>
      <td class="no-print">${renderTarifActionMenu([
    { label: 'Supprimer', action: `deleteTarifComponent(${componentIndex})`, danger: true }
  ])}</td>
    </tr>
  `).join('');
}



function ensureTarifsV2Styles() {
  if (document.getElementById('tarifs-v2-inline-style')) return;
  const style = document.createElement('style');
  style.id = 'tarifs-v2-inline-style';
  style.textContent = `
    .tarif-category-group {
      border: 1px solid var(--line, #d1d5db);
      border-radius: 12px;
      background: #fff;
      overflow: hidden;
      margin-bottom: 8px;
    }
    .tarif-category-group > summary {
      cursor: pointer;
      padding: 10px 12px;
      font-weight: 900;
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: #f8fafc;
      color: var(--ink, #111827);
      list-style: none;
    }
    .tarif-category-group > summary::-webkit-details-marker { display: none; }
    .tarif-category-group > summary::before {
      content: '▶';
      margin-right: 8px;
      font-size: 11px;
      color: var(--muted, #6b7280);
    }
    .tarif-category-group[open] > summary::before { content: '▼'; }
    .tarif-category-count {
      display: inline-flex;
      min-width: 24px;
      height: 24px;
      align-items: center;
      justify-content: center;
      border-radius: 999px;
      background: #eef2ff;
      color: var(--primary, #1d4ed8);
      font-size: 12px;
      font-weight: 900;
      margin-left: auto;
    }
    .tarif-category-items {
      display: grid;
      gap: 8px;
      padding: 8px;
      border-top: 1px solid var(--line, #d1d5db);
    }
  `;
  document.head.appendChild(style);
}

function renderTarifs() {
  ensureTarifsV2Styles();
  ensureTarifsData();
  const cats = getTarifCategories();
  if (tarifCategoryFilter !== 'Toutes' && !cats.includes(tarifCategoryFilter)) tarifCategoryFilter = 'Toutes';
  return `
    <section class="page ${activePage === 'tarifs' ? 'active' : ''}" id="page-tarifs">
      <div class="toolbar no-print">
        <div class="toolbar-meta">
          <div class="toolbar-title">Tarifs</div>
          <div class="toolbar-subtitle">Bibliothèque personnelle de postes, prix et détails de composants.</div>
        </div>
        <div class="toolbar-actions">
          <button type="button" onclick="exportTarifsJson()">Exporter JSON</button>
          <label class="file-label">Importer JSON<input type="file" accept="application/json" onchange="importTarifsJson(event)"></label>
        </div>
      </div>
      <div class="tarifs-layout">
        <aside class="tarifs-side no-print">
          <details class="tarifs-drawer" ${tarifPostDrawerOpen ? 'open' : ''} ontoggle="tarifPostDrawerOpen=this.open">
            <summary>Postes</summary>
            <div class="tarifs-drawer-content">
              <button type="button" class="primary full" onclick="addTarifPost()">+ Créer un poste</button>
              <div class="tarifs-post-list">${renderTarifPostList()}</div>
            </div>
          </details>
          <details class="tarifs-drawer" ${tarifCategoryDrawerOpen ? 'open' : ''} ontoggle="tarifCategoryDrawerOpen=this.open">
            <summary>Catégories</summary>
            <div class="tarifs-drawer-content">
              <div class="tarif-category-add">
                <input id="newTarifCategoryInput" type="text" placeholder="Nouvelle catégorie...">
                <button type="button" onclick="addTarifCategoryFromInput()">Ajouter</button>
              </div>
              <div>${renderManagedTarifCategories()}</div>
              <p class="tarifs-muted">Tu peux gérer tes catégories ici. Supprimer une catégorie ne supprime aucun poste.</p>
            </div>
          </details>
        </aside>
        <section class="tarifs-main">
          <div class="tarifs-search no-print">
            <div><label>Rechercher un poste</label><input id="tarifSearchInput" type="search" value="${escapeHtml(tarifSearchTerm)}" oninput="updateTarifSearch(this.value)" placeholder="Recherche"></div>
            <div><label>Filtrer par catégorie</label><select onchange="tarifCategoryFilter=this.value; refreshTarifSearchResults(); render()"><option value="Toutes">Toutes les catégories</option>${renderTarifCategoryOptions(tarifCategoryFilter)}</select></div>
          </div>
          <div id="tarifSearchResultsWrap">${renderTarifSearchResults()}</div>
          ${renderTarifEditor()}
        </section>
      </div>
      <datalist id="tarifsCategoriesList">${cats.map(c => `<option value="${escapeHtml(c)}"></option>`).join('')}</datalist>
    </section>
  `;
}

function addTarifPost() {
  notifyPortalBusinessChange('Poste tarifaire ajouté');
  ensureTarifsData();
  const item = emptyTarifItem();
  data.tarifs.items.unshift(item);
  selectedTarifId = item.id;
  tarifPostDrawerOpen = true;
  saveTarifsData();
  render();
  setTimeout(() => {
    const input = document.getElementById('tarifPosteNameInput');
    if (input) {
      input.focus();
      input.select();
    }
  }, 0);
}

function selectTarifPost(id) {
  selectedTarifId = id;
  render();
}

function deleteTarifPost(id) {
  ensureTarifsData();
  const index = data.tarifs.items.findIndex(t => t.id === id);
  if (index < 0 || !confirm('Supprimer ce poste ?')) return;
  notifyPortalBusinessChange('Poste tarifaire supprimé');
  data.tarifs.items.splice(index, 1);
  if (selectedTarifId === id) selectedTarifId = '';
  saveTarifsData();
  render();
}



function addTarifComponent() {
  const tarif = getSelectedTarif();
  if (!tarif) return;
  notifyPortalBusinessChange('Composant tarifaire ajouté');
  tarif.composants.push(emptyTarifComponent());
  saveTarifsData();
  render();
}

function updateTarifComponent(componentIndex, field, value) {
  const tarif = getSelectedTarif();
  if (!tarif || !tarif.composants[componentIndex]) return;
  notifyPortalBusinessChange('Composant tarifaire modifié');
  tarif.composants[componentIndex][field] = value;
  saveTarifsData();
}

function deleteTarifComponent(componentIndex) {
  const tarif = getSelectedTarif();
  if (!tarif || !tarif.composants[componentIndex]) return;
  notifyPortalBusinessChange('Composant tarifaire supprimé');
  tarif.composants.splice(componentIndex, 1);
  saveTarifsData();
  render();
}

function addTarifCategoryFromInput() {
  const input = document.getElementById('newTarifCategoryInput');
  const value = String(input?.value || '').trim();
  if (!value) return;
  ensureTarifsData();
  if (getTarifCategories().some(c => normalizeTarifText(c) === normalizeTarifText(value))) {
    alert('Cette catégorie existe déjà.');
    return;
  }
  notifyPortalBusinessChange('Catégorie tarifaire ajoutée');
  data.tarifs.categories.push(value);
  data.tarifs.categories = cleanTarifCategories(data.tarifs.categories);
  tarifCategoryDrawerOpen = true;
  if (input) input.value = '';
  saveTarifsData();
  render();
}

function deleteTarifCategory(name) {
  if (!confirm('Supprimer cette catégorie de la liste ? Les postes existants ne seront pas modifiés.')) return;
  notifyPortalBusinessChange('Catégorie tarifaire supprimée');
  ensureTarifsData();
  data.tarifs.categories = data.tarifs.categories.filter(c => c !== name);
  saveTarifsData();
  render();
}


function closeTarifModal() {
  BastTariffsUi.closeModal();
}

function openTarifModal(options) {
  BastTariffsUi.openModal(options);
}

function renameTarifPost(id) {
  ensureTarifsData();
  const tarif = data.tarifs.items.find(item => item.id === id);
  if (!tarif) return;
  openTarifModal({
    title: 'Renommer le poste', label: 'Nouveau nom', value: tarif.poste || '',
    onConfirm: value => {
      tarif.poste = value;
      notifyPortalBusinessChange('Poste tarifaire renommé');
      saveTarifsData(); render();
    }
  });
}

function renameTarifCategory(name) {
  ensureTarifsData();
  openTarifModal({
    title: 'Renommer la catégorie', label: 'Nouveau nom', value: name,
    onConfirm: value => {
      if (normalizeTarifText(value) !== normalizeTarifText(name) && getTarifCategories().some(c => normalizeTarifText(c) === normalizeTarifText(value))) {
        alert('Cette catégorie existe déjà.'); return false;
      }
      data.tarifs.categories = cleanTarifCategories(data.tarifs.categories.map(c => c === name ? value : c));
      data.tarifs.items.forEach(item => { if (item.categorie === name) item.categorie = value; });
      if (tarifCategoryFilter === name) tarifCategoryFilter = value;
      tarifOpenCategoryGroups.delete(getTarifGroupKey(name));
      tarifOpenCategoryGroups.add(getTarifGroupKey(value));
      notifyPortalBusinessChange('Catégorie tarifaire renommée');
      saveTarifsData(); render();
    }
  });
}



function startTarifPostDrag(event, id) {
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', id);
  event.currentTarget.classList.add('is-dragging');
}
function endTarifPostDrag(event) {
  event.currentTarget.classList.remove('is-dragging');
  document.querySelectorAll('.tarif-category-dropzone.drag-over').forEach(el => el.classList.remove('drag-over'));
}
function handleTarifDragOver(event) {
  event.preventDefault(); event.dataTransfer.dropEffect = 'move';
  event.currentTarget.classList.add('drag-over');
}
function handleTarifDragLeave(event) { event.currentTarget.classList.remove('drag-over'); }
function dropTarifPostInCategory(event, category) {
  event.preventDefault(); event.stopPropagation();
  event.currentTarget.classList.remove('drag-over');
  const id = event.dataTransfer.getData('text/plain');
  if (id) moveTarifPostToCategory(id, category || '__NONE__');
}

function convertTarifPostToCategory(id) {
  ensureTarifsData();
  const index = data.tarifs.items.findIndex(item => item.id === id);
  if (index < 0) return;
  const tarif = data.tarifs.items[index];
  const name = String(tarif.poste || '').trim();
  if (!name) return alert('Donne d’abord un nom à ce poste.');
  if (!confirm(`Convertir « ${name} » en catégorie ? La fiche du poste sera supprimée.`)) return;
  if (!getTarifCategories().some(c => normalizeTarifText(c) === normalizeTarifText(name))) data.tarifs.categories.push(name);
  data.tarifs.categories = cleanTarifCategories(data.tarifs.categories);
  data.tarifs.items.splice(index, 1);
  if (selectedTarifId === id) selectedTarifId = '';
  notifyPortalBusinessChange('Poste converti en catégorie');
  saveTarifsData(); render();
}

function convertTarifCategoryToPost(name) {
  ensureTarifsData();
  const used = data.tarifs.items.some(item => item.categorie === name);
  if (used) return alert('Cette catégorie contient encore des postes. Déplace-les avant de la convertir.');
  if (!confirm(`Convertir la catégorie « ${name} » en poste ?`)) return;
  const item = emptyTarifItem();
  item.poste = name;
  data.tarifs.items.unshift(item);
  data.tarifs.categories = data.tarifs.categories.filter(c => c !== name);
  selectedTarifId = item.id;
  tarifPostDrawerOpen = true;
  notifyPortalBusinessChange('Catégorie convertie en poste');
  saveTarifsData(); render();
}

function duplicateTarifPostById(id) {
  ensureTarifsData();
  const index = data.tarifs.items.findIndex(t => t.id === id);
  if (index < 0) return;
  notifyPortalBusinessChange('Poste tarifaire dupliqué');
  const source = data.tarifs.items[index];
  const copy = Object.assign({}, source, {
    id: makeTarifId(),
    poste: (source.poste || 'Poste sans nom') + ' - copie',
    composants: (source.composants || []).map(c => Object.assign({}, c))
  });
  data.tarifs.items.splice(index + 1, 0, copy);
  selectedTarifId = copy.id;
  saveTarifsData();
  render();
}

function duplicateTarifPost() {
  const tarif = getSelectedTarif();
  if (tarif) duplicateTarifPostById(tarif.id);
}

function addTarifToDocument(docKey) {
  const now = Date.now();
  if (now - lastTarifAddClickAt < 800) return;
  lastTarifAddClickAt = now;

  const tarif = getSelectedTarif();
  if (!tarif) return;

  const targetKey = docKey === 'invoice' ? 'invoice' : 'quote';
  if (!data[targetKey]) return;

  notifyPortalBusinessChange('Tarif ajouté au document');
  if (!Array.isArray(data[targetKey].lines)) {
    data[targetKey].lines = [];
  }

  const line = {
    id: 'line_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
    tarifId: tarif.id || '',
    description: tarif.poste || '',
    designation: tarif.poste || '',
    libelle: tarif.poste || '',
    qty: 1,
    quantite: 1,
    unit: tarif.mesure || '',
    unite: tarif.mesure || '',
    unitPrice: tarifNumber(tarif.prix),
    prixUnitaire: tarifNumber(tarif.prix),
    priceHtva: tarifNumber(tarif.prix),
    costPrice: tarifTotalCost(tarif),
    coutRevient: tarifTotalCost(tarif),
    discount: 0,
    remise: 0,
    vatRate: tarifNumber(tarif.tva || 21) || 21,
    tva: tarifNumber(tarif.tva || 21) || 21,
    source: 'tarifs'
  };

  data[targetKey].lines.push(line);
  data.lastAddedFromTarifs = { docKey: targetKey, line, at: new Date().toISOString() };

  saveData(false);
  activePage = targetKey;

  // Important : dans cette page, le module Tarifs est déjà intégré à la Gestion commerciale.
  // On ne renvoie donc pas le même ajout par postMessage au parent, sinon le message
  // peut être réécouté et la ligne est ajoutée une seconde fois.
  render();

  setTimeout(() => {
    const page = document.getElementById('page-' + targetKey);
    if (page) page.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, 50);
}

function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text);
    return;
  }
  const input = document.createElement('textarea');
  input.value = text;
  document.body.appendChild(input);
  input.select();
  document.execCommand('copy');
  input.remove();
}

function exportTarifsJson() {
  ensureTarifsData();
  BastFileUtils.downloadJson(data.tarifs, 'tarifs.json');
}

async function importTarifsJson(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
      const imported = await BastFileUtils.parseJsonFile(file);
      ensureTarifsData();
      if (Array.isArray(imported)) {
        data.tarifs.items = imported.map(normalizeTarifItem);
      } else if (imported && Array.isArray(imported.items)) {
        data.tarifs.items = imported.items.map(normalizeTarifItem);
        data.tarifs.categories = cleanTarifCategories(imported.categories || []);
      } else if (imported && Array.isArray(imported.tarifs)) {
        data.tarifs.items = imported.tarifs.map(normalizeTarifItem);
        data.tarifs.categories = cleanTarifCategories(imported.categories || []);
      } else {
        throw new Error('Format incorrect');
      }
      selectedTarifId = '';
      saveTarifsData();
      render();
  } catch (error) {
    alert('Le fichier JSON n’est pas valide.');
  } finally {
    event.target.value = '';
  }
}


function receiveTarifLineFromExternalModule(detail = {}) {
  const targetKey = detail.docKey === 'invoice' ? 'invoice' : 'quote';
  const line = detail.line || {};
  if (!data[targetKey]) return false;
  if (!Array.isArray(data[targetKey].lines)) data[targetKey].lines = [];
  data[targetKey].lines.push({
    id: line.id || ('line_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7)),
    tarifId: line.tarifId || detail.tarifId || '',
    description: line.description || line.designation || line.libelle || '',
    designation: line.designation || line.description || line.libelle || '',
    libelle: line.libelle || line.description || line.designation || '',
    qty: line.qty || line.quantite || 1,
    quantite: line.quantite || line.qty || 1,
    unit: line.unit || line.unite || '',
    unite: line.unite || line.unit || '',
    unitPrice: tarifNumber(line.unitPrice ?? line.prixUnitaire ?? line.priceHtva),
    prixUnitaire: tarifNumber(line.prixUnitaire ?? line.unitPrice ?? line.priceHtva),
    priceHtva: tarifNumber(line.priceHtva ?? line.unitPrice ?? line.prixUnitaire),
    costPrice: tarifNumber(line.costPrice ?? line.coutRevient),
    coutRevient: tarifNumber(line.coutRevient ?? line.costPrice),
    discount: tarifNumber(line.discount ?? line.remise),
    remise: tarifNumber(line.remise ?? line.discount),
    vatRate: tarifNumber(line.vatRate ?? line.tva) || 21,
    tva: tarifNumber(line.tva ?? line.vatRate) || 21,
    source: 'tarifs'
  });
  data.lastAddedFromTarifs = { docKey: targetKey, line: data[targetKey].lines[data[targetKey].lines.length - 1], at: new Date().toISOString() };
  saveData(false);
  activePage = targetKey;
  render();
  return true;
}

window.addEventListener('message', event => {
  if (event.origin !== window.location.origin) return;
  if (event.source === window) return;
  if (event.data?.type === 'BASTCOMPTA_TARIF_ADDED_TO_DOCUMENT') {
    receiveTarifLineFromExternalModule(event.data);
  }
});

// Fonctions Tarifs exposées volontairement : les boutons HTML inline de cette page doivent fonctionner,
// même si le fichier est chargé comme module ou depuis un iframe.
Object.assign(window, {
  addTarifPost,
  selectTarifPost,
  deleteTarifPost,
  updateTarifField,
  addTarifComponent,
  updateTarifComponent,
  deleteTarifComponent,
  addTarifCategoryFromInput,
  deleteTarifCategory,
  renameTarifPost,
  renameTarifCategory,
  openMoveTarifPost,
  moveTarifPostToCategory,
  startTarifPostDrag,
  endTarifPostDrag,
  handleTarifDragOver,
  handleTarifDragLeave,
  dropTarifPostInCategory,
  convertTarifPostToCategory,
  convertTarifCategoryToPost,
  closeTarifModal,
  duplicateTarifPost,
  addTarifToDocument,
  exportTarifsJson,
  importTarifsJson,
  updateTarifSearch,
  refreshTarifSearchResults,
  rememberTarifCategoryGroupState,
  receiveTarifLineFromExternalModule,
  updateMailSenderIdentity,
  viewSentMailItem,
  deleteSentMailItem,
  clearSentMailHistory
});



document.addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target?.id === 'newTarifCategoryInput') {
    event.preventDefault();
    addTarifCategoryFromInput();
  }
});

function renderPages() {
  const wrap = document.getElementById('pages');
  const restoreInput = window.BastInputFocus?.capture(wrap);
  wrap.innerHTML = `
    ${renderQuote()}
    ${renderInvoice()}
    ${renderTarifs()}
    ${renderReminder()}
    ${renderSentMails()}
    ${renderCommunication()}
    ${renderPeppol()}
    ${renderCRM()}
    ${renderSettings()}
    ${renderEmailDatalist()}
  `;
  restoreInput?.();
}

function renderInvoiceFirst() {
  syncCommunicationFromInvoice(false);
  renderTabs();

  const wrap = document.getElementById('pages');
  if (!wrap) return;

  wrap.innerHTML = `
    ${renderInvoice()}
    ${renderEmailDatalist()}
  `;

  requestAnimationFrame(() => {
    wrap.querySelectorAll('textarea').forEach(autoResize);
    hydrateBastDocumentPhotos().catch(console.warn);
  });
}

function render() {
  syncCommunicationFromInvoice(false);
  renderTabs();
  renderPages();

  setTimeout(() => {
    document.querySelectorAll('textarea').forEach(autoResize);
    hydrateBastDocumentPhotos().catch(console.warn);
  }, 0);
}

document.addEventListener('click', (event) => {
  const photoButton = event.target.closest('[data-doc-photo-file]');
  if (photoButton) {
    event.preventDefault();
    openBastDocumentPhoto(photoButton.dataset.docPhotoFile);
    return;
  }
  if (!event.target.closest('[data-menu-root]')) {
    closeToolbarMenus();
  }

  const loadBtn = event.target.closest('[data-drive-load-id]');
  if (loadBtn) {
    event.preventDefault();
    loadDriveJsonFileById(loadBtn.dataset.driveLoadId);
    return;
  }

  const downloadBtn = event.target.closest('[data-drive-download-id]');
  if (downloadBtn) {
    event.preventDefault();
    downloadDriveFileById(downloadBtn.dataset.driveDownloadId);
    return;
  }

  const deleteBtn = event.target.closest('[data-drive-delete-id]');
  if (deleteBtn) {
    event.preventDefault();
    deleteDriveFileById(deleteBtn.dataset.driveDeleteId);
  }
});


// Exposition explicite des fonctions utilisées par les boutons du CRM / Suivi client.
// Cela évite que les boutons "Charger" ne fassent rien selon le contexte de chargement du script.
window.loadDriveJsonFileById = loadDriveJsonFileById;
window.downloadDriveFileById = downloadDriveFileById;
window.deleteDriveFileById = deleteDriveFileById;
window.selectDriveFileForImport = selectDriveFileForImport;
window.toggleDriveFileSelection = toggleDriveFileSelection;
window.loadDriveFiles = loadDriveFiles;

// API appelée par index.html pour générer les PDF dans la sauvegarde ZIP
let bastComptaBackupPdfState = null;

function cloneForBackup(value) {
  try {
    return structuredClone(value);
  } catch (error) {
    return JSON.parse(JSON.stringify(value || null));
  }
}

function getBackupControlText(control) {
  if (!control) return '';
  const tag = String(control.tagName || '').toLowerCase();
  if (tag === 'select') {
    const selected = control.options && control.selectedIndex >= 0 ? control.options[control.selectedIndex] : null;
    return selected ? selected.textContent.trim() : String(control.value || '').trim();
  }
  return String(control.value || '').trim();
}

function materializeBackupPdfControls(docKey) {
  const page = document.querySelector(`.page[data-page="${docKey}"].active`);
  if (!page) return;

  page.querySelectorAll('input:not(.no-print), textarea:not(.no-print), select:not(.no-print)').forEach(control => {
    if (control.closest('.no-print')) return;
    const tag = String(control.tagName || '').toLowerCase();
    const value = getBackupControlText(control);
    const replacement = document.createElement(tag === 'textarea' ? 'div' : 'span');
    replacement.className = 'backup-pdf-value';
    replacement.textContent = value || ' ';
    control.replaceWith(replacement);
  });
}

async function prepareBastComptaDocumentForBackupPdf(payload, docKey) {
  if (!['quote', 'invoice', 'reminder'].includes(docKey)) return false;

  if (!bastComptaBackupPdfState) {
    bastComptaBackupPdfState = {
      data: cloneForBackup(data),
      activePage
    };
  }

  data = mergeDeep(structuredClone(defaultData), cloneForBackup(payload || {}));
  activePage = docKey;
  render();

  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  document.body.classList.add('backup-pdf-capture');

  document.querySelectorAll('textarea').forEach(textarea => {
    try { autoResize(textarea); } catch { }
  });

  materializeBackupPdfControls(docKey);

  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  return true;
}

async function restoreBastComptaAfterBackupPdf() {
  if (!bastComptaBackupPdfState) return true;

  document.body.classList.remove('backup-pdf-capture');
  data = cloneForBackup(bastComptaBackupPdfState.data);
  activePage = bastComptaBackupPdfState.activePage || 'quote';
  bastComptaBackupPdfState = null;
  render();

  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  return true;
}

window.prepareBastComptaDocumentForBackupPdf = prepareBastComptaDocumentForBackupPdf;
window.restoreBastComptaAfterBackupPdf = restoreBastComptaAfterBackupPdf;


async function saveFromPortalGlobal(options = {}) {
  const interceptedAlerts = [];
  const originalAlert = window.alert;
  if (options?.silent) {
    window.alert = message => {
      interceptedAlerts.push(String(message || ''));
      console.info('Alerte Gestion commerciale interceptée pendant la sauvegarde globale:', message);
    };
  }

  try {
    syncCommunicationFromInvoice(false);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));

    const chantierLinked = await syncAllDocumentsToChantiers(false);
    let driveSyncSaved = false;
    let exportedDocuments = [];
    let driveError = '';
    let exportError = '';

    if (googleAccessToken) {
      try {
        driveSyncSaved = await saveSyncToDrive(false);
      } catch (error) {
        driveError = error?.message || String(error);
        console.error('Sauvegarde Cloudflare Gestion commerciale impossible.', error);
      }

      try {
        exportedDocuments = await exportAvailableDocumentsToDrive(false);
      } catch (error) {
        exportError = error?.message || String(error);
        console.error('Export documents Cloudflare impossible.', error);
      }
    }

    render();
    return {
      ok: true,
      module: 'devis-facture',
      local: true,
      drive: !!googleAccessToken && driveSyncSaved,
      driveSyncSaved,
      chantierLinked,
      exportedDocuments,
      exportedDocumentsCount: exportedDocuments.length,
      alertsIntercepted: interceptedAlerts.length,
      warnings: [driveError && `Cloudflare sync: ${driveError}`, exportError && `Export documents: ${exportError}`].filter(Boolean)
    };
  } finally {
    if (options?.silent) window.alert = originalAlert;
  }
}

function getDevisFactureChangeSnapshot() {
  // La communication structurée est recalculée automatiquement lors des sauvegardes.
  // Elle ne doit donc pas maintenir artificiellement l'état « modifié ».
  const snapshot = structuredClone(data);
  delete snapshot.communication;
  delete snapshot.lastAddedFromTarifs;
  if (snapshot.tarifs && typeof snapshot.tarifs === 'object') {
    delete snapshot.tarifs.updatedAt;
  }
  return snapshot;
}

window.BastComptaModule = {
  name: 'Gestion commerciale',
  save: saveFromPortalGlobal,
  saveData,
  getChangeSnapshot: getDevisFactureChangeSnapshot,
  getStatus: () => ({ ready: true, module: 'devis-facture' })
};

function applyOpenDocumentParamsFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const pageKey = params.get('open') || params.get('docKey') || '';

  if (pageKey && pageDefs.some(page => page.key === pageKey) && canAccessDevisPage(pageKey)) {
    activePage = pageKey;
  }

  data = loadData();
}



// ================================
// Tarifs V3 : catégories + sous-catégories
// ================================
function encodeTarifArg(value) {
  return encodeURIComponent(String(value || '')).replace(/'/g, '%27');
}
function decodeTarifArg(value) {
  try { return decodeURIComponent(String(value || '')); } catch { return String(value || ''); }
}
function cleanTarifSubcategories(list) {
  return BastTariffsModel.normalizeSubcategories(list);
}
function ensureTarifsData() {
  data.tarifs = BastTariffsModel.normalizeLibrary(data.tarifs, makeTarifId);
}
function normalizeTarifItem(item = {}) {
  return BastTariffsModel.normalizeItem(item, makeTarifId);
}
function getTarifSubcategories(parent = '') {
  ensureTarifsData();
  return BastTariffsModel.subcategories(data.tarifs, parent);
}
function tarifSubcategoryExists(parent, name) {
  ensureTarifsData();
  return BastTariffsModel.subcategoryExists(data.tarifs, parent, name);
}
function tarifSearchableText(tarif) {
  return BastTariffsModel.searchableText(tarif);
}
function getTarifPathLabel(tarif) {
  return BastTariffsModel.pathLabel(tarif);
}
function getTarifSubGroupKey(category, subcategory) {
  return BastTariffsModel.groupKey(category, subcategory);
}
function renderTarifSubcategoryOptions(parent, selected = '') {
  const rows = getTarifSubcategories(parent);
  return BastTariffsUi.selectOptions([{ value: '', label: 'Sans sous-catégorie' }, ...rows.map(item => ({ value: item.name, label: item.name }))], selected);
}
function updateTarifSubcategorySelect(category, selected = '') {
  const select = document.getElementById('tarifSubcategorySelect');
  if (!select) return;
  select.innerHTML = renderTarifSubcategoryOptions(category, selected);
  if (selected && !tarifSubcategoryExists(category, selected)) select.value = '';
}
function renderTarifPostRow(t) {
  return `<div class="tarif-post-row ${t.id === selectedTarifId ? 'active' : ''}" draggable="true" ondragstart="startTarifPostDrag(event, '${escapeHtml(t.id)}')" ondragend="endTarifPostDrag(event)" data-tarif-id="${escapeHtml(t.id)}">
    <button type="button" class="tarif-post-open" onclick="selectTarifPost('${escapeHtml(t.id)}')">${escapeHtml(t.poste || 'Poste sans nom')}</button>
    ${renderTarifActionMenu([
    { label: 'Renommer', action: `renameTarifPost('${escapeHtml(t.id)}')` },
    { label: 'Déplacer', action: `openMoveTarifPost('${escapeHtml(t.id)}')` },
    { label: 'Copier', action: `duplicateTarifPostById('${escapeHtml(t.id)}')` },
    { label: 'Convertir en catégorie', action: `convertTarifPostToCategory('${escapeHtml(t.id)}')` },
    { separator: true }, { label: 'Supprimer', action: `deleteTarifPost('${escapeHtml(t.id)}')`, danger: true }
  ])}
  </div>`;
}
function renderTarifPostList() {
  ensureTarifsData();
  if (!data.tarifs.items.length) return '<p class="tarifs-muted">Aucun poste.</p>';
  const categoryMap = new Map();
  data.tarifs.items.forEach(t => {
    const cat = String(t.categorie || '').trim() || 'Sans catégorie';
    if (!categoryMap.has(cat)) categoryMap.set(cat, new Map());
    const sub = String(t.sousCategorie || '').trim() || 'Sans sous-catégorie';
    if (!categoryMap.get(cat).has(sub)) categoryMap.get(cat).set(sub, []);
    categoryMap.get(cat).get(sub).push(t);
  });
  return Array.from(categoryMap.entries()).sort((a, b) => a[0].localeCompare(b[0], 'fr')).map(([cat, subMap]) => {
    const catRaw = cat === 'Sans catégorie' ? '' : cat;
    const count = Array.from(subMap.values()).reduce((n, rows) => n + rows.length, 0);
    const catKey = getTarifGroupKey(cat);
    return `<details class="tarif-category-group" ${tarifOpenCategoryGroups.has(catKey) ? 'open' : ''} ontoggle="rememberTarifCategoryGroupState('${escapeHtml(catKey)}', this.open)">
      <summary class="tarif-category-dropzone" ondragover="handleTarifDragOver(event)" ondragleave="handleTarifDragLeave(event)" ondrop="dropTarifPostInPath(event, '${encodeTarifArg(catRaw)}', '')"><span>${escapeHtml(cat)}</span><span class="tarif-category-count">${count}</span></summary>
      <div class="tarif-subcategory-list">${Array.from(subMap.entries()).sort((a, b) => { if (a[0] === 'Sans sous-catégorie') return 1; if (b[0] === 'Sans sous-catégorie') return -1; return a[0].localeCompare(b[0], 'fr') }).map(([sub, rows]) => {
      rows.sort((a, b) => String(a.poste || '').localeCompare(String(b.poste || ''), 'fr'));
      const subRaw = sub === 'Sans sous-catégorie' ? '' : sub;
      const subKey = getTarifSubGroupKey(cat, sub);
      return `<details class="tarif-subcategory-group" ${tarifOpenCategoryGroups.has(subKey) ? 'open' : ''} ontoggle="rememberTarifCategoryGroupState('${escapeHtml(subKey)}', this.open)">
          <summary class="tarif-subcategory-dropzone" ondragover="handleTarifDragOver(event)" ondragleave="handleTarifDragLeave(event)" ondrop="dropTarifPostInPath(event, '${encodeTarifArg(catRaw)}', '${encodeTarifArg(subRaw)}')"><span>${escapeHtml(sub)}</span><span class="tarif-category-count">${rows.length}</span></summary>
          <div class="tarif-category-items">${rows.map(renderTarifPostRow).join('')}</div>
        </details>`;
    }).join('')}</div>
    </details>`;
  }).join('');
}
function renderManagedTarifCategories() {
  ensureTarifsData();
  if (!data.tarifs.categories.length) return '<p class="tarifs-muted">Aucune catégorie.</p>';
  return data.tarifs.categories.slice().sort((a, b) => a.localeCompare(b, 'fr')).map(c => {
    const subs = getTarifSubcategories(c);
    return `<div class="tarif-managed-category">
      <div class="tarif-category-row tarif-category-dropzone" ondragover="handleTarifDragOver(event)" ondragleave="handleTarifDragLeave(event)" ondrop="dropTarifPostInPath(event, '${encodeTarifArg(c)}', '')">
        <strong>${escapeHtml(c)}</strong>
        ${renderTarifActionMenu([
      { label: 'Ajouter une sous-catégorie', action: `addTarifSubcategory('${encodeTarifArg(c)}')` },
      { label: 'Renommer', action: `renameTarifCategory('${escapeHtml(c)}')` },
      { label: 'Convertir en poste', action: `convertTarifCategoryToPost('${escapeHtml(c)}')` },
      { separator: true }, { label: 'Supprimer', action: `deleteTarifCategory('${escapeHtml(c)}')`, danger: true }
    ])}
      </div>
      <div class="tarif-managed-subcategories">${subs.length ? subs.map(s => `<div class="tarif-subcategory-row tarif-subcategory-dropzone" ondragover="handleTarifDragOver(event)" ondragleave="handleTarifDragLeave(event)" ondrop="dropTarifPostInPath(event, '${encodeTarifArg(c)}', '${encodeTarifArg(s.name)}')">
        <span>${escapeHtml(s.name)}</span>
        ${renderTarifActionMenu([
      { label: 'Renommer', action: `renameTarifSubcategory('${encodeTarifArg(c)}','${encodeTarifArg(s.name)}')` },
      { label: 'Déplacer', action: `moveTarifSubcategoryDialog('${encodeTarifArg(c)}','${encodeTarifArg(s.name)}')` },
      { separator: true }, { label: 'Supprimer', action: `deleteTarifSubcategory('${encodeTarifArg(c)}','${encodeTarifArg(s.name)}')`, danger: true }
    ])}
      </div>`).join('') : '<div class="tarifs-muted tarif-no-subcategory">Aucune sous-catégorie</div>'}</div>
    </div>`;
  }).join('');
}
function renderTarifSearchResults() {
  const hasSearch = tarifSearchTerm.trim() || (tarifCategoryFilter && tarifCategoryFilter !== 'Toutes');
  if (!hasSearch) return '';
  const rows = getFilteredTarifs();
  if (!rows.length) return '<div class="tarifs-empty small">Aucun poste trouvé.</div>';
  return `<div class="tarif-results">${rows.slice(0, 30).map(t => `<div class="tarif-result-item"><div><strong>${escapeHtml(t.poste || 'Poste sans nom')}</strong><span>${escapeHtml(getTarifPathLabel(t))} · ${money(tarifNumber(t.prix))} HTVA / ${escapeHtml(t.mesure || 'unité')}</span></div><button type="button" onclick="selectTarifPost('${escapeHtml(t.id)}')">Ouvrir</button>${renderTarifActionMenu([{ label: 'Renommer', action: `renameTarifPost('${escapeHtml(t.id)}')` }, { label: 'Déplacer', action: `openMoveTarifPost('${escapeHtml(t.id)}')` }, { label: 'Copier', action: `duplicateTarifPostById('${escapeHtml(t.id)}')` }, { separator: true }, { label: 'Supprimer', action: `deleteTarifPost('${escapeHtml(t.id)}')`, danger: true }])}</div>`).join('')}</div>`;
}
function renderTarifEditor() {
  const tarif = getSelectedTarif();
  if (!tarif) return '<div class="tarifs-empty"><strong>Aucun poste sélectionné</strong><br>Recherche un poste, sélectionne-le, ou crée un nouveau poste dans le volet de gauche.</div>';
  const cost = tarifTotalCost(tarif), price = tarifNumber(tarif.prix), margin = price - cost, marginPct = price > 0 ? (margin / price) * 100 : 0;
  return `<article class="tarif-card"><div class="tarif-card-head"><div><input id="tarifPosteNameInput" class="tarif-title-input" value="${escapeHtml(tarif.poste)}" oninput="updateTarifField('poste',this.value)" placeholder="Nom du poste / prestation"><div class="tarif-meta-line"><span>${escapeHtml(getTarifPathLabel(tarif))}</span><span>${money(price)} HTVA / ${escapeHtml(tarif.mesure || 'unité')}</span><span>Coût ${money(cost)}</span><span class="${marginPct >= 35 ? 'good' : marginPct >= 15 ? 'low' : 'bad'}">Marge ${money(margin)} (${num(marginPct, 1)} %)</span></div></div><div class="tarif-card-actions no-print"><button type="button" class="tarif-add-quote" onclick="addTarifToDocument('quote')">Ajouter au devis</button><button type="button" class="tarif-add-invoice" onclick="addTarifToDocument('invoice')">Ajouter à la facture</button>${renderTarifActionMenu([{ label: 'Renommer', action: `renameTarifPost('${escapeHtml(tarif.id)}')` }, { label: 'Déplacer', action: `openMoveTarifPost('${escapeHtml(tarif.id)}')` }, { label: 'Copier la fiche', action: `duplicateTarifPostById('${escapeHtml(tarif.id)}')` }, { separator: true }, { label: 'Supprimer la fiche', action: `deleteTarifPost('${escapeHtml(tarif.id)}')`, danger: true }])}</div></div>
  <div class="tarif-grid"><div><label>Catégorie</label><select onchange="updateTarifField('categorie',this.value); updateTarifSubcategorySelect(this.value,'')"><option value="">Sans catégorie</option>${renderTarifCategoryOptions(tarif.categorie)}</select></div><div><label>Sous-catégorie</label><select id="tarifSubcategorySelect" onchange="updateTarifField('sousCategorie',this.value)">${renderTarifSubcategoryOptions(tarif.categorie, tarif.sousCategorie)}</select></div><div><label>Unité / mesure</label><input value="${escapeHtml(tarif.mesure)}" oninput="updateTarifField('mesure',this.value)" placeholder="m², ml, h, forfait..."></div><div><label>Prix HTVA</label><input value="${escapeHtml(tarif.prix)}" oninput="updateTarifField('prix',this.value)" inputmode="decimal"></div><div><label>TVA %</label><input value="${escapeHtml(tarif.tva)}" oninput="updateTarifField('tva',this.value)" inputmode="decimal"></div><div><label>Prix TVAC</label><input value="${escapeHtml(money(price * (1 + tarifNumber(tarif.tva) / 100)))}" readonly></div><div><label>Coût composants</label><input value="${escapeHtml(money(cost))}" readonly></div><div><label>Marge €</label><input value="${escapeHtml(money(margin))}" readonly></div><div><label>Marge %</label><input value="${escapeHtml(num(marginPct, 1) + ' %')}" readonly></div></div>
  <div class="tarif-grid two"><div><label>Mots-clés</label><input value="${escapeHtml(tarif.tags)}" oninput="updateTarifField('tags',this.value)"></div><div><label>Remarque</label><textarea oninput="updateTarifField('remarque',this.value)">${escapeHtml(tarif.remarque)}</textarea></div></div>
  <details class="tarif-details" open><summary>Détail coût de revient / composants</summary><div class="tarif-table-wrap"><table class="tarif-components-table"><thead><tr><th>Élément</th><th>Unité</th><th>Quantité</th><th>Prix unitaire</th><th>Total</th><th class="no-print">Action</th></tr></thead><tbody>${renderTarifComponents(tarif)}</tbody></table></div><div class="tarif-component-actions no-print"><button type="button" onclick="addTarifComponent()">+ Ajouter un composant</button></div></details>
  <details class="tarif-details"><summary>Prix multiples et historique</summary><div class="tarif-grid"><div><label>Prix simple</label><input value="${escapeHtml(tarif.prixSimple)}" oninput="updateTarifField('prixSimple',this.value)"></div><div><label>Prix moyen</label><input value="${escapeHtml(tarif.prixMoyen)}" oninput="updateTarifField('prixMoyen',this.value)"></div><div><label>Prix difficile</label><input value="${escapeHtml(tarif.prixDifficile)}" oninput="updateTarifField('prixDifficile',this.value)"></div><div><label>Historique des prix</label><textarea oninput="updateTarifField('historique',this.value)">${escapeHtml(tarif.historique)}</textarea></div></div></details></article>`;
}
function updateTarifField(field, value) {
  const tarif = getSelectedTarif(); if (!tarif) return;
  notifyPortalBusinessChange('Tarif modifié');
  tarif[field] = value;
  if (field === 'categorie' && tarif.sousCategorie && !tarifSubcategoryExists(value, tarif.sousCategorie)) tarif.sousCategorie = '';
  saveTarifsData();
  if (field === 'categorie' || field === 'sousCategorie') { const list = document.querySelector('.tarifs-post-list'); if (list) list.innerHTML = renderTarifPostList(); refreshTarifSearchResults(); return; }
  refreshTarifNavigation();
}
function refreshTarifNavigation() {
  const tarif = getSelectedTarif(); if (!tarif) return;
  document.querySelectorAll('.tarif-post-row').forEach(row => { const b = row.querySelector('.tarif-post-open'); if (b && (b.getAttribute('onclick') || '').includes(tarif.id)) b.textContent = tarif.poste || 'Poste sans nom'; });
  document.querySelectorAll('.tarif-result-item').forEach(item => { const b = item.querySelector('[onclick*="selectTarifPost"]'); if (!b || !(b.getAttribute('onclick') || '').includes(tarif.id)) return; const title = item.querySelector('strong'), meta = item.querySelector('span'); if (title) title.textContent = tarif.poste || 'Poste sans nom'; if (meta) meta.textContent = `${getTarifPathLabel(tarif)} · ${money(tarifNumber(tarif.prix))} HTVA / ${tarif.mesure || 'unité'}`; });
}
function openMoveTarifPost(id) {
  ensureTarifsData(); const tarif = data.tarifs.items.find(i => i.id === id); if (!tarif) return;
  closeTarifModal();
  const overlay = document.createElement('div'); overlay.id = 'tarifModalOverlay'; overlay.className = 'tarif-modal-overlay';
  overlay.innerHTML = `<div class="tarif-modal"><div class="tarif-modal-head"><h3>Déplacer le poste</h3><button type="button" class="tarif-modal-close">×</button></div><label>Catégorie de destination</label><select id="moveTarifCategory"><option value="">Sans catégorie</option>${renderTarifCategoryOptions(tarif.categorie)}</select><label>Sous-catégorie</label><select id="moveTarifSubcategory">${renderTarifSubcategoryOptions(tarif.categorie, tarif.sousCategorie)}</select><div class="tarif-modal-actions"><button type="button" class="tarif-modal-cancel">Annuler</button><button type="button" class="primary tarif-modal-confirm">Déplacer</button></div></div>`;
  document.body.appendChild(overlay); const cat = overlay.querySelector('#moveTarifCategory'), sub = overlay.querySelector('#moveTarifSubcategory');
  cat.onchange = () => { sub.innerHTML = renderTarifSubcategoryOptions(cat.value, ''); };
  overlay.querySelector('.tarif-modal-close').onclick = closeTarifModal; overlay.querySelector('.tarif-modal-cancel').onclick = closeTarifModal;
  overlay.querySelector('.tarif-modal-confirm').onclick = () => { moveTarifPostToPath(id, cat.value, sub.value); closeTarifModal(); };
  overlay.onclick = e => { if (e.target === overlay) closeTarifModal(); };
}
function moveTarifPostToPath(id, category, subcategory = '') {
  ensureTarifsData(); const tarif = data.tarifs.items.find(i => i.id === id); if (!tarif) return;
  tarif.categorie = category || ''; tarif.sousCategorie = category ? (subcategory || '') : '';
  if (category && !getTarifCategories().some(c => normalizeTarifText(c) === normalizeTarifText(category))) data.tarifs.categories.push(category);
  if (category && subcategory && !tarifSubcategoryExists(category, subcategory)) data.tarifs.subcategories.push({ parent: category, name: subcategory });
  tarifOpenCategoryGroups.add(getTarifGroupKey(category)); if (subcategory) tarifOpenCategoryGroups.add(getTarifSubGroupKey(category, subcategory));
  notifyPortalBusinessChange('Poste tarifaire déplacé'); saveTarifsData(); render();
}
function moveTarifPostToCategory(id, category) { moveTarifPostToPath(id, category === '__NONE__' ? '' : category, ''); }
function dropTarifPostInPath(event, encodedCategory, encodedSubcategory) { event.preventDefault(); event.stopPropagation(); event.currentTarget.classList.remove('drag-over'); const id = event.dataTransfer.getData('text/plain'); if (id) moveTarifPostToPath(id, decodeTarifArg(encodedCategory), decodeTarifArg(encodedSubcategory)); }
function addTarifSubcategory(encodedParent) {
  const parent = decodeTarifArg(encodedParent); openTarifModal({ title: 'Ajouter une sous-catégorie', label: `Sous-catégorie de ${parent}`, onConfirm: name => { if (tarifSubcategoryExists(parent, name)) { alert('Cette sous-catégorie existe déjà.'); return false; } data.tarifs.subcategories.push({ parent, name }); notifyPortalBusinessChange('Sous-catégorie ajoutée'); saveTarifsData(); render(); } });
}
function renameTarifSubcategory(encodedParent, encodedName) {
  const parent = decodeTarifArg(encodedParent), name = decodeTarifArg(encodedName); openTarifModal({ title: 'Renommer la sous-catégorie', label: 'Nouveau nom', value: name, onConfirm: value => { if (normalizeTarifText(value) !== normalizeTarifText(name) && tarifSubcategoryExists(parent, value)) { alert('Cette sous-catégorie existe déjà.'); return false; } data.tarifs.subcategories.forEach(s => { if (s.parent === parent && s.name === name) s.name = value; }); data.tarifs.items.forEach(t => { if (t.categorie === parent && t.sousCategorie === name) t.sousCategorie = value; }); notifyPortalBusinessChange('Sous-catégorie renommée'); saveTarifsData(); render(); } });
}
function moveTarifSubcategoryDialog(encodedParent, encodedName) {
  const parent = decodeTarifArg(encodedParent), name = decodeTarifArg(encodedName); const opts = getTarifCategories().filter(c => c !== parent).map(c => ({ value: c, label: c })); if (!opts.length) return alert('Crée d’abord une autre catégorie principale.'); openTarifModal({ title: 'Déplacer la sous-catégorie', label: 'Nouvelle catégorie principale', type: 'select', value: opts[0].value, options: opts, confirmLabel: 'Déplacer', onConfirm: newParent => { if (tarifSubcategoryExists(newParent, name)) { alert('Une sous-catégorie du même nom existe déjà dans cette catégorie.'); return false; } data.tarifs.subcategories.forEach(s => { if (s.parent === parent && s.name === name) s.parent = newParent; }); data.tarifs.items.forEach(t => { if (t.categorie === parent && t.sousCategorie === name) t.categorie = newParent; }); notifyPortalBusinessChange('Sous-catégorie déplacée'); saveTarifsData(); render(); } });
}
function deleteTarifSubcategory(encodedParent, encodedName) {
  const parent = decodeTarifArg(encodedParent), name = decodeTarifArg(encodedName); const used = data.tarifs.items.filter(t => t.categorie === parent && t.sousCategorie === name).length; if (!confirm(`Supprimer la sous-catégorie « ${name} » ?${used ? ` Les ${used} poste(s) resteront dans « ${parent} » sans sous-catégorie.` : ''}`)) return; data.tarifs.subcategories = data.tarifs.subcategories.filter(s => !(s.parent === parent && s.name === name)); data.tarifs.items.forEach(t => { if (t.categorie === parent && t.sousCategorie === name) t.sousCategorie = ''; }); notifyPortalBusinessChange('Sous-catégorie supprimée'); saveTarifsData(); render();
}
// Étend les opérations de catégorie aux sous-catégories.
const renameTarifCategoryV2 = renameTarifCategory;
renameTarifCategory = function (name) { ensureTarifsData(); openTarifModal({ title: 'Renommer la catégorie', label: 'Nouveau nom', value: name, onConfirm: value => { if (normalizeTarifText(value) !== normalizeTarifText(name) && getTarifCategories().some(c => normalizeTarifText(c) === normalizeTarifText(value))) { alert('Cette catégorie existe déjà.'); return false; } data.tarifs.categories = cleanTarifCategories(data.tarifs.categories.map(c => c === name ? value : c)); data.tarifs.subcategories.forEach(s => { if (s.parent === name) s.parent = value; }); data.tarifs.items.forEach(t => { if (t.categorie === name) t.categorie = value; }); if (tarifCategoryFilter === name) tarifCategoryFilter = value; notifyPortalBusinessChange('Catégorie tarifaire renommée'); saveTarifsData(); render(); } }); };
const deleteTarifCategoryV2 = deleteTarifCategory;
deleteTarifCategory = function (name) { const used = data.tarifs.items.filter(t => t.categorie === name).length, subs = getTarifSubcategories(name).length; if (!confirm(`Supprimer la catégorie « ${name} » ?${used || subs ? ' Les postes seront placés sans catégorie et les sous-catégories seront supprimées.' : ''}`)) return; data.tarifs.categories = data.tarifs.categories.filter(c => c !== name); data.tarifs.subcategories = data.tarifs.subcategories.filter(s => s.parent !== name); data.tarifs.items.forEach(t => { if (t.categorie === name) { t.categorie = ''; t.sousCategorie = ''; } }); notifyPortalBusinessChange('Catégorie tarifaire supprimée'); saveTarifsData(); render(); };

window.addEventListener('load', async () => {
  applyOpenDocumentParamsFromUrl();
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

window.addEventListener('focus', async () => {
  // Lorsqu'une facture est en cours d'ouverture depuis la comptabilité,
  // ne lance pas en parallèle une synchronisation Cloudflare et un second rendu complet.
  if (isOpeningInvoiceFromAccounting) return;

  try {
    if (googleAccessToken && window.gapi?.client) {
      await loadSyncDataFromDriveIfAvailable();
    } else {
      data = loadData();
    }

    render();
  } catch (err) {
    console.error('Erreur rafraîchissement CRM Gestion commerciale :', err);
  }
});
