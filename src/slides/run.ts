// `slides make`: copy the template, plan, build, notes, images, review, and print the new deck's link last.
// One run per deck, started by hand; its record and guard audit stay under the state dir's slides/<run id>/.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Io } from "../common/io.ts";
import { copyTemplate, readCopy, startRun, templateIdFrom, type SlidesRun } from "./template.ts";
import { readDataFolder, type ProjectData } from "./data.ts";
import { planDeck, type Plan } from "./plan.ts";
import { applyRequests, buildRequests, notesRequests } from "./build.ts";
import { placeImages } from "./images.ts";
import { reviewAndFix } from "./review.ts";

export interface MakeOptions {
  template: string;
  data: string;
  title?: string;
  slides?: number;
  dryRun?: boolean;
}

export const deckLink = (id: string) => `https://docs.google.com/presentation/d/${id}/edit`;

function printPlan(plan: Plan, io: Io) {
  io.out(`Plan: ${plan.title} (${plan.slides.length} slides)`);
  plan.slides.forEach((s, i) => {
    io.out(`${i + 1}. [${s.kind}] ${s.title}${s.subtitle ? ` - ${s.subtitle}` : ""}${s.image ? ` (image ${s.image})` : ""}${s.table ? ` (table ${s.table})` : ""}`);
    for (const b of s.bullets) io.out(`   - ${b}`);
  });
}

export async function makeDeck(o: MakeOptions, io: Io): Promise<number> {
  const templateId = templateIdFrom(o.template);
  const data = readDataFolder(o.data);
  for (const w of data.warnings) io.err(`slides: ${w}`);
  if (data.skipped.length) io.err(`slides: not used: ${data.skipped.join(", ")}`);
  const run = startRun(io.env, templateId);
  const record: Record<string, unknown> = { template_id: templateId, started_at: new Date().toISOString(), dry_run: !!o.dryRun, guard_audit: run.audit };
  const save = () => writeFileSync(join(run.dir, "run.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  try {
    if (o.dryRun) {
      const deck = await readCopy(run, { template: true });
      const plan = await planDeck({ deck, data, slides: o.slides, env: io.env });
      record.slide_count = plan.slides.length;
      printPlan(plan, io);
      record.outcome = "done";
      return 0;
    }
    const issues = await build(run, o, data, io, record);
    record.open_issues = issues;
    record.outcome = "done";
    if (issues.length) io.out("Open issues:");
    for (const i of issues) io.out(`- ${i}`);
    io.out(deckLink(run.copyId!));
    return 0;
  } catch (e) {
    record.outcome = "error";
    record.error = (e as Error).message;
    throw e;
  } finally {
    record.copy_id = run.copyId ?? null;
    record.ended_at = new Date().toISOString();
    save();
  }
}

async function build(run: SlidesRun, o: MakeOptions, data: ProjectData, io: Io, record: Record<string, unknown>): Promise<string[]> {
  await copyTemplate(run, o.title);
  io.err(`slides: copied the template to ${deckLink(run.copyId!)}`);
  const deck = await readCopy(run);
  const plan = await planDeck({ deck, data, slides: o.slides, env: io.env });
  record.slide_count = plan.slides.length;
  io.err(`slides: planned ${plan.slides.length} slides`);
  await applyRequests(run, "build", buildRequests(plan, deck, data));
  const notes = notesRequests(plan, await readCopy(run, { after: true }));
  if (notes.requests.length) await applyRequests(run, "notes", notes.requests);
  io.err("slides: built the slides and speaker notes");
  const issues = notes.missing.length ? [`no speaker notes on slide ${notes.missing.join(", ")}: the read-back showed no notes placeholder`] : [];
  issues.push(...(await placeImages(run, plan, deck, data)));
  issues.push(...(await reviewAndFix(run, plan, io.fetch)));
  return issues;
}
