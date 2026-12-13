(function(global){
  'use strict';
  function check(ok,message){if(!ok)throw new Error(message);}
  function cents(value){
    const s=String(value??'').replace(/\s|€|EUR/gi,'');
    const n=s.includes(',')?s.replace(/\.(?=\d{3}(?:\.|,))/g,'').replace(',','.'):s;
    check(/^\d+(?:\.\d{1,2})?$/.test(n)&&Number(n)<1e10,'Montant manquant ou invalide.');
    return Math.round(Number(n)*100);
  }
  function iso(value){
    const s=String(value).trim(),m=s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
    const d=m?[m[3],m[2].padStart(2,'0'),m[1].padStart(2,'0')].join('-'):s;
    check(/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().startsWith(d),'Date invalide. Utilisez JJ/MM/AAAA.');
    return d;
  }
  function monthly(first,index){
    const [y,m,d]=iso(first).split('-').map(Number);
    return new Date(Date.UTC(y,m-1+index,Math.min(d,new Date(Date.UTC(y,m+index,0)).getUTCDate()))).toISOString().slice(0,10);
  }
  function validate(rows,initial){
    check(rows.length>0&&rows.length<=1200&&initial>0,'Échéancier vide ou trop long.');
    let balance=initial;
    rows.forEach((r,i)=>{
      const error='Échéance '+(i+1)+' incohérente. Vérifiez le capital, les intérêts, le total et l’assurance.';
      check(r.total>0&&Math.abs(r.total-r.capital-r.interest-r.insurance)<=(r.bankBalance==null?0:1),error);
      balance-=r.capital;
      if(r.bankBalance!=null){
        check(Math.abs(balance-r.bankBalance)<=1,error);
        balance=r.bankBalance;
      }
      check(balance>=0&&(!i||(!r.date&&!rows[i-1].date)||(r.date&&rows[i-1].date&&r.date>rows[i-1].date)),error);
    });
    check(balance===0,'Le tableau doit être complet et se terminer à zéro.');
    return {rows,initial};
  }
  function parsePdf(text){
    const t=text.replace(/\s+/g,' ');
    const amount=t.match(/Montant à financer\s*:\s*([\d., ]+)EUR/i);
    const count=t.match(/Nombre d.échéances?\s*:\s*(\d+)/i);
    check(amount&&count&&/Solde Capital/i.test(t)&&/Mensuel/i.test(t),'Format PDF non reconnu. Utilisez un tableau Alpha Credit avec texte ou le modèle Excel/CSV.');
    const rows=[];
    for(const match of t.matchAll(/\b(\d+)\s+(?:(\d{2}\/\d{2}\/\d{4})\s+)?((?:[\d.]+,\d{2}\s*EUR\s*){6})/gi)){
      check(+match[1]===rows.length+1,'Numérotation du tableau bancaire incohérente.');
      const [total,capital,bankBalance,interest]=match[3].match(/[\d.]+,\d{2}/g).map(cents);
      rows.push({total,capital,bankBalance,interest,insurance:0,date:match[2]?iso(match[2]):''});
    }
    check(rows.length===+count[1],'Échéancier PDF incomplet. Vérifiez les pages du tableau.');
    return {...validate(rows,cents(amount[1])),label:/ALPHA CREDIT/i.test(t)?'Alpha Credit':'Emprunt',hasInsurance:false};
  }
  function parseSheet(matrix){
    const [header,...lines]=matrix;
    check(header&&lines.length,'Tableau vide.');
    const names=header.map(v=>String(v).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s*\(?(eur|€)\)?$/,''));
    const col=(...keys)=>names.findIndex(n=>keys.includes(n));
    const d=col('date','date echeance',"date d'echeance"),a=col('total','mensualite','mensualite totale','echeance'),c=col('capital','capital rembourse','capital paye'),e=col('interets','interet','interets payes'),s=col('assurance','assurance / frais','assurance incluse');
    check(Math.min(a,c,e)>=0,'En-têtes requis en première ligne : Mensualité, Capital, Intérêts. Date et Assurance facultatives.');
    const rows=lines.filter(line=>line.some(v=>String(v??'').trim())).map(line=>({
      date:d<0||!line[d]?'':iso(line[d]),total:cents(line[a]),capital:cents(line[c]),interest:cents(line[e]),insurance:s<0?0:cents(line[s])
    }));
    return {...validate(rows,rows.reduce((sum,r)=>sum+r.capital,0)),label:'Emprunt',hasInsurance:s>=0};
  }
  async function read(file){
    check(file.size<=15000000,'Fichier limité à 15 Mo.');
    const buffer=await file.arrayBuffer();
    if(/\.pdf$/i.test(file.name)){
      const pdf=await import('../../vendor/pdf.js');
      pdf.GlobalWorkerOptions.workerSrc=new URL('js/vendor/pdf-worker.js',document.baseURI).href;
      const doc=await pdf.getDocument({data:buffer,isEvalSupported:false}).promise;
      try{
        let text='';
        for(let i=1;i<=doc.numPages;i++){
          const page=await doc.getPage(i);
          text+=' '+(await page.getTextContent()).items.map(item=>item.str).join(' ');
        }
        return parsePdf(text);
      }finally{await doc.destroy();}
    }
    if(!global.XLSX)await new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='js/vendor/xlsx.js';script.onload=resolve;script.onerror=reject;document.head.append(script);
    });
    const csv=/\.csv$/i.test(file.name);
    const book=XLSX.read(csv?new TextDecoder().decode(buffer):buffer,{type:csv?'string':'array',raw:true,cellDates:false,dateNF:'yyyy-mm-dd',sheets:0});
    const sheet=book.Sheets[book.SheetNames[0]];
    const range=XLSX.utils.decode_range(sheet['!ref']||'A1');
    check(range.e.r<=1200&&range.e.c<100,'Feuille trop grande.');
    // Excel stores dates as day numbers. Avoid converting midnight through UTC.
    const matrix=XLSX.utils.sheet_to_json(sheet,{header:1,defval:'',blankrows:false});
    const dateColumn=matrix[0]?.findIndex(v=>/^date\b/i.test(String(v).trim()));
    if(!csv&&dateColumn>=0){
      for(const row of matrix.slice(1)){
        const serial=row[dateColumn];
        if(typeof serial==='number')row[dateColumn]=XLSX.SSF.format('yyyy-mm-dd',serial,{date1904:!!book.Workbook?.WBProps?.date1904});
      }
    }
    return parseSheet(matrix);
  }
  global.BastLoanImport={read,monthly,parsePdf,parseSheet,cents};
})(globalThis);
