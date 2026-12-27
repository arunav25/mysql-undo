import type { Ctx, Outcome } from '../context.js';
import type { DoctorArgs } from '../options.js';
import { doctorText } from '../render-text.js';

export async function doctorCommand(args: DoctorArgs, ctx: Ctx): Promise<Outcome> {
  const { undo } = await ctx.connect(args);
  const result = await undo.doctor();
  ctx.say(doctorText(result));
  const failed = result.checks.filter((c) => c.status === 'fail');
  // A missing privilege is a connection-class problem (4). A setting that must change is a refusal (2).
  const exitCode = failed.length === 0 ? 0 : failed.some((c) => c.kind === 'privilege') ? 4 : 2;
  return { exitCode, result };
}
