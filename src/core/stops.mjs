import { CodotError } from './errors.mjs';

// Cancellation retires a task, but cannot by itself stop an external writer.
// Retain each scope and seat until its exact revision receives a stop receipt.
export class StopHolds {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS stop_holds (
      task_id TEXT NOT NULL, revision INTEGER NOT NULL, seat TEXT NOT NULL,
      project_id TEXT NOT NULL, requested_at TEXT NOT NULL, scope TEXT NOT NULL,
      confirmed_seq INTEGER, PRIMARY KEY(task_id,revision,seat)
    );
    CREATE INDEX IF NOT EXISTS idx_pending_stops ON stop_holds(seat) WHERE confirmed_seq IS NULL;`);
  }

  pending(projectId = null) {
    const rows = this.db.prepare(`SELECT task_id,revision,seat,project_id,requested_at,scope
      FROM stop_holds WHERE confirmed_seq IS NULL AND (? IS NULL OR project_id=?)
      ORDER BY requested_at,task_id,seat`).all(projectId,projectId);
    return rows.map(({scope,...row}) => ({...row,...JSON.parse(scope)}));
  }

  seats() {
    return new Set(this.db.prepare('SELECT seat FROM stop_holds WHERE confirmed_seq IS NULL').all().map(r=>r.seat));
  }

  has(taskId) {
    return !!this.db.prepare('SELECT 1 FROM stop_holds WHERE task_id=? AND confirmed_seq IS NULL').get(taskId);
  }

  required(task, type, from) {
    if (!['RUNNING','REWORK'].includes(task.status)) return [];
    const {task_id,revision,allowed_paths,assignees} = task;
    const {track_outputs,resource_locks} = this.store.writeDeclaration(task);
    if (assignees.length === 1 && !allowed_paths.length && !track_outputs.length && !resource_locks.length) return [];
    const active = this.db.prepare(`SELECT DISTINCT sender FROM messages
      WHERE task_id=? AND revision=? AND type IN ('ACK','PROGRESS')
      EXCEPT SELECT sender FROM messages WHERE task_id=? AND revision=? AND type IN ('RESULT','BLOCKED')`)
      .all(task_id,revision,task_id,revision).map(r=>r.sender);
    return assignees.filter(id => (type !== 'BLOCKED' || id !== from) &&
      (active.includes(id) || active.includes('relay') && !this.store.hasResult(task,id)));
  }

  reserve(task, type, from) {
    const seats = this.required(task,type,from);
    if (!seats.length) return [];
    const {task_id,revision,project_id} = task;
    const scope = JSON.stringify(this.store.writeDeclaration(task));
    const at = new Date().toISOString();
    const insert = this.db.prepare(`INSERT INTO stop_holds
      (task_id,revision,seat,project_id,requested_at,scope) VALUES (?,?,?,?,?,?)`);
    for (const seat of seats) {
      insert.run(task_id,revision,seat,project_id,at,scope);
      this.db.prepare(`UPDATE agents SET status='STOPPING',activity_scope='CODOT',current_task_id=?,
        activity_project=?,activity_label=? WHERE id=? AND activity_scope!='OTHER'`)
        .run(task_id,project_id,'等待停写确认：'+task_id,seat);
    }
    return seats;
  }

  // The caller validates the actor. Receipt and release share its transaction.
  confirm(task, seat, from, source, message_id) {
    const {task_id,revision,project_id,workspace_root} = task;
    const row = this.db.prepare(`SELECT confirmed_seq FROM stop_holds
      WHERE task_id=? AND revision=? AND seat=?`).get(task_id,revision,seat);
    if (!row) return null;
    let id = message_id;
    if (id != null) {
      if (typeof id !== 'string' || !id.trim())
        throw new CodotError('INVALID_MESSAGE_ID','Use a nonempty message_id.');
      id = id.trim();
    }
    if (row.confirmed_seq) {
      if (id != null) {
        const reserved = this.db.prepare('SELECT 1 FROM assignment_requests WHERE message_id=?').get(id);
        const prior = this.db.prepare('SELECT seq,task_id,project_id,type,sender,revision,payload_json FROM messages WHERE message_id=?').get(id);
        const priorPayload = prior && JSON.parse(prior.payload_json);
        if (reserved || (prior && (prior.seq !== row.confirmed_seq || prior.task_id !== task_id ||
            prior.project_id !== project_id || prior.revision !== revision || prior.type !== 'STOPPED' ||
            prior.sender !== from || priorPayload?.seat !== seat)))
          throw new CodotError('MESSAGE_ID_CONFLICT','This message_id belongs to another event.',409);
      }
      return {duplicate:true,message:this.store.firstEvent(row.confirmed_seq - 1),task};
    }
    const receipt = this.store.insertMessage({
      message_id:id,task_id,revision,project_id,workspace_root,type:'STOPPED',from,to:['commander','relay'],
      payload:{seat,stopped:true,summary:seat+' 已确认停止写入。'},
    },source);
    if (receipt.duplicate) throw new CodotError('DUPLICATE_MESSAGE_ID','Stop receipt message ID already used.',409);
    this.db.prepare(`UPDATE stop_holds SET confirmed_seq=?,scope='{}'
      WHERE task_id=? AND revision=? AND seat=?`).run(receipt.message.seq,task_id,revision,seat);
    this.db.prepare(`UPDATE agents SET status='IDLE',activity_scope='IDLE',activity_label='',
      activity_project=NULL,current_task_id=NULL WHERE id=? AND current_task_id=? AND status='STOPPING'`)
      .run(seat,task_id);
    this.store.reconcileSeats();
    return receipt;
  }
}
