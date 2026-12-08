import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';

const [dbPath, afterRows] = process.argv.slice(2);
const db = new Database(dbPath);
let updates = 0;
db.function('kill_after_rows', () => {
  updates++;
  if (updates >= Number(afterRows)) process.kill(process.pid, 'SIGKILL');
  return null;
});
db.exec('CREATE TEMP TRIGGER kill_mid_migration AFTER UPDATE OF ref_message_id ON main.session_items BEGIN SELECT kill_after_rows(); END;');
initSchema(db);
process.stdout.write('migration finished without being killed\n');
