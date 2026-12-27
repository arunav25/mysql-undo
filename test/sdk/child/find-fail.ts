// Runs one failing find() so a test can read the real stdout and stderr.
import { createUndo } from '../../../src/index.js';

const uri = process.env.CHILD_URI ?? '';
const undo = createUndo({ uri });
try {
  await undo.find({ table: 'db.t', since: '1m' });
} catch (err) {
  console.log(`caught ${(err as Error).name}`);
  console.error(String((err as Error).message));
}
await undo.close();
