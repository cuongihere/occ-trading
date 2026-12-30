import {DatabaseSync} from 'node:sqlite';
import {validateLiveConfig,defaultLiveConfig} from './futures-sizing.mjs';

const symbolOK=s=>typeof s==='string'&&/^[A-Z0-9]{2,20}USDT$/.test(s);
export function openTests(path){
 const db=new DatabaseSync(path);
 db.exec(`CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT DEFAULT '',pin INTEGER DEFAULT 0,payload TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS watched(symbol TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS migration(k TEXT PRIMARY KEY);`);
 const list=()=>({saved:db.prepare('SELECT * FROM runs ORDER BY pin DESC,id DESC').all().map(r=>({...JSON.parse(r.payload),id:r.id,name:r.name,pin:!!r.pin})),watch:db.prepare('SELECT symbol FROM watched ORDER BY symbol').all().map(r=>r.symbol)});
 function save({x,net,dd,total,wins},name){
  if(!symbolOK(x.symbol)||![net,dd,total,wins,x.capital,x.start,x.end].every(Number.isFinite)||x.capital<=0||x.end<=x.start||
   !Object.keys(defaultLiveConfig).every(k=>Object.hasOwn(x.config,k)))throw Error('Kết quả test không hợp lệ');
  x.config=validateLiveConfig(x.config);
  const payload=JSON.stringify({x,net,dd,total,wins});
  if(payload.length>3500)throw Error('Bộ test quá lớn');
  db.prepare('INSERT INTO runs(payload,name) VALUES (?,?)').run(payload,name);
 }
 function update(p){
  const name=String(p.name||'').trim().slice(0,64);
  db.exec('BEGIN IMMEDIATE');
  try{
   switch(p.op){
    case 'add':save(p.run,name);break;
    case 'import':
     for(const run of p.runs.slice(0,20).reverse()){
      const k=JSON.stringify(run);
      if(db.prepare('INSERT OR IGNORE INTO migration VALUES (?)').run(k).changes)save(run,'');
     }break;
    case 'pin':db.prepare('UPDATE runs SET pin=? WHERE id=?').run(p.pin?1:0,p.id);break;
    case 'rename':db.prepare('UPDATE runs SET name=? WHERE id=?').run(name,p.id);break;
    case 'delete':db.prepare('DELETE FROM runs WHERE id=?').run(p.id);break;
    case 'clear':db.exec('DELETE FROM runs WHERE pin=0');break;
    case 'watch':
     if(!symbolOK(p.symbol))throw Error('Sai mã');
     db.prepare(p.remove?'DELETE FROM watched WHERE symbol=?':'INSERT OR IGNORE INTO watched VALUES (?)').run(p.symbol);break;
    default:throw Error('Thao tác không hợp lệ');
   }
   db.exec('DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE pin=0 ORDER BY id DESC LIMIT -1 OFFSET 100); COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  return list();
 }
 return {list,update,close:()=>db.close()};
}
