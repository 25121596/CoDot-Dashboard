import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';

// Release installers intentionally omit extras. Source checkouts run both suites.
// CI also requires the worker to be present, so its accidental removal is visible.
const suites=['./tests/*.test.mjs'];
if (process.argv.includes('--with-worker') || existsSync('extras/worker'))
  suites.push('./extras/worker/*.test.mjs');
const result=spawnSync(process.execPath,['--test',...suites],{stdio:'inherit'});
if(result.error)throw result.error;
process.exitCode=result.status??1;
