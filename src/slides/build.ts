// Plan -> Slides batchUpdate requests, all generated here; the model in a build run only passes them to
// update_presentation, and the guard lets through exactly these requests (by hash) on the copy only.
import { connectorRun, SLIDES, type Deck, type Layout, type SlidesRun } from "./template.ts";
import { readResults, requestsHash } from "./guard.ts";
import { TITLE_TYPES, type Plan, type PlanSlide } from "./plan.ts";
import type { ProjectData } from "./data.ts";

export type Request = Record<string, unknown>;

export const slideId = (i: number) => `qol_s${String(i + 1).padStart(2, "0")}`;

const ROLES = { title: TITLE_TYPES, subtitle: ["SUBTITLE"], body: ["BODY"], picture: ["PICTURE"] } as const;
export type Role = keyof typeof ROLES;

/** The layout placeholder that plays `role` (the first of its types), if any. */
export const placeholderFor = (l: Layout, role: Role) => l.placeholders.find((p) => (ROLES[role] as readonly string[]).includes(p.type));

/** Where a slide's image goes: the picture placeholder, else the body. */
export const imageRole = (l: Layout): Role => (placeholderFor(l, "picture") ? "picture" : "body");

export function buildRequests(plan: Plan, deck: Deck, data: ProjectData): Request[] {
  const layouts = new Map(deck.layouts.map((l) => [l.objectId, l]));
  const out: Request[] = [];
  plan.slides.forEach((s: PlanSlide, i) => {
    const l = layouts.get(s.layout)!;
    const id = slideId(i);
    const roles = (Object.keys(ROLES) as Role[]).filter((r) => placeholderFor(l, r));
    out.push({
      createSlide: {
        objectId: id,
        insertionIndex: i,
        slideLayoutReference: { layoutId: l.objectId },
        placeholderIdMappings: roles.map((r) => {
          const p = placeholderFor(l, r)!;
          return { layoutPlaceholder: { type: p.type, index: p.index }, objectId: `${id}_${r}` };
        }),
      },
    });
    const text: Partial<Record<Role, string>> = { title: s.title.trim(), subtitle: s.subtitle.trim(), body: s.bullets.map((b) => b.trim()).join("\n") };
    for (const r of roles) if (text[r]) out.push({ insertText: { objectId: `${id}_${r}`, insertionIndex: 0, text: text[r] } });
    const table = s.table ? data.tables.find((t) => t.name === s.table) : undefined;
    if (table) {
      const body = placeholderFor(l, "body")!;
      const tableId = `${id}_table`;
      const columns = Math.max(...table.rows.map((r) => r.length));
      out.push({ createTable: { objectId: tableId, elementProperties: { pageObjectId: id, size: body.size, transform: body.transform }, rows: table.rows.length, columns } });
      table.rows.forEach((row, rowIndex) =>
        row.forEach((cell, columnIndex) => {
          if (cell.trim()) out.push({ insertText: { objectId: tableId, cellLocation: { rowIndex, columnIndex }, insertionIndex: 0, text: cell.trim() } });
        }),
      );
    }
    // Empty placeholders go, except the one the image phase fills.
    const keep = s.image ? imageRole(l) : null;
    for (const r of roles) if (!text[r] && r !== keep) out.push({ deleteObject: { objectId: `${id}_${r}` } });
  });
  for (const sample of deck.slides) out.push({ deleteObject: { objectId: sample.objectId } });
  return out;
}

/** Speaker notes for the built slides, into each slide's notes placeholder (read back after the build); `missing`
 *  lists the 1-based slides with notes whose notes placeholder the read-back did not show. */
export function notesRequests(plan: Plan, built: Deck): { requests: Request[]; missing: number[] } {
  const notes = new Map(built.slides.map((s) => [s.objectId, s.notesId]));
  const out = { requests: [] as Request[], missing: [] as number[] };
  plan.slides.forEach((s, i) => {
    const id = notes.get(slideId(i));
    if (!s.notes.trim()) return;
    if (id) out.requests.push({ insertText: { objectId: id, insertionIndex: 0, text: s.notes.trim() } });
    else out.missing.push(i + 1);
  });
  return out;
}

/** One guarded run that passes exactly `requests` to update_presentation on the copy; throws unless it was applied. */
export async function applyRequests(run: SlidesRun, phase: string, requests: Request[]): Promise<void> {
  const hash = requestsHash(requests);
  const before = readResults(run.results).length;
  const input = { presentationId: run.copyId, requests };
  await connectorRun(
    run,
    phase,
    [`${SLIDES}update_presentation`],
    `Call ${SLIDES}update_presentation exactly once. Its input is the JSON between the markers, copied exactly: change, add or drop nothing. Call no other tool. Then answer {"done": true}, or {"done": false} if it failed.\n` +
      `<<<tool-input>>>\n${JSON.stringify(input)}\n<<<end-tool-input>>>`,
    { requestHashes: [hash] },
  );
  const applied = readResults(run.results).slice(before).some((r) => r.tool === "update_presentation" && r.input.presentationId === run.copyId && requestsHash(r.input.requests) === hash);
  if (!applied) throw new Error(`the ${phase} requests were not applied`);
}
