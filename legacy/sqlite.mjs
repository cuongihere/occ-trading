import Database from 'better-sqlite3';
export class DatabaseSync extends Database{
 constructor(path,options={}){super(path,{readonly:options.readOnly??false});}
}
