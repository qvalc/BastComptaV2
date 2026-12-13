let loanPreview=null;
async function previewLoanFile(file){
  if(!file||loanEditor||loanPreview)return;
  loanPreview={busy:true};render();
  try{
    loanPreview=await BastLoanImport.read(file);
  }catch(error){
    loanPreview=null;
    alert('Import impossible. '+(error.message||'Vérifiez le format du fichier.'));
  }
  render();
}
function renderLoanImport(){
  if(loanEditor)return '';
  const draft=loanPreview;
  if(!draft)return `<details class="card"><summary>Importer un échéancier PDF, Excel ou CSV</summary>
    <p>PDF Alpha Credit avec texte, ou première feuille Excel / CSV UTF-8. Une ligne par échéance, dans l’ordre, sur toute la durée du prêt. Le fichier est lu localement.</p>
    <p>Colonnes du tableur : Date (facultative), Mensualité, Capital, Intérêts, Assurance (facultative, comprise dans la mensualité). Indiquez 0 si aucune prime n’est due.</p>
    <a download="modele-emprunt.csv" href="data:text/csv;charset=utf-8,${encodeURIComponent('\uFEFFDate;Mensualité;Capital;Intérêts;Assurance\r\n')}">Télécharger le modèle CSV</a>
    <p><input aria-label="Importer un échéancier" type="file" accept=".pdf,.xlsx,.xls,.csv" onchange="previewLoanFile(this.files[0])"></p></details>`;
  if(draft.busy)return '<p>Lecture du tableau en cours…</p>';
  const {rows,initial}=draft;
  const sum=key=>money(rows.reduce((n,r)=>n+r[key],0)/100);
  return `<form id="loanImportForm" class="card" onsubmit="applyLoanImport(event)">
    <h3>Aperçu · ${rows.length} échéances · ${money(initial/100)} empruntés</h3>
    <p>Total ${sum('total')} · Assurance incluse ${draft.hasInsurance?sum('insurance'):'non renseignée'}</p>
    <p>${rows[0].bankBalance!=null?'Les soldes bancaires font foi pour les arrondis au centime.':'Capital initial calculé par addition des remboursements de capital. Vérifiez le montant avec le contrat.'}</p>
    <div class="loan-fields">
    <label>Première échéance<input name="first" type="date" required value="${rows[0].date}" ${rows[0].date?'readonly':''} onchange="updateLoanDates(this.form)"></label>
    <label>Début du prêt<input type="date" name="start" required></label>
    <label>Part professionnelle (%)<input type="number" name="share" min="0" max="100" step="0.01" required></label>
    <label>Dernière échéance payée<select name="paid"></select></label>
    </div>
    <p>Vérifiez les dates et les primes. Les assurances prélevées séparément se renseignent à l’étape suivante.</p>
    <div style="overflow:auto;max-height:340px"><table><thead><tr><th>N°</th><th>Date</th><th>Total</th><th>Capital</th><th>Intérêts</th><th>Assurance incluse</th><th>Solde bancaire</th></tr></thead>
    <tbody>${rows.map((r,i)=>`<tr><td>${i+1}</td><td data-due>${r.date||'—'}</td>${['total','capital','interest','insurance','bankBalance'].map(k=>`<td>${r[k]==null?'—':money(r[k]/100)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    <button>Reprendre dans la fiche et vérifier</button> <button type="button" onclick="loanPreview=null;render()">Annuler</button></form>`;
}
function updateLoanDates(form){
  const {first,start,paid}=form.elements;
  paid.replaceChildren(new Option('Aucune confirmée','0'));
  if(first.value&&(!start.value||start.value===start.dataset.suggested))start.dataset.suggested=start.value=BastLoanImport.monthly(first.value,-1);

  const today=BastLoans.today();
  form.querySelectorAll('[data-due]').forEach((cell,i)=>{
    const date=loanPreview.rows[i].date||(first.value?BastLoanImport.monthly(first.value,i):'');
    cell.textContent=date||'—';
    if(date&&date<=today)paid.add(new Option((i+1)+' · '+date,String(i+1)));
  });
}
function applyLoanImport(event){
  event.preventDefault();
  const {first,start,paid,share}=event.target.elements;
  if(start.value>first.value)return alert('Vérifiez la date de début du prêt.');
  const {rows,label,initial}=loanPreview;
  const payments=rows.map((r,i)=>({
    date:r.date||BastLoanImport.monthly(first.value,i),planned:i>=Number(paid.value),
    total:r.total/100,capital:r.capital/100,interest:r.interest/100,insurance:r.insurance/100,
    ...(r.bankBalance==null?{}:{bankBalance:r.bankBalance/100})
  }));
  const endDate=payments.at(-1).date;
  loanEditor={index:-1,value:{id:crypto.randomUUID(),label,initialCapital:initial/100,startDate:start.value,
    professionalPercent:share.value,endDate,scheduleConfirmedThrough:endDate,payments}};
  loanPreview=null;render();
}
function renderLoanPolicies(v){
  return `<h4>Assurances liées au prêt</h4>
    <p class="hint">Les primes incluses figurent dans les mensualités. Ajoutez ici uniquement les contrats prélevés séparément. Ces primes sont informatives et ne créent aucune écriture.</p>
    ${(v.policies||[]).map((p,i)=>`<div class="loan-fields">
      <label>Assureur / contrat<input required name="policy${i}" value="${escapeAttr(p.label)}"></label>
      <label>Prime (€)<input required type="number" min="0.01" step="0.01" name="premium${i}" value="${escapeAttr(p.premium)}"></label>
      <label>Périodicité<select name="period${i}">${['Mensuelle','Trimestrielle','Semestrielle','Annuelle','Unique'].map(x=>`<option ${x===p.period?'selected':''}>${x}</option>`).join('')}</select></label>
      <button type="button" onclick="readLoanEditor();loanEditor.value.policies.splice(${i},1);render()">Retirer</button>
    </div>`).join('')}
    <button type="button" onclick="readLoanEditor();(loanEditor.value.policies??=[]).push({label:'',premium:'',period:'Mensuelle'});render()">Ajouter une assurance séparée</button>`;
}

