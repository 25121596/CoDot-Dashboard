// LCS over just the changed middle. Keep huge rewrites bounded by falling
// back to a replacement hunk; equal prefixes and suffixes still align.
export function lineChanges(left,right){
  const lines=text=>text.match(/[^\n]*\n|[^\n]+$/g)||[];
  const a=lines(left),b=lines(right);
  let start=0,m=a.length,n=b.length;
  while(start<m&&start<n&&a[start]===b[start])start++;
  while(m>start&&n>start&&a[m-1]===b[n-1]){m--;n--}
  const cells=(m-start+1)*(n-start+1);
  const aligned=cells<=1500000;
  const width=n-start+1;
  const index=(i,j)=>(i-start)*width+j-start;
  const dp=aligned?new Uint32Array(cells):null;
  if(dp)for(let i=m-1;i>=start;i--)for(let j=n-1;j>=start;j--){
    dp[index(i,j)]=a[i]===b[j]?dp[index(i+1,j+1)]+1:
      Math.max(dp[index(i+1,j)],dp[index(i,j+1)]);
  }
  let i=start,j=start,added=0,removed=0;
  const rows=[];
  while(i<m||j<n){
    if(i<m&&j<n&&a[i]===b[j]){i++;j++;continue}
    const drop=j>=n||i<m&&(!dp||dp[index(i+1,j)]>=dp[index(i,j+1)]);
    const line=drop?a[i++]:b[j++];
    if(drop)removed++;else added++;
    if(rows.length<400)rows.push({drop,no:drop?i:j,line:line.endsWith('\n')?line.slice(0,-1):line+' ⟪无行尾换行⟫'});
  }
  return {rows,added,removed,aligned};
}

export function metricChanges(a,b){
  const rows=[];
  function visit(x,y,key,depth){
    if(rows.length>=150||depth>10)return;
    if(Number.isFinite(x)&&Number.isFinite(y)&&x!==y)rows.push([key,x,y,Number((y-x).toPrecision(8))]);
    if(x&&y&&typeof x==='object'&&typeof y==='object'&&Array.isArray(x)===Array.isArray(y)){
      for(const k of Object.keys(x))if(Object.hasOwn(y,k))visit(x[k],y[k],key+'/'+k.replaceAll('~','~0').replaceAll('/','~1'),depth+1);
    }
  }
  try{visit(JSON.parse(a),JSON.parse(b),'',0)}catch{}
  return rows;
}

export function outputChanges(before,after){
  const old=new Map(before.map(x=>[x.name,x.hash]));
  const current=new Map(after.map(x=>[x.name,x.hash]));
  return [...new Set([...old.keys(),...current.keys()])].map(name=>({
    name,change:!old.has(name)?'新增':!current.has(name)?'移除':old.get(name)===current.get(name)?'相同':'变化'
  }));
}

function receiptText(row){
  return [row.type==='REVIEW'?(row.sender==='commander'?'终审':'首验')+' '+row.verdict:'交付',row.sender,
    row.artifacts?.length?'产物 '+JSON.stringify(row.artifacts):'',
    row.evidence,row.risks?'风险 '+row.risks:'',row.issues?.length?'问题 '+JSON.stringify(row.issues):'',
    row.notes!==row.evidence?row.notes:''].filter(Boolean).join('\n');
}

export function diffMarkup(a,b,e){
  if(a===b)return '<p>内容相同</p>';
  const {rows,added,removed,aligned}=lineChanges(a,b);
  const metrics=metricChanges(a,b);
  const deltas=metrics.length?`<h3>JSON 数值变化 · B − A</h3>
    ${metrics.map(([key,x,y,d])=>`<div class="lab-line"><code>${e(key||'/')}</code><span>${x} → ${y}　(${d>0?'+':''}${d})</span></div>`).join('')}
    <small>按相同路径比较，最多 150 项、10 层。</small>`:'';
  return `${deltas}<h3>变更行　<span class="lab-ok">+${added}</span>　<span class="lab-warn">−${removed}</span></h3>
    <small>− 为 A 的行号，+ 为 B 的行号${aligned?'':' · 大段改动按整块替换'}${added+removed>rows.length?' · 只展示前 400 行':''}</small>
    <pre class="lab-diff">${rows.map(({drop,no,line})=>`<span class="${drop?'lab-del':'lab-add'}">${drop?'−':'+'} ${no}　${e(line)}</span>`).join('')}</pre>`;
}

export function reportMarkup(pair,e){
  const records=pair.map((r,i)=>`<details ${pair.length===1?'open':''}><summary>${i?'B':'A'} · ${e(r.task_id)} · r${r.revision}</summary>
      ${r.receipts.map(x=>`<small>#${x.seq} · ${e(x.timestamp)}</small><pre>${e(receiptText(x))}</pre>`).join('')}
      ${r.outputs.map(f=>`<pre>${e(f.name)}　${e(f.hash)}</pre>`).join('')}</details>`).join('');
  if(pair.length===1)return records;
  const [a,b]=pair;
  const files=outputChanges(a.outputs,b.outputs);
  const texts=pair.map(r=>r.receipts.map(receiptText).join('\n\n'));
  return `<h3>跟踪输出 · 按路径和 SHA-256 核对</h3>
    ${files.map(f=>`<div class="lab-line"><code>${e(f.name)}</code><b>${f.change}</b></div>`).join('')||'<small>两次交付均无跟踪输出。</small>'}
    <div class="lab-columns">${records}</div>
    <h3>交付与审核记录</h3>${diffMarkup(...texts,e)}`;
}

export async function readLocal(file){
  const image=/\.(png|webp|jpe?g)$/i.test(file.name);
  if(file.size>(image?12*1024*1024:512*1024))throw Error('图片上限 12 MiB，文本上限 512 KiB。');
  const bytes=await file.arrayBuffer();
  const sha=await crypto.subtle.digest('SHA-256',bytes);
  const hash=Array.from(new Uint8Array(sha),n=>n.toString(16).padStart(2,'0')).join('');
  if(image){
    const bmp=await createImageBitmap(file);
    const {width,height}=bmp;
    bmp.close();
    return {image:true,width,height,hash,file};
  }
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  if(text.includes('\0'))throw Error('请选择 UTF-8 文本或 PNG、JPEG、WebP 图片。');
  return {text,hash};
}
