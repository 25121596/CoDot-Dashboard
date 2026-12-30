import { CodotError } from './errors.mjs';

// The task row only represents the current revision. Keep comparison tied to
// immutable receipts and their original manifest, including after a rework.
export function revisionReport(service,{project_id,task_id,revision,search=''}) {
  const db=service.store.db;
  if(typeof project_id!=='string'||!project_id)throw new CodotError('PROJECT_REQUIRED','请选择项目');
  if(task_id===undefined){
    if(typeof search!=='string')throw new CodotError('INVALID_SEARCH','请输入任务 ID');
    return db.prepare(`SELECT task_id,revision,max(seq) AS seq FROM messages
      WHERE project_id=? AND type='RESULT' AND instr(lower(task_id),lower(?))>0
      GROUP BY task_id,revision ORDER BY seq DESC LIMIT 100`).all(project_id,search);
  }
  if(typeof task_id!=='string'||!Number.isSafeInteger(revision)||revision<1)
    throw new CodotError('INVALID_REVISION','请指定任务及修订');
  const rows=db.prepare(`SELECT seq,type,sender,timestamp,payload_json FROM messages
    WHERE project_id=? AND task_id=? AND revision=? AND type IN ('RESULT','REVIEW')
    ORDER BY seq`).all(project_id,task_id,revision);
  if(!rows.some(r=>r.type==='RESULT'))throw new CodotError('NO_RESULT','该项目下没有对应交付',404);
  const manifest=service.ledger.get(task_id,revision);
  const receipts=rows.map(({payload_json,...ref})=>{
    const {evidence,risks,artifacts,verdict,issues,notes}=JSON.parse(payload_json);
    return {...ref,evidence,risks,artifacts,verdict,issues,notes};
  });
  return {project_id,task_id,revision,receipts,
    outputs:manifest?.project===project_id?manifest.manifest.outputs||[]:[]};
}
