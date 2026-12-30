import { DynamoStore } from '../store/dynamo.js';
import { exportNotesJob } from './exportNotesJob.js';
import { DynamoTaskTable } from './tables.js';

const tableName = process.env['TABLE_NAME'];
if (!tableName) throw new Error('Missing environment variable TABLE_NAME');
const store = new DynamoStore(tableName);

/** The durable function behind `export_notes`. One execution per task, named after the task. */
export const handler = exportNotesJob({
  table: new DynamoTaskTable(tableName),
  listNotes: (userId, limit) => store.listNotes(userId, limit),
  workSeconds: Number(process.env['WORK_SECONDS'] ?? 60),
});
