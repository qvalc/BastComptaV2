import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/modules/accounting/loan-import.js';
import '../js/modules/accounting/loans.js';
const {monthly,parsePdf,parseSheet}=globalThis.BastLoanImport;
test('monthly dates preserve the original day after February',()=>{
  assert.equal(monthly('2028-01-31',1),'2028-02-29');
  assert.equal(monthly('2028-01-31',2),'2028-03-31');
  assert.equal(monthly('2028-01-31',-1),'2027-12-31');
});
test('sheet insurance must reconcile with the total and dates must increase',()=>{
  const header=['Date','Mensualité','Capital','Intérêts','Assurance'];
  const row=['31/01/2026','110,50',100,5,'5,50'];
  const draft=parseSheet([header,row]);
  assert.equal(draft.initial,10000);
  assert.equal(draft.rows[0].insurance,550);
  assert.throws(()=>parseSheet([header,row,row]));
  assert.throws(()=>parseSheet([header,[...row.slice(0,4),0]]));
  assert.throws(()=>parseSheet([header,['31/02/2026',...row.slice(1)]]));
});
test('PDF requires all rows and accepts bank rounding without changing the source',()=>{
  const text='Montant à financer : 100,00 EUR Nombre d’échéance : 2 Mensuel Solde Capital 1 55,00 EUR 50,01 EUR 50,00 EUR 5,00 EUR 5,00 EUR 55,00 EUR 2 55,00 EUR 50,00 EUR 0,00 EUR 5,00 EUR 0,00 EUR 0,00 EUR';
  assert.equal(parsePdf(text).rows[0].capital,5001);
  assert.throws(()=>parsePdf(text.replace(': 2',': 3')));
  assert.throws(()=>parsePdf(text.replace('50,01','50,05')));
  const loan={startDate:'2026-01-01',initialCapital:100,professionalPercent:50,scheduleConfirmedThrough:'2026-03-01',
    payments:[{date:'2026-02-01',capital:50.01,total:55,interest:5,insurance:0,bankBalance:50},
      {date:'2026-03-01',capital:50,total:55,interest:5,insurance:0,bankBalance:0,planned:true}]};
  assert.equal(BastLoans.position(loan,'2026-02-01').professionalCapital,25);
  assert.equal(BastLoans.position(loan,'2026-03-01').complete,false);
  assert.equal(BastLoans.timeline(loan,'2026-03-01').projection.capital,0);
});
