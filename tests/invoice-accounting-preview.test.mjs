import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const commercial = readFileSync('js/gestion-commerciale.js','utf8');
const portal = readFileSync('js/index.js','utf8');
function extract(source, name, end) { return source.slice(source.indexOf('async function '+name),source.indexOf(end,source.indexOf('async function '+name))); }
test('accounting transfer archives invoice before importing rows and stops on failure', async()=>{
 for (const archived of [null,{id:'cloud-invoice'}]) {
  const calls=[];
  const context={devisFrame:{},comptaFrame:{},getFrameApi:(_,name)=>({getInvoiceAccountingRowsForComptabilite:()=>({invoiceNumber:'F-2026-007',rows:[{tvac:1152.22}]}),importInvoiceSalesRowsFromPortal:async()=>{calls.push('import');return {ok:true};},archiveInvoiceForAccounting:async()=>{calls.push('archive');return archived;}}[name]),confirm:()=>true,alert:()=>{},console,switchMainTab:()=>{},setTimeout:()=>{},configureModuleIframe:()=>{}};
  vm.createContext(context);vm.runInContext(extract(portal,'sendInvoiceToAccounting()', 'window.sendInvoiceToAccounting'),context);
  await context.sendInvoiceToAccounting();
  assert.deepEqual(calls,archived?['archive','import']:['archive']);
 }
});
test('archive refuses a changed invoice number',async()=>{
 const context={data:{invoice:{documentNumber:'F-2026-008'}},normalizeInvoiceLookupValue:s=>String(s||'').trim().toLowerCase(),exportDocTypeToDrive:()=>{throw Error('must not archive another invoice');}};
 vm.createContext(context);vm.runInContext(extract(commercial,'archiveInvoiceForAccounting(invoiceNumber)', 'window.archiveInvoiceForAccounting'),context);
 assert.equal(await context.archiveInvoiceForAccounting('F-2026-007'),null);
});
test('preview can open the exact current invoice when its separate archive is absent',async()=>{
 let renders=0;
 const context={data:{invoice:{documentNumber:'F-2026-007'}},normalizeInvoiceLookupValue:s=>String(s||'').trim().toLowerCase(),findInvoiceDriveFileByNumber:async()=>null,loadChantiersLocalData:()=>({projects:[]}),googleAccessToken:null,renderInvoiceFirst:()=>renders++,alert:()=>{},console};
 vm.createContext(context);vm.runInContext(extract(commercial,'openInvoicePreviewByNumberFromDrive(invoiceNumber, preferredFileId', 'window.openInvoicePreviewByNumberFromDrive'),context);
 assert.equal(await context.openInvoicePreviewByNumberFromDrive('F-2026-007'),true);
 assert.equal(renders,1);
 assert.equal(await context.openInvoicePreviewByNumberFromDrive('F-2026-006'),false);
 assert.equal(renders,1);
});

test('a stale Cloudflare file cannot hide a client copy that matches the sales entry', async () => {
  const invoice = { documentNumber: 'F-2026-008', clientName: 'Thomas Nino', date: '2026-11-30', lines: [{}] };
  const wrongInvoice = { ...invoice, clientName: 'ACP Résidence Canopé', date: '2026-11-18' };
  let renders = 0;
  const context = {
    data: { invoice: wrongInvoice },
    defaultData: { invoice: {} },
    structuredClone,
    mergeDeep: Object.assign,
    googleAccessToken: null,
    normalizeInvoiceLookupValue: value => String(value || '').trim().toLowerCase(),
    BastCrmModel: { sameDocumentClient: (a, b) => a.clientName === b.clientName },
    findInvoiceDriveFileByNumber: async () => ({ id: 'stale-file' }),
    fetchDriveFileParsed: async () => ({ invoice: wrongInvoice }),
    loadChantiersLocalData: () => ({ projects: [{ linkedInvoices: [{ rawDocument: invoice }, { rawDocument: wrongInvoice }] }] }),
    syncCommunicationFromInvoice: () => {},
    renderInvoiceFirst: () => renders++,
    scheduleFullRenderAfterInvoiceOpen: () => {},
    alert: message => assert.fail(message),
    console
  };
  vm.createContext(context);
  vm.runInContext(extract(commercial, 'openInvoicePreviewByNumberFromDrive(invoiceNumber, preferredFileId', 'window.openInvoicePreviewByNumberFromDrive'), context);
  assert.equal(await context.openInvoicePreviewByNumberFromDrive(invoice.documentNumber, 'stale-file', {
    client: invoice.clientName, date: invoice.date
  }), true);
  assert.equal(context.data.invoice.clientName, invoice.clientName);
  assert.equal(context.selectedDriveFileId, '');
  assert.equal(renders, 1);
});

test('a different archive date requires the same VAT rates and amounts', async () => {
  const invoice = { documentNumber: 'F-2025-003', clientName: 'Thomas Nino', date: '2025-11-09', lines: [{}] };
  const archive = { id: 'archive', name: 'facture-F-2025-003.json' };
  const context = {
    data: { invoice: {} },
    defaultData: { invoice: {} },
    structuredClone,
    mergeDeep: Object.assign,
    googleAccessToken: null,
    normalizeInvoiceLookupValue: value => String(value || '').trim().toLowerCase(),
    BastCrmModel: { sameDocumentClient: (a, b) => a.clientName === b.clientName },
    BastDocumentCalculations: { invoiceAccountingPayload: () => ({ rows: [{ rate: 21, tvac: 1109.91 }] }) },
    invoiceFileMatchesNumber: (file, number) => file.name === `facture-${number}.json`,
    findInvoiceDriveFileByNumber: async () => archive,
    fetchDriveFileParsed: async () => ({ invoice }),
    loadChantiersLocalData: () => ({ projects: [] }),
    syncCommunicationFromInvoice: () => {},
    renderInvoiceFirst: () => {},
    scheduleFullRenderAfterInvoiceOpen: () => {},
    alert: () => {},
    console
  };
  vm.createContext(context);
  vm.runInContext(extract(commercial, 'openInvoicePreviewByNumberFromDrive(invoiceNumber, preferredFileId', 'window.openInvoicePreviewByNumberFromDrive'), context);
  const sale = { client: invoice.clientName, date: '2025-10-09', taxRows: [{ rate: 21, tvac: 1109.91 }] };
  assert.equal(await context.openInvoicePreviewByNumberFromDrive(invoice.documentNumber, archive.id, {
    ...sale, taxRows: [{ rate: 6, tvac: 1109.91 }]
  }), false);
  assert.equal(await context.openInvoicePreviewByNumberFromDrive(invoice.documentNumber, archive.id, sale), true);
  assert.equal(context.data.invoice.date, invoice.date);
});
