/* Loan balances are confirmed positions, never estimates from instalment totals. */
(function(global){
  'use strict';
  const amount=value=>value!==null&&value!==undefined&&String(value).trim()!==''&&Number.isFinite(Number(value))&&Number(value)>=0?Number(value):null;
  const date=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')&&!Number.isNaN(Date.parse(value+'T00:00:00'));
  const round=value=>Math.round((value+Number.EPSILON)*100)/100;
  const today=(now=new Date())=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Brussels',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  function balanceDate(year,explicit='',currentDate=today()){
    if(date(explicit)&&Number(explicit.slice(0,4))===Number(year))return explicit;
    return Number(year)===Number(currentDate.slice(0,4))?currentDate:year+'-12-31';
  }
  function position(loan,asOf){
    const initial=amount(loan.initialCapital),share=amount(loan.professionalPercent);
    const result={id:loan.id,label:loan.label||'Emprunt',complete:false,capital:null,professionalCapital:null,reason:'À compléter'};
    if(!date(loan.startDate)||!date(asOf)||initial===null||share===null||share>100)return result;
    if(loan.startDate>asOf)return {...result,complete:true,capital:0,professionalCapital:0,reason:'Pas encore commencé'};
    const snapshot=amount(loan.outstandingCapital);
    if(snapshot!==null&&loan.outstandingDate===asOf)return {...result,complete:true,capital:snapshot,professionalCapital:round(snapshot*share/100),reason:'Solde confirmé'};
    if(!date(loan.scheduleConfirmedThrough)||loan.scheduleConfirmedThrough<asOf)return {...result,reason:'Solde à cette date ou échéancier complet à confirmer'};
    const payments=(loan.payments||[]).filter(p=>date(p.date)&&p.date<=asOf);
    if((loan.payments||[]).some(p=>!date(p.date)))return result;
    if(payments.some(p=>p.planned===true))return {...result,reason:'Échéance arrivée à terme : paiement à confirmer'};
    let repaid=0;
    for(const p of payments){
      const capital=amount(p.capital),interest=amount(p.interest),insurance=amount(p.insurance),total=amount(p.total);
      if(p.date<loan.startDate||[capital,interest,insurance,total].some(x=>x===null)||Math.abs(round(capital+interest+insurance)-total)>0.011)return {...result,reason:'Ventilation capital / intérêts / assurance à compléter'};
      repaid=round(repaid+capital);
      if(p.bankBalance!=null){
        const balance=amount(p.bankBalance);
        if(balance===null||Math.abs(round(initial-repaid)-balance)>0.011)return {...result,reason:'Solde bancaire incohérent'};
        repaid=round(initial-balance);
      }
    }
    if(repaid>initial+0.001)return {...result,reason:'Capital remboursé supérieur au capital initial'};
    const remaining=round(initial-repaid);
    return {...result,complete:true,capital:remaining,professionalCapital:round(remaining*share/100),reason:'Échéancier confirmé'};
  }
  function summarize(loans=[],asOf){
    const positions=loans.map(loan=>position(loan,asOf));
    return {asOf,positions,incomplete:positions.filter(p=>!p.complete).length,confirmedProfessionalDebt:round(positions.reduce((sum,p)=>sum+(p.complete?p.professionalCapital:0),0))};
  }
  function timeline(loan,asOf){
    const planned=(loan.payments||[]).filter(p=>p.planned===true&&date(p.date)).sort((a,b)=>a.date.localeCompare(b.date));
    const projection=planned.length?position({...loan,outstandingCapital:'',outstandingDate:'',payments:(loan.payments||[]).map(p=>({...p,planned:false}))},asOf):null;
    return {endDate:loan.endDate||'',termReached:date(loan.endDate)&&asOf>=loan.endDate,
      awaitingConfirmation:planned.filter(p=>p.date<=asOf).length,nextDue:planned.find(p=>p.date>asOf)?.date||'',projection};
  }
  function repayment(loan,current=today()){
    const rows=[...(loan.payments||[])].sort((a,b)=>String(a.date).localeCompare(String(b.date)));
    const paid=rows.filter(r=>!r.planned),left=rows.filter(r=>r.planned);
    const sum=(list,key)=>list.some(r=>amount(r[key])===null)?null:
      list.reduce((n,r)=>n+Math.round(Number(r[key])*100),0)/100;
    const end=loan.endDate||rows.at(-1)?.date;
    const projected={...loan,outstandingDate:'',payments:rows.map(r=>({...r,planned:false}))};
    const complete=!!rows.length&&date(end)&&rows.every(r=>date(r.date)&&r.date<=end&&(r.planned||r.date<=current))
      &&position(projected,end).capital===0;
    const result={rows,complete,paid:paid.length,remaining:left.length,paidTotal:sum(paid,'total'),
      next:left.find(r=>r.date>current),pending:left.filter(r=>r.date<=current).length,end};
    if(!complete)return result;
    const capital=round(Number(loan.initialCapital)-sum(paid,'capital'));
    // Use bank balances for the uninterrupted sequence of confirmed payments.
    const last=paid.at(-1);
    result.capital=last?.bankBalance!=null&&rows[paid.length-1]===last?Number(last.bankBalance):capital;
    result.total=sum(left,'total');
    result.insurance=sum(left,'insurance');
    result.interest=round(result.total-result.capital-result.insurance);
    if(result.interest<0)result.complete=false;
    result.share=round(result.total*Number(loan.professionalPercent)/100);
    return result;
  }
  function funding(loan,asOf){
    const year=asOf.slice(0,4);
    const share=amount(loan.professionalPercent);
    const empty={deposit:0,instalments:0,interest:0,insurance:0};
    if(share===null||share>100||!date(loan.startDate)||loan.startDate>asOf)return empty;
    const prorate=cents=>Math.round(cents*share/100);
    const cents=value=>Math.round(Number(value)*100);
    const deposit=loan.startDate.startsWith(year)&&amount(loan.privateDeposit)!==null?prorate(cents(loan.privateDeposit)):0;
    const result={...empty,deposit:deposit/100};
    if(!['private','reimbursed'].includes(loan.fundingMode))return result;
    let balance=cents(loan.initialCapital),paid=0,insurance=0,principal=0;
    if(amount(loan.initialCapital)===null)return {...result,incomplete:true};
    const sorted=[...(loan.payments||[])].sort((a,b)=>String(a.date).localeCompare(String(b.date)));
    for(const p of sorted){
      if(p.planned||p.date>asOf)continue;
      if(!date(p.date)||p.date<loan.startDate||[p.total,p.capital,p.interest,p.insurance].some(x=>amount(x)===null)
        ||Math.abs(cents(p.total)-cents(p.capital)-cents(p.interest)-cents(p.insurance))>1)return {...result,incomplete:true};
      const next=p.bankBalance==null?balance-cents(p.capital):cents(p.bankBalance);
      if(!Number.isFinite(next)||next<0||Math.abs(balance-next-cents(p.capital))>1)return {...result,incomplete:true};
      if(p.date.startsWith(year)){
        paid+=cents(p.total);
        insurance+=cents(p.insurance);
        principal+=prorate(balance)-prorate(next);
      }
      balance=next;
    }
    // Allocate cents against the change in rounded professional debt.
    const interest=prorate(paid)-principal-prorate(insurance);
    if(interest<0)return {...result,incomplete:true};
    return {...result,instalments:prorate(paid)/100,interest:interest/100,insurance:prorate(insurance)/100};
  }
  global.BastLoans=Object.freeze({amount,today,balanceDate,position,summarize,timeline,repayment,funding});
})(globalThis);
