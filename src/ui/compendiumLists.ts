/**
 * How Foundry's lists show saved downtimes, in the sidebar and in
 * compendiums: as downtimes (picture, name, category), not journal entries. A
 * compendium with nothing else in it gets the downtime icon.
 */
import { CONSTANTS } from "../constants";
import {
    compendiumFlags,
    indexEntryFields,
    listedFlags,
    shownJournalCompendium,
} from "../foundry/compendiums";
import { onHook } from "../foundry/hooks";
import { localize } from "../foundry/i18n";
import { DEFAULT_ITEM_IMG } from "../model/authoring/editing";
import { savedSummary } from "../model/storage/compendium";
import "./compendiumLists.css";

const ICON = "fa-hourglass-half";
const JOURNAL_ICON = ".fa-book-open";

export function registerDowntimeLists(): void {
    const flag = `flags.${CONSTANTS.MODULE_ID}.${CONSTANTS.FLAGS.compendiumItem}`;
    // Only what the lists show, and the id links are followed by.
    indexEntryFields([
        `${flag}.id`,
        `${flag}.item.img`,
        `${flag}.category.name`,
    ]);

    onHook("renderJournalDirectory", (_app, element) => {
        showEntries(element, (id) => listedFlags(null, id));
    });
    onHook("renderCompendium", async (app, element) => {
        const compendium = shownJournalCompendium(app);
        if (!compendium) return;
        const onlyDowntimes = await holdsDowntimes(compendium.id);
        showEntries(element, (id) => listedFlags(app, id));
        if (onlyDowntimes)
            for (const icon of element.querySelectorAll(
                `.header-banner ${JOURNAL_ICON}`,
            ))
                icon.classList.replace("fa-book-open", ICON);
    });
    onHook("renderCompendiumDirectory", (_app, element) => {
        for (const row of element.querySelectorAll<HTMLElement>("[data-pack]"))
            void showCompendium(row);
    });
}

/** Whether a compendium has downtimes in it, and nothing else. */
async function holdsDowntimes(packId: string): Promise<boolean> {
    const flags = await compendiumFlags(packId);
    return flags.length > 0 && flags.every((f) => savedSummary(f) !== null);
}

async function showCompendium(row: HTMLElement) {
    if (await holdsDowntimes(row.dataset.pack!))
        row.querySelector(JOURNAL_ICON)?.classList.replace(
            "fa-book-open",
            ICON,
        );
}

/** Draw the rows of saved downtimes as downtimes. */
export function showEntries(
    list: HTMLElement,
    flagsOf: (id: string) => unknown,
) {
    for (const row of list.querySelectorAll<HTMLElement>(
        ".directory-item[data-entry-id]:not(.downtime-dnd5e-entry)",
    )) {
        const summary = savedSummary(flagsOf(row.dataset.entryId!));
        if (!summary) continue;
        row.classList.add("downtime-dnd5e-entry");
        row.querySelector(`:scope > ${JOURNAL_ICON}`)?.remove();
        const image = document.createElement("img");
        image.className = "thumbnail";
        image.src = summary.img || DEFAULT_ITEM_IMG;
        image.alt = "";
        image.loading = "lazy";
        row.prepend(image);
        const label = document.createElement("span");
        label.className = "downtime-dnd5e-entry-label";
        const icon = document.createElement("i");
        icon.className = `fa-solid ${ICON}`;
        label.append(
            icon,
            summary.category || localize("downtime-dnd5e.Compendium.ListLabel"),
        );
        label.title = localize("downtime-dnd5e.Compendium.ListLabel");
        row.append(label);
    }
}
