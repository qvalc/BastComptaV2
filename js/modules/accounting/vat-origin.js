/* Lecture seule : les grilles et les soldes restent ceux du moteur de déclaration. */
(function(global){
  'use strict';
  function investment(row){
    const c=global.BastAccountingCalculations;
    const vat=global.BastVatDeclaration.compute({investments:[row]}).deductibleVat;
    return {vat,tvac:c.round2(c.number(row.amount)+vat)};
  }
  function period(computed,data,inRange){
    const c=global.BastAccountingCalculations;
    const included=r=>inRange(r.date,computed.startDate,computed.endDate);
    const lines=[];
    data.purchases.forEach((r,i)=>{
      if(included(r)&&r.deductible)lines.push({kind:'Achat',row:r,base:r.htva,vat:c.allocatedPurchaseVat(data.purchases,i)});
    });
    const purchases=c.round2(lines.reduce((n,x)=>n+x.vat,0));
    for(const r of data.investments.filter(included)){
      lines.push({kind:'Investissement',row:r,base:r.amount,vat:investment(r).vat});
    }
    const investments=c.round2(lines.filter(x=>x.kind==='Investissement').reduce((n,x)=>n+x.vat,0));
    for(const r of data.sales.filter(included)){
      lines.push({kind:'Vente',row:r,base:c.round2(c.salesNet(r)),vat:c.round2(c.salesVat(r))});
    }
    const b=computed.boxes;
    return {lines,purchases,investments,deductible:b['59'],sales:b['54'],
      otherDue:c.round2(b['55']+b['56']+b['57']+b['61']),otherCredit:c.round2(b['62']+b['63'])};
  }
  function render(ledger,data,{money,escapeHtml:esc,printableDate,quarterLabel,isDateInRange}){
    if(!ledger.rows.length)return '';
    const periods=ledger.rows.map(({declaration:d,computed})=>({
      ...period(computed,data,isDateInRange),label:esc(quarterLabel(d.year,d.quarter)),computed
    }));
    const rows=[['purchases','TVA sur achats'],['investments','TVA sur investissements'],['deductible','Total récupérable · 59'],['sales','TVA sur ventes · 54']];
    if(periods.some(p=>p.otherDue||p.otherCredit))rows.push(['otherDue','Autre TVA due · 55–57, 61'],['otherCredit','Autre TVA déductible · 62, 63']);
    const line=(label,values,total,highlight=false)=>`<tr class="${highlight?'vat-focus':''}"><th scope="row">${label}</th>${values.map(v=>`<td>${money(v)}</td>`).join('')}<td>${money(total)}</td></tr>`;
    const docs=p=>`<details><summary>${p.label} · Détail des factures (${p.lines.length} ligne${p.lines.length===1?'':'s'})</summary>
      ${p.lines.length?`<div class="vat-scroll"><table><thead><tr><th>Origine</th><th>Date</th><th>Fournisseur / client</th><th>Facture</th><th>HTVA</th><th>Taux</th><th>TVA</th></tr></thead><tbody>
      ${p.lines.map(({kind,row:r,base,vat})=>`<tr><td>${kind}</td><td>${printableDate(r.date)}</td><td>${esc(r.supplier||r.client||'—')}${kind==='Investissement'&&r.description?`<small>${esc(r.description)}</small>`:''}</td>
      <td>${esc(String(r.invoiceNumber||'—'))}</td><td>${money(base)}</td><td>${esc(String(kind==='Investissement'?r.rate||21:r.rate||0))} %</td><td>${money(vat)}</td></tr>`).join('')}
      </tbody></table></div>`:'<p>Aucune facture pour cette période.</p>'}</details>`;
    return `<div class="vat-origin"><h3>TVA par origine · ${esc(String(ledger.rows[0].declaration.year))}</h3>
      <div class="vat-scroll"><table><thead><tr><th>Origine</th>${periods.map(p=>`<th>${p.label}</th>`).join('')}<th>Année</th></tr></thead><tbody>
      ${rows.map(([key,label])=>line(label,periods.map(p=>p[key]),periods.reduce((n,p)=>n+p[key],0),key==='deductible')).join('')}
      ${line('Crédit entrant',periods.map(p=>p.computed.previousCredit),periods[0].computed.previousCredit)}
      ${line('TVA à payer · 71',periods.map(p=>p.computed.dueAmount),ledger.totalDueOpen)}
      ${line('Crédit TVA · 72',periods.map(p=>p.computed.creditAmount),periods.at(-1).computed.creditAmount,true)}
      </tbody></table></div>
      <p class="hint">La colonne Année cumule les opérations. Pour les soldes, elle affiche le crédit de départ, le montant restant à payer après paiements et le dernier crédit disponible. Les reports ne sont pas additionnés.</p>
      ${periods.map(docs).join('')}</div>`;
  }
  global.BastVatOrigin=Object.freeze({investment,period,render});
})(globalThis);

