How to use the module, from both sides of the screen. (Screenshots to follow.)

# The Downtime tab

Every character and NPC sheet gets a **Downtime** tab (core dnd5e sheets and Tidy5e). It has two lists:

- **Character downtimes**: this character's own tracked items.
- **World downtimes**: shared by everyone, like rebuilding a bridge the whole party works on. When you use one from a sheet, that sheet's character is the one doing it.

Each list is grouped by category.

## A tracked item

A row shows the item's picture, name and a progress bar. Click the name to expand it: the description, then each **method** (a way to make progress) on its own line, with what it does ("Athletics · DC 12 · +1 on a pass"), any usage limit ("2 uses left") and why it can't be used right now, if it can't.

Click a method to use it. Checks roll through dnd5e as usual (advantage, situational bonuses, roll modes); tool checks let you pick which tool and which of its activities. The result goes to chat as one card: the roll, what it was worth, progress before and after, and any milestones it reached.

The progress bar shows how far along it is. Items that can go negative (a reputation, say) are drawn either side of a zero mark; repeating items show progress through the current batch and how many have been made.

The clock button opens the item's **History**.

## Badges

- ✓ complete · 🔒 locked
- GMs also see: hidden from players, has requirements (red when this character doesn't meet them), rewards waiting for approval, and data that couldn't be read.

# For GMs

## Changing progress

- **−** and **+** inside the progress bar change it by 1.
- Click the number to type: `+5` or `-2` changes it by that much, `12` sets it. Enter applies, Esc cancels.

## Item menu

Click **⋮** or right-click an item's header: **Edit**, **Lock / Unlock**, **Duplicate**, **Delete**. While the sheet is in edit mode, Edit and Delete also appear as buttons on each item.

## Drag and drop

- Drag an item to reorder it, or onto another category to move it there.
- Drag a method to reorder it, or onto another item (even on another sheet) to move it there.
- Hold **Ctrl** (**Cmd** on macOS) while dropping to copy instead.
- Drop an item on another character's list or the world list to move it there (or copy it, with Ctrl/Cmd). A dialog shows what else has to come along (items it depends on), what happens to categories, and anything that wouldn't work there; nothing happens until you confirm.

A copy always starts fresh: no progress, no history.

## Toolbar

- **Add item** opens the item editor for a new item.
- **Categories** edits the categories of that list.
- **Export / Import**: save the list to a file, or add items from a file (this version's files and older ones).
- **Unreviewed changes**: everything players have done that you haven't marked as reviewed yet, across every character and the world, plus rewards waiting for approval.
- **Data repair**: problems found reading stored data, with fixes, and **Restore from V1** to convert a character's or the world's original data again.

# Compendiums

Downtimes can be kept in any journal compendium, to reuse them on other characters and in other worlds.

- **Save** (GM): drag an item onto the compendium's window, or choose **Save to compendium** from its ⋮ menu. The compendium has to be unlocked. Its setup is saved, not its progress or history. If it refers to other downtimes, you're asked whether to save those too.
- **Add**: drag the entry from the compendium onto the **Downtime** tab, in the character's list or the world's (GM). This always adds a new copy, in the category it was saved with.
- **Look**: open the entry to see its setup. It can't be edited in the compendium.
- **Change** (GM): drag the entry from the compendium to the **Downtimes** tab of the sidebar and edit it there. Drag it back to a compendium to keep it there. Characters that already have it aren't changed.

The module comes with a **Downtimes** compendium of common activities: training, languages, crafting, research, work, carousing, reputation and rest.

**Players** can add downtimes to characters they own from any compendium they can open but not edit, without asking; a GM has to be online. To let them, give players **Observer** in the compendium's ownership settings (the module's own compendium starts hidden from them).

Each entry is an ordinary journal entry, with the description on its first page and a page for each method, so the text stays readable without the module. Don't edit it as a journal: the module reads its own data, not the text.

If something saved uses an item, effect, macro or character of this world, that part won't work in another world. Keep what it uses in compendiums too.

## The Downtimes tab

GMs have a **Downtimes** tab in Foundry's sidebar, after the Journal tab, for downtimes kept in this world. It works as Foundry's other tabs do: search, folders, sorting by dragging, and a right-click menu to duplicate, export or delete.

- **Create Downtime** opens the editor for a new one.
- Drag a downtime there from a compendium, a character or the world's list to keep a copy.
- Drag one from there onto a **Downtime** tab to add it, or onto a compendium to save it.

They're journal entries, but the Journal tab doesn't list them for GMs. Drop a downtime on the Journal tab, and you're asked whether to import it to the Downtimes tab. Without the module, they're listed in the Journal tab again.

# Creating and editing items

The editor is a single page. The top has what every item needs:

- **Picture and name**: click the picture to choose another. **Hidden from players** hides the whole item.
- **Category**.
- **Description**, written right under the name.
- **What is it?**
  - **Goal**: progress towards a target, complete once it's reached. Set where it's **done at**, and tick **Lock when done** to stop anyone adding more after that.
  - **Count**: a running tally with no target, such as reputation.
  - **Repeating**: keeps counting, with **a batch every** N (ammunition, potions).

  Switching between these keeps your methods and any milestones you set up yourself.

  **Limit progress** adds a **minimum** and **maximum** progress can't go past. Without them, progress stays between 0 and the goal (a count or repeating item has no top). A minimum below 0 lets progress go negative (a reputation); a blank maximum lets a goal run past where it's done. **Remove limits** puts them back.

Everything else is in sections you open when you want them. Each section's header shows whether it's in use (a count or summary) or says **Not used** with **+ Add**:

- **Progression Methods**: how progress is made (below). A new item starts with none: pick a kind from the grid to add one, and more from the row under the cards.
- **Milestones & rewards**: what happens along the way, and whether rewards need GM approval. The milestone that "done at" or "a batch every" stands for is counted only once you add more to it.
- **Who can use it**: requirements for the whole item.

A section with something to fix shows a red count, and clicking Create or Save opens it.

## Methods

| Kind | What it does |
| --- | --- |
| Ability / Skill check | Rolls the check; the results table decides the progress. |
| Tool check | Rolls with one of the character's matching tools (through its activities), or a fallback skill/ability if they have none. |
| Fixed amount | Adds the same amount every time. |
| Manual entry | Someone types the amount (optionally GM only). |
| Macro | Runs a macro; it returns the amount, or a roll to look up in the results table. |

Each method is a card. Folded, it shows what it does ("Athletics · DC 10 · +1"); open, it shows the kind, its name, its description, and the essentials for that kind: the skill, ability or tool rolled and its DC, or the fixed amount (and whether it counts as a success), or the macro. Leave the DC blank to use the rolled activity's DC, if it has one. The rest sits in sections of the card, again marked as in use or not: **Usage limits**, **Requirements**, and **Image & visibility** (its icon, and hiding it from players). **+ Add** switches usage limits on and the bin in its header switches them off.

A check's **Result** is either **Simple** (**+N on a success**: meet the DC for N, anything else gives nothing; with no DC, each roll adds its total) or a **Results table**. The table is a list of rows checked from the top: **If** the roll matches (a natural 20, beating the DC by 5 or more, meeting the DC, …) **then** it gives that progress, and counts as a success, a failure, or neither. **Otherwise** is last and catches every other roll. **Add a result** adds a row above it. Going back to Simple asks first, since it throws the table away.

**Usage** limits or changes a method after a number of uses: per character, per player, or for everyone together, counting every use, successes, failures or particular results. From use N it can give a different amount, use different results, show a message and stop, or disappear.

**Requirements** on a method work like the item's (below).

## Milestones

A milestone fires when progress **reaches** a value, lands **exactly** on it, or **every** N (repeating). It can fire once, a set number of times, or every time. Its actions:

- **Mark complete**, **Lock** (nobody can use it until unlocked), **Announce in chat**
- **Grant an item** or **Apply an effect** (drop the item or effect onto the field) to the character who reached it, this item's character, specific characters, or the contributors (filtered by how much they contributed). "GM picks" lets you choose who gets it when approving.
- **Add a tracked item** (a fresh copy of another item), **Adjust another item's progress**, **Run a macro** (with an optional undo macro).

With approval on, rewards a player triggers wait for you: approve or reject them from the chat card, the item's history or the unreviewed changes list.

## Requirements

Requirements hide an item or method, disable it, or disable it with a hint, unless the character:

- is proficient (or has expertise, or a bonus) in a skill, or proficient with a tool;
- has an ability score or modifier;
- owns an item (drop one to match it);
- has some progress on, or reached a milestone of, another tracked item;
- passes a macro check.

GMs always see and can use everything, with a note saying what a player would be missing.

# History and reverting

The **History** window lists every change: who, when, what was rolled and what it was worth. Filter it by kind, method, result or person; the **Contributions** tab totals it up per person, method and result. Players see their own contributions only. GMs can add notes and mark entries reviewed.

**Revert** undoes the latest change and everything it caused (milestones, granted items, effects, items it added), and it's on the latest entry in the history. Only the latest change can be reverted; revert again to go further back. If something can't be undone (a macro without an undo macro, an added item that already has progress of its own), the revert is blocked and the history says why.

Editing an item can change its progress too, and that's recorded as an "item edited" entry: new bounds that progress no longer fits clamp it, and a "Mark complete" milestone moved or added at or below progress (say, by lowering the target) fires as soon as you save. Other milestones moved or added below progress don't fire until progress drops below them and crosses them again; the editor warns about both. These entries go with the edit, so they can't be reverted on their own (edit the item again instead); reverting the change before one reverts past it, as if that change had never happened: milestones the edit still reaches without it stay, now as the edit's (a completion the lowered target still reaches, milestones a raised minimum jumps over), and the rest go with it, so a completion that progress wouldn't have reached without that change is taken back. If the edit left no entry (it didn't move progress then), the revert adds one for what stays.

# Players

Players see their own characters' items and the world items they qualify for, use methods, and see their own history. Creating and editing items is for GMs.

# Settings

- **GM only mode**: hide the tab from players and whisper everything to the GM.
- **Default completion target**: the target new items start with.
- **Announce completion for**: whose milestones are announced to everyone by default (player characters, NPCs, both or none).
- **Milestone actions need GM approval**: the default for items set to "world default".
- **Debug**: extra logging.
