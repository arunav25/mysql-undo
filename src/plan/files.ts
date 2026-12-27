import { removeIfSame, writePrivateFile } from './private-file.js';
import { serializePlan } from './serialize.js';
import type { Plan } from './types.js';

export { writePrivateFile } from './private-file.js';

/**
 * Writes the plan file and the SQL text, both 0600 and never overwriting. If the second cannot be created, the first is
 * removed, but only if this call created it. A file that existed before is never touched.
 */
export async function writePlanFiles(plan: Plan, paths: { plan: string; sql: string }): Promise<void> {
  const planText = serializePlan(plan);
  const first = await writePrivateFile(paths.sql, plan.sql.endsWith('\n') ? plan.sql : `${plan.sql}\n`);
  try {
    await writePrivateFile(paths.plan, planText);
  } catch (err) {
    await removeIfSame(paths.sql, first);
    throw err;
  }
}
