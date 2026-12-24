/**
 * Builds the module's compendiums into dist/ after `vp build`: every folder
 * in src/packs is a journal compendium, with one JSON file per entry, written
 * as the LevelDB database Foundry reads.
 */
import fs from "node:fs";
import path from "node:path";
import { ClassicLevel } from "classic-level";

const source = path.resolve("src/packs");
const target = path.resolve("dist/downtime-dnd5e/packs");

for (const pack of fs.readdirSync(source)) {
    const out = path.join(target, pack);
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    const db = new ClassicLevel(out, { valueEncoding: "json" });
    await db.open();
    const batch = db.batch();
    const files = fs.readdirSync(path.join(source, pack));
    for (const file of files) {
        const entry = JSON.parse(
            fs.readFileSync(path.join(source, pack, file), "utf8"),
        );
        // Foundry keeps an entry's pages apart from it, by id.
        for (const page of entry.pages)
            batch.put(`!journal.pages!${entry._id}.${page._id}`, page);
        batch.put(`!journal!${entry._id}`, {
            ...entry,
            pages: entry.pages.map((page) => page._id),
        });
    }
    await batch.write();
    await db.close();
    console.log(`Built compendium "${pack}" (${files.length} entries)`);
}
