import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/modules/accounting/calculations.js';
import '../js/modules/accounting/vat-declaration.js';
import '../js/modules/accounting/vat-origin.js';
const view=globalThis.BastVatOrigin,engine=globalThis.BastVatDeclaration;
const inRange=(date,start,end)=>date>=start&&date<=end;
test('displayed investment VAT and inclusive cost use declaration rates and rounding',()=>{
  assert.deepEqual(view.investment({amount:100.08}),{vat:21.02,tvac:121.10});
  assert.deepEqual(view.investment({amount:100,rate:6}),{vat:6,tvac:106});
});
test('quarterly detail reconciles invoice rounding, exclusions and annual credits without writes',()=>{
  const date='2026-04-02',purchase={date,supplier:'Shop',invoiceNumber:'F1',rate:21,htva:0.03,deductible:true};
  const data={purchases:[purchase,{...purchase},{...purchase,deductible:false,htva:200}],
    investments:[{date,amount:100,description:'Item'},{date:'2025-01-01',amount:500}],
    sales:[{date,client:'Customer',tvac:121,rate:21,documentType:'credit_note'}]};
  const ledger=engine.ledger([{year:2026,quarter:1},{year:2026,quarter:2}],5,(d,previousCredit)=>{
    const second=d.quarter===2;
    return {...engine.compute({previousCredit,investments:second?[data.investments[0]]:[],sales:second?data.sales:[],deductiblePurchaseVat:second?0.01:0}),
      startDate:second?'2026-04-01':'2026-01-01',endDate:second?'2026-06-30':'2026-03-31'};
  });
  const before=JSON.stringify({data,ledger});
  const p=view.period(ledger.rows[1].computed,data,inRange);
  assert.deepEqual([p.purchases,p.investments,p.deductible,p.sales,p.lines.length],[0.01,21,21.01,-21,4]);
  const html=view.render(ledger,data,{money:n=>n.toFixed(2),escapeHtml:String,printableDate:String,quarterLabel:(y,q)=>'T'+q,isDateInRange:inRange});
  assert.match(html,/47\.01<\/td><td>47\.01/);
  assert.match(html,/Item/);
  assert.equal(JSON.stringify({data,ledger}),before);
});
