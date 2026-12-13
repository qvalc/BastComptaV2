import assert from 'node:assert/strict';
import '../js/modules/accounting/loans.js';
import '../js/modules/accounting/calculations.js';
import '../js/modules/accounting/journals.js';
import '../js/modules/accounting/fixed-assets.js';
import '../js/modules/accounting/operating-ledger.js';
import '../js/modules/accounting/vat-declaration.js';
import '../js/modules/accounting/financial-statements.js';
import '../js/modules/accounting/summary.js';

const summary = globalThis.BastAccountingSummary;
const data = {
  settings: {
    vatCarryover: 5,
    ownerAccountCarryover: 100,
    bankBalance: 500,
    cashBalance: 50,
    capitalStart: 1000,
    retainedEarnings: 200,
    socialExemptionThreshold: 1881.76,
    socialContributionRate: 20.5,
    socialContributionFeeRate: 3.5
  },
  sales: [{ tvac: 1210, rate: 21 }],
  purchases: [{ supplier: 'A', invoiceNumber: '1', htva: 100, rate: 21, deductible: true, category: 'marchandise' }],
  investments: [{ date: '2026-01-15', amount: 1200, durationMonths: 12 }],
  assets: [{ date: '2026-03-01', amount: 1200, durationMonths: 12 }],
  stock: [{ quantity: 2, unitPrice: 50 }],
  losses: [{ type: 'taxe_communale', quantity: 1, unitPrice: 25 }],
  km: [{ km: 10, trips: 2 }],
  privateMovements: [{ type: 'withdrawal', amount: 40 }]
};
const result = summary.summarize({
  data,
  currentYear: 2026,
  vatLedger: { rows: [{ computed: { creditAmount: 7 } }], totalDueOpen: 30 }
});

assert.equal(result.salesNet, 1000);
assert.equal(result.salesVat, 210);
assert.equal(result.purchasesNet, 100);
assert.equal(result.purchasesVat, 21);
assert.equal(result.yearlyAmort, 1100);
assert.equal(result.assetsGross, 1200);
assert.equal(result.totalAmortized, 900);
assert.equal(result.stockValue, 100);
assert.equal(result.otherTaxesTotal, 25);
assert.equal(result.kmTotal, 20);
assert.equal(result.ownerAccountBalance, 60);
assert.equal(result.receivableVat, 7);
assert.equal(result.payableVat, 30);
assert.equal(result.netVat, 184);
assert.equal(result.realVat, 23);

const exempt = summary.summarize({ data, currentYear: 2026, vatExempt: true, isPurchaseVatRecoverable: () => false });
assert.equal(exempt.salesVat, 0);
assert.equal(exempt.purchasesVat, 0);
assert.equal(exempt.receivableVat, 0);
assert.equal(exempt.payableVat, 0);
assert.equal(exempt.netVat, 0);
console.log('Synthèse comptable complète valide.');
const withLoan=structuredClone(data);
withLoan.settings.balanceDate='2026-11-18';
withLoan.loans=[{id:'fictive',label:'Fictive loan',startDate:'2026-01-01',initialCapital:1000,professionalPercent:50,outstandingCapital:800,outstandingDate:'2026-11-18',payments:[]}];
const debtResult=summary.summarize({data:withLoan,currentYear:2026,vatExempt:true,isPurchaseVatRecoverable:()=>false});
assert.equal(debtResult.loanSummary.confirmedProfessionalDebt,400);
assert.equal(debtResult.liabilitiesSide,exempt.liabilitiesSide+400);
assert.equal(debtResult.estimatedProfit,exempt.estimatedProfit);
withLoan.loans[0].outstandingCapital='';
const incomplete=summary.summarize({data:withLoan,currentYear:2026});
assert.equal(incomplete.loanSummary.incomplete,1);

const financed={startDate:'2025-11-01',privateDeposit:400,initialCapital:1000,professionalPercent:50,fundingMode:'reimbursed',scheduleConfirmedThrough:'2026-12-31',
  payments:['2025-12-01','2026-01-01','2026-02-01'].map((date,i)=>({date,capital:100.01,total:120,interest:17.99,insurance:2,planned:i===2}))};
const getFunding=year=>summary.summarize({data:{loans:[financed],settings:{balanceDate:year+'-12-31'}},currentYear:year});
assert.equal(getFunding(2025).loanContributions,260);
assert.equal(getFunding(2026).ownerAccountBalance,60);
assert.equal(getFunding(2026).loanInsurance,1);
assert.equal(getFunding(2026).loanInterest,8.99);
assert.equal(getFunding(2026).estimatedProfit,-9.99);
assert.equal(getFunding(2026).loanContributions,60);
financed.fundingMode='manual';
assert.equal(getFunding(2026).loanContributions,0);
assert.equal(getFunding(2026).estimatedProfit,0);
