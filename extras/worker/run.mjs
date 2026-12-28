import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {parseArgs} from 'node:util';
import {runWorker} from './worker.mjs';

const {values}=parseArgs({options:{
  agent:{type:'string'},profile:{type:'string'},once:{type:'boolean'},'data-dir':{type:'string'},port:{type:'string'}
}});
if(!values.profile||!values.agent)throw Error('Use node run.mjs --agent ID --profile FILE [--once]');
const dir=values['data-dir']||process.env.CODOT_DATA_DIR||(process.platform==='win32'
  ?path.join(process.env.LOCALAPPDATA,'codot'):path.join(os.homedir(),'.codot'));
const token=fs.readFileSync(path.join(dir,'auth.token'),'utf8').trim();
const cfg=path.join(dir,'config.json');
const port=Number(values.port||process.env.CODOT_PORT||(fs.existsSync(cfg)&&JSON.parse(fs.readFileSync(cfg,'utf8')).port)||4782);
if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid port');
await runWorker(async(method,url,args)=>{
  const res=await fetch('http://127.0.0.1:'+port+url,{method,redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args)});
  const data=await res.json();
  if(!res.ok)throw Error(data.message||'HTTP '+res.status);
  return data;
},values);
