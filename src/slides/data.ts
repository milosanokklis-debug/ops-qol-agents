// The project data folder: project.md (the main brief), more .md/.txt notes, small .csv tables and PNG/JPG figures.
// Only the folder's own files are read; links in the notes stay text and are never opened.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export const MAX_TEXT = 60_000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ImageFile {
  name: string;
  path: string;
  mime: "image/png" | "image/jpeg";
  bytes: number;
  sha256: string;
}

export interface ProjectData {
  text: string;
  tables: { name: string; rows: string[][] }[];
  images: ImageFile[];
  skipped: string[];
  warnings: string[];
}

/** RFC 4180-style: quoted fields may hold commas, newlines and "" for a quote. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') field += text[i++];
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  return rows.filter((r) => r.some((f) => f.trim()));
}

/** Shrinks every run of three or more `<` or `>` to two, so untrusted text can never hold a data-block marker. */
export const unmark = (s: string) => s.replace(/<{3,}/g, "<<").replace(/>{3,}/g, ">>");

export function readDataFolder(dir: string): ProjectData {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    throw new Error(`cannot read the data folder ${dir}`);
  }
  names = [...names.filter((n) => n === "project.md"), ...names.filter((n) => n !== "project.md")];
  const texts: string[] = [];
  const out: ProjectData = { text: "", tables: [], images: [], skipped: [], warnings: [] };
  for (const file of names) {
    const path = join(dir, file);
    const st = lstatSync(path);
    const name = unmark(file);
    const ext = extname(name).toLowerCase();
    if (!st.isFile()) out.skipped.push(name);
    else if (ext === ".md" || ext === ".txt") texts.push(`## ${name}\n${unmark(readFileSync(path, "utf8")).trim()}`);
    else if (ext === ".csv") out.tables.push({ name, rows: parseCsv(readFileSync(path, "utf8")).map((r) => r.map(unmark)) });
    else if (ext === ".png" || ext === ".jpg" || ext === ".jpeg") {
      if (st.size > MAX_IMAGE_BYTES) {
        out.skipped.push(name);
        out.warnings.push(`${name} is over 10 MB and is left out`);
        continue;
      }
      const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
      out.images.push({ name, path, mime: ext === ".png" ? "image/png" : "image/jpeg", bytes: st.size, sha256 });
    } else out.skipped.push(name);
  }
  let text = texts.join("\n\n");
  if (text.length > MAX_TEXT) {
    const note = "\n[truncated]";
    text = text.slice(0, MAX_TEXT - note.length) + note;
    out.warnings.push(`the project text is over ${MAX_TEXT} characters and was truncated`);
  }
  if (!text.trim() && !out.tables.length) throw new Error(`no project text in ${dir}: add project.md (or .md/.txt/.csv files)`);
  out.text = text;
  return out;
}
