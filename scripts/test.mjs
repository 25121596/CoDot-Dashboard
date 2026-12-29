import {spawnSync} from 'node:child_process';
import {existsSync,readdirSync} from 'node:fs';

// Release installers intentionally omit extras. Source checkouts run both suites.
// CI also requires the worker to be present, so its accidental removal is visible.
const suites=['tests'];
if (process.argv.includes('--with-worker') || existsSync('extras/worker')) suites.push('extras/worker');
const files=suites.flatMap(dir=>{
  const names=existsSync(dir) ? readdirSync(dir,{withFileTypes:true})
    .filter(entry=>entry.isFile() && entry.name.endsWith('.test.mjs')).map(entry=>entry.name).sort() : [];
  if (!names.length) throw new Error('Missing test suite in '+dir);
  return names.map(name=>'./'+dir+'/'+name);
});
const result=spawnSync(process.execPath,['--test',...files],{stdio:'inherit'});
if(result.error)throw result.error;
process.exitCode=result.status??1;
