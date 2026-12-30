import { zipSync, strToU8 } from "fflate";

export type ZipEntry = { name: string; bytes: Uint8Array };

/** Build one standards-compliant ZIP containing the selected original TGS files. */
export function createTgsZip(entries: ZipEntry[]): Uint8Array {
  if (entries.length < 1 || entries.length > 200) throw new Error("ZIP must contain 1–200 TGS files");
  const files: Record<string, Uint8Array> = {};
  for (const entry of entries) {
    const name = entry.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
    if (!name.toLowerCase().endsWith(".tgs")) throw new Error("Only TGS files can be added to this archive");
    files[name] = entry.bytes;
  }
  files["README.txt"] = strToU8("Emoji World — original TGS files\nFiles are preserved without re-encoding.\n");
  return zipSync(files, { level: 1 });
}
