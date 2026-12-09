import {DatabaseSync} from 'node:sqlite';
import {parentPort,workerData} from 'node:worker_threads';

const DAY = 86_400_000;
const PAGE_SIZE = 50;
const columns = ['symbol','barTime','side','triggerPrice','earlyTime','earlyPrice',
 'confirmedTime','confirmedPrice','status','improvementBps','leadMs'];

class ComparisonStore {
 constructor(path) {
  this.db = new DatabaseSync(path);
  try {
   this.db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS entries (
     symbol TEXT NOT NULL, barTime INTEGER NOT NULL, side TEXT NOT NULL, triggerPrice REAL,
     earlyTime INTEGER, earlyPrice REAL, confirmedTime INTEGER, confirmedPrice REAL,
     status TEXT NOT NULL, improvementBps REAL, leadMs INTEGER,
     PRIMARY KEY(symbol,barTime,side)
    );
    CREATE INDEX IF NOT EXISTS entries_by_time ON entries(barTime DESC,symbol,side);
    UPDATE entries SET status='INCOMPLETE' WHERE status='PENDING';
   `);
   this.save = this.db.prepare(`
    INSERT INTO entries (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})
    ON CONFLICT(symbol,barTime,side) DO UPDATE SET
      earlyTime=coalesce(entries.earlyTime,excluded.earlyTime),
      earlyPrice=coalesce(entries.earlyPrice,excluded.earlyPrice),
      confirmedTime=coalesce(entries.confirmedTime,excluded.confirmedTime),
      confirmedPrice=coalesce(entries.confirmedPrice,excluded.confirmedPrice),
      status=CASE WHEN entries.status='INCOMPLETE' THEN 'INCOMPLETE' ELSE excluded.status END,
      improvementBps=CASE WHEN entries.status!='INCOMPLETE' THEN excluded.improvementBps END,
      leadMs=CASE WHEN entries.status!='INCOMPLETE' THEN excluded.leadMs END
     WHERE entries.status='PENDING' OR (entries.status='INCOMPLETE' AND excluded.confirmedTime IS NOT NULL)
   `);
  } catch (error) {
   this.db.close();
   throw error;
  }
 }
 write(row) {
  this.save.run(...columns.map(key=>row[key] ?? null));
 }
 read({symbol,days,page},now=Date.now()) {
  const where = 'WHERE barTime>=? AND barTime<=?' + (symbol==='ALL' ? '' : ' AND symbol=?');
  const values = [now-days*DAY,now];
  if (symbol!=='ALL') values.push(symbol);
  const {total,...summary} = this.db.prepare(`
   SELECT count(*) AS total,
    count(*) FILTER (WHERE status='CONFIRMED') AS matched,
    count(*) FILTER (WHERE status='WITHDRAWN') AS withdrawn,
    count(*) FILTER (WHERE status='CONFIRMED_ONLY') AS confirmedOnly,
    count(*) FILTER (WHERE status='INCOMPLETE') AS incomplete,
    count(*) FILTER (WHERE status='PENDING') AS pending,
    avg(improvementBps) FILTER (WHERE status='CONFIRMED') AS averageImprovementBps,
    avg(leadMs) FILTER (WHERE status='CONFIRMED') AS averageLeadMs
   FROM entries ${where}
  `).get(...values);
  const settledEarly = summary.matched + summary.withdrawn;
  summary.confirmationRate = settledEarly ? 100*summary.matched/settledEarly : null;
  const currentPage = Math.min(page,Math.max(1,Math.ceil(total/PAGE_SIZE)));
  const rows = this.db.prepare(`SELECT * FROM entries ${where}
   ORDER BY barTime DESC,symbol,side LIMIT ? OFFSET ?`).all(...values,PAGE_SIZE,(currentPage-1)*PAGE_SIZE);
  const symbols = this.db.prepare('SELECT DISTINCT symbol FROM entries ORDER BY symbol').all().map(r=>r.symbol);
  return {symbol,days,page:currentPage,pageSize:PAGE_SIZE,total,rows,summary,symbols,updatedAt:now};
 }
}

// Only opportunity transitions cross into this worker. Ticks and order dispatch never wait on SQLite.
let store, retry;
const unsaved = [];
function flush() {
 store ??= new ComparisonStore(workerData.path);
 while (unsaved.length) {
  store.write(unsaved[0]);
  unsaved.shift();
 }
 clearTimeout(retry);
 retry = null;
}
function retryWrites() {
 if (!retry) {
  retry = setTimeout(()=>{
   retry = null;
   try { flush(); } catch { retryWrites(); }
  },3000);
  retry.unref();
 }
}

parentPort.on('message',message=>{
 try {
  if (message.op==='write') unsaved.push(message.row);
  flush();
  if (message.op==='read') parentPort.postMessage({id:message.id,result:store.read(message.query)});
 } catch (error) {
  if (message.op!=='end') retryWrites();
  if (message.op==='read') parentPort.postMessage({id:message.id,error:error.message});
  if (message.op==='end') console.error('OCC entry comparison:',error.message);
 } finally {
  if (message.op==='end') {
   clearTimeout(retry);
   store?.db.close();
   parentPort.close();
  }
 }
});
