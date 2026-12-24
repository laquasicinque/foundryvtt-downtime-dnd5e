declare const game: Foundry.latest.Game;
declare const ui: Foundry.latest.UI;
declare const CONFIG: Foundry.latest.Config & Dnd5e.latest.Config;
declare const CONST: Foundry.latest.Const;
declare const Hooks: Foundry.latest.Hooks;
declare const foundry: Foundry.latest.Namespace;
declare const ChatMessage: Foundry.latest.ChatMessageClass;
declare const dnd5e: Dnd5e.latest.Namespace;

/** `T`: the type expected there. Not checked: a uuid can lead to any document. */
declare function fromUuid<
    T extends Foundry.latest.Document = Foundry.latest.Document,
>(uuid: string): Promise<T | null>;

declare function fromUuidSync(
    uuid: string,
): Foundry.latest.Document | Foundry.latest.IndexEntry | null;
