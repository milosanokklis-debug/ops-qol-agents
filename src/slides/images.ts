// Images from the data folder: uploaded to Drive by file reference (the bytes never pass through the model), shared
// anyone-with-link reader so Slides can fetch them, placed with Node-generated createImage requests in the
// placeholder's bounds, and trashed again in a final run that happens even when the insert fails.
import { connectorRun, DRIVE, type Deck, type SlidesRun } from "./template.ts";
import { createdIds, readResults, responseObject } from "./guard.ts";
import { applyRequests, imageRole, placeholderFor, slideId, type Request } from "./build.ts";
import type { Plan } from "./plan.ts";
import type { ImageFile, ProjectData } from "./data.ts";

/** create_file's file reference form (docs/slides-connectors.md). */
export const fileRef = (f: ImageFile) => `sha256:${f.sha256}:${f.path.replace(/\\/g, "/")}`;

/** Places the plan's images; returns open issues (one per image that did not make it). Never throws for an image. */
export async function placeImages(run: SlidesRun, plan: Plan, deck: Deck, data: ProjectData): Promise<string[]> {
  const layouts = new Map(deck.layouts.map((l) => [l.objectId, l]));
  const items = plan.slides.flatMap((s, i) => {
    const file = s.image ? data.images.find((f) => f.name === s.image) : undefined;
    return file ? [{ i, file, layout: layouts.get(s.layout)! }] : [];
  });
  if (!items.length) return [];
  const files = [...new Map(items.map((x) => [x.file.name, x.file])).values()];
  const before = readResults(run.results).length;
  const uploaded = () => {
    const ids = new Map<string, string>();
    for (const r of readResults(run.results).slice(before)) {
      const id = responseObject(r.response)?.id;
      if (r.tool === "create_file" && typeof id === "string" && typeof r.input.base64Content === "string") ids.set(r.input.base64Content, id);
    }
    return ids;
  };
  const issues: string[] = [];
  try {
    const uploads = files.map((f) => ({ title: f.name, base64Content: fileRef(f), contentMimeType: f.mime, disableConversionToGoogleType: true }));
    await connectorRun(
      run,
      "upload",
      [`${DRIVE}create_file`, `${DRIVE}share_file`],
      `For each JSON input below: call ${DRIVE}create_file with exactly that input, then call ${DRIVE}share_file with ` +
        `{"fileId": <the new file's id>, "role": "reader", "permissionId": "anyoneWithLink"}. Call no other tool. Then answer {"done": true}.\n` +
        uploads.map((u) => JSON.stringify(u)).join("\n"),
      { uploads: uploads.map((u) => u.base64Content) },
    ).catch((e: Error) => issues.push(`image upload run failed: ${e.message}`));
    const shared = new Set(readResults(run.results).slice(before).filter((r) => r.tool === "share_file").map((r) => r.input.fileId));
    const ids = uploaded();
    const requests: Request[] = [];
    const placed: string[] = [];
    for (const { i, file, layout } of items) {
      const id = ids.get(fileRef(file));
      if (!id || !shared.has(id)) {
        issues.push(`${file.name}: the upload to Drive failed, so slide ${i + 1} has no image`);
        continue;
      }
      const role = imageRole(layout);
      const ph = placeholderFor(layout, role)!;
      requests.push(
        { createImage: { objectId: `${slideId(i)}_image`, url: `https://drive.google.com/uc?export=download&id=${id}`, elementProperties: { pageObjectId: slideId(i), size: ph.size, transform: ph.transform } } },
        { deleteObject: { objectId: `${slideId(i)}_${role}` } },
      );
      placed.push(`${file.name} (slide ${i + 1})`);
    }
    if (requests.length) {
      await applyRequests(run, "insert", requests).catch((e: Error) => issues.push(`images not inserted: ${placed.join(", ")} (${e.message})`));
    }
  } finally {
    const trash = [...new Set(createdIds(readResults(run.results).slice(before), "create_file"))];
    if (trash.length) {
      await connectorRun(
        run,
        "trash",
        [`${DRIVE}trash_file`],
        `Call ${DRIVE}trash_file once for each of these file ids: ${JSON.stringify(trash)}. Call no other tool. Then answer {"done": true}.`,
      ).catch((e: Error) => issues.push(`image trash run failed: ${e.message}`));
      const trashed = new Set(readResults(run.results).filter((r) => r.tool === "trash_file").map((r) => r.input.fileId));
      const left = trash.filter((id) => !trashed.has(id));
      if (left.length) issues.push(`uploaded image copies still in Drive (shared by link), trash them by hand: ${left.join(", ")}`);
    }
  }
  return issues;
}
