/**
 * Foundry VTT v14: the parts this module uses, checked against 14.369.
 * Only the compat layer (src/foundry, src/dnd5e) uses these; everything else
 * uses the layer's neutral types (`Actor`, `User`, `ChatMessage`, …).
 * Write against `Foundry.latest`; name `Foundry.v14` only in code that
 * handles v14 specifically.
 */
declare namespace Foundry.v14 {
    // ── Documents ────────────────────────────────────────────────────────────

    interface Collection<T> extends Iterable<T> {
        readonly size: number;
        readonly contents: T[];
        get(id: string): T | undefined;
        getName(name: string): T | undefined;
        find(test: (value: T) => boolean): T | undefined;
    }

    /** `CONST.DOCUMENT_OWNERSHIP_LEVELS`. */
    interface OwnershipLevels {
        INHERIT: -1;
        NONE: 0;
        LIMITED: 1;
        OBSERVER: 2;
        OWNER: 3;
    }

    interface DocumentStats {
        modifiedTime: number | null;
        compendiumSource: string | null;
    }

    interface Document {
        readonly id: string;
        readonly uuid: string;
        readonly name: string;
        /** "Actor", "Item", … */
        readonly documentName: string;
        /** The compendium it's in, if any. */
        readonly pack: string | null;
        readonly parent: Document | null;
        readonly flags: Record<string, Record<string, unknown> | undefined>;
        readonly _stats: DocumentStats;
        /** The current user has OWNER permission. */
        readonly isOwner: boolean;
        getFlag(scope: string, key: string): unknown;
        setFlag(scope: string, key: string, value: unknown): Promise<this>;
        /** Update data may use dotted keys. */
        update(data: Record<string, unknown>): Promise<this | undefined>;
        delete(): Promise<this | undefined>;
        toObject(): Record<string, unknown>;
        testUserPermission(
            user: User,
            permission: keyof OwnershipLevels,
        ): boolean;
        createEmbeddedDocuments(
            embeddedName: string,
            data: object[],
        ): Promise<Document[]>;
        updateEmbeddedDocuments(
            embeddedName: string,
            updates: object[],
        ): Promise<Document[]>;
        deleteEmbeddedDocuments(
            embeddedName: string,
            ids: string[],
        ): Promise<Document[]>;
    }

    /** A document class, as `instanceof` and `create` need it. */
    interface DocumentClass<T extends Document> {
        new (data?: object): T;
        readonly prototype: T;
        /** `keepId`: create with the `_id` in `data` (fails if it's taken). */
        create(
            data: object,
            operation?: { keepId?: boolean },
        ): Promise<T | undefined>;
        /** `pack`: create them in that compendium. */
        createDocuments(
            data: object[],
            operation?: { keepId?: boolean; pack?: string },
        ): Promise<T[]>;
    }

    /** A compendium index entry (what `fromUuidSync` gives for unloaded compendium documents). */
    interface IndexEntry {
        _id: string;
        uuid: string;
        name?: string;
        type?: string;
        /** Journal entries': only the fields in `CONFIG.JournalEntry.compendiumIndexFields`. */
        flags?: unknown;
    }

    interface Actor extends Document {
        readonly type: string;
        readonly system: unknown;
        readonly items: Collection<Item>;
        /** An unlinked token's synthetic actor. */
        readonly isToken: boolean;
        readonly token: TokenDocument | null;
        readonly hasPlayerOwner: boolean;
        getRollData(): Record<string, unknown>;
    }

    interface TokenDocument extends Document {
        /** The token's own changes to its actor (unlinked tokens). */
        readonly delta: ActorDelta | null;
        /** Linked to its world actor (false: the token has a synthetic actor of its own). */
        readonly actorLink: boolean;
        /** The token's actor: the world actor if linked, its synthetic actor if not. */
        readonly actor: Actor | null;
    }

    interface Scene extends Document {
        readonly tokens: Collection<TokenDocument>;
    }

    interface ActorDelta extends Document {}

    interface Item extends Document {
        readonly type: string;
        readonly system: unknown;
        readonly effects: Collection<ActiveEffect>;
    }

    interface ActiveEffect extends Document {}

    interface User extends Document {
        readonly isGM: boolean;
        /** The GM that runs GM-only work (queries, migrations). */
        readonly isActiveGM: boolean;
        /** Run a registered `CONFIG.queries` handler on this user's client. */
        query(
            name: string,
            data: unknown,
            options?: { timeout?: number },
        ): Promise<unknown>;
    }

    interface ChatMessage extends Document {}

    interface ChatMessageClass extends DocumentClass<ChatMessage> {
        getSpeaker(options?: { actor?: Actor }): object;
        getWhisperRecipients(name: string): User[];
        /** Apply a message mode's whisper and blind settings to message data (new in v14). */
        applyMode(data: object, mode: string): void;
    }

    interface Folder extends Document {}

    interface FolderClass {
        /** Ask for the folder's name and create it; null if cancelled. */
        createDialog(data: object): Promise<Folder | null | undefined>;
    }

    interface JournalEntry extends Document {
        /** `keepId`: the copy has the same id. Not saved. */
        clone(changes: object, options?: { keepId?: boolean }): this;
        readonly pages: Collection<JournalEntryPage>;
    }

    interface JournalEntryPage extends Document {
        readonly type: string;
        readonly sort: number;
    }

    interface Macro extends Document {
        /** Its stored data: `author` is the id of the user who made it (who always owns it; never changes). */
        readonly _source: { readonly author?: string | null };
        /** User id (or "default") → ownership level. Compendium content goes by its pack's role levels instead. */
        readonly ownership: Readonly<Record<string, number | undefined>>;
        /** Its script (or chat text). */
        readonly command: string;
        /** Resolves to what the macro's script returns. */
        execute(scope?: Record<string, unknown>): Promise<unknown>;
    }

    // ── Dice ─────────────────────────────────────────────────────────────────

    interface DiceTerm {
        readonly faces?: number;
        readonly number?: number;
        readonly total?: number;
    }

    interface Roll {
        readonly formula: string;
        /** Undefined until evaluated. */
        readonly total: number | undefined;
        readonly dice: readonly DiceTerm[];
        readonly options: { rollMode?: string } & Record<string, unknown>;
        /** `allowInteractive` (default true): may prompt for manual dice entry. */
        evaluate(options?: { allowInteractive?: boolean }): Promise<this>;
        /** The roll as chat HTML. */
        render(): Promise<string>;
    }

    interface RollClass {
        new (formula: string, data?: Record<string, unknown>): Roll;
        fromJSON(json: string): Roll;
        fromData(data: object): Roll;
    }

    // ── Applications ─────────────────────────────────────────────────────────

    interface ApplicationConfiguration {
        id: string;
        classes: string[];
        tag: string;
        window: {
            frame?: boolean;
            title?: string;
            icon?: string | false;
            resizable?: boolean;
            minimizable?: boolean;
        };
        position: {
            top?: number;
            left?: number;
            width?: number | "auto";
            height?: number | "auto";
        };
        actions: Record<string, unknown>;
    }

    interface ApplicationRenderOptions {
        force?: boolean;
        isFirstRender?: boolean;
    }

    interface ApplicationClosingOptions {
        animate?: boolean;
    }

    /** Declared as a class so the module's windows can extend it. */
    interface ApplicationV2<
        Config extends ApplicationConfiguration = ApplicationConfiguration,
    > {
        readonly options: Config;
        readonly id: string;
        readonly title: string;
        /** The outer element, once rendered. */
        readonly element: HTMLElement;
        readonly rendered: boolean;
        readonly hasFrame: boolean;
        render(options?: ApplicationRenderOptions): Promise<this>;
        close(options?: ApplicationClosingOptions): Promise<this>;
        bringToFront(): void;
        _prepareContext(options: ApplicationRenderOptions): Promise<object>;
        _renderHTML(
            context: object,
            options: ApplicationRenderOptions,
        ): Promise<unknown>;
        _replaceHTML(
            result: unknown,
            content: HTMLElement,
            options: ApplicationRenderOptions,
        ): void;
        _renderFrame(options: ApplicationRenderOptions): Promise<HTMLElement>;
    }

    interface ApplicationV2Class {
        new <
            Config extends ApplicationConfiguration = ApplicationConfiguration,
        >(
            options?: object,
        ): ApplicationV2<Config>;
        readonly prototype: ApplicationV2;
    }

    interface DocumentSheetV2 extends ApplicationV2 {
        readonly document: Document;
        _toggleDisabled(disabled: boolean): void;
    }

    interface DocumentSheetV2Class {
        new (options?: object): DocumentSheetV2;
        readonly prototype: DocumentSheetV2;
    }

    /** The parts of a directory tab's header context the module changes. */
    interface DirectoryHeaderContext {
        searchMode: { placeholder: string };
    }

    /** A sidebar tab listing a collection's documents in folders. */
    interface DocumentDirectory extends ApplicationV2 {
        /** Bring it to the front, unfolding the sidebar. */
        activate(): void;
        /** false: not for this user. */
        _canRender(options: object): false | void;
        _prepareHeaderContext(
            context: DirectoryHeaderContext,
            options: object,
        ): Promise<void>;
        /** Sets the context's `tree`, which it shares with the collection. */
        _prepareDirectoryContext(
            context: object,
            options: object,
        ): Promise<void>;
        _onRender(context: object, options: object): Promise<void>;
        _onCreateEntry(event: Event, target: HTMLElement): unknown;
        _onCreateFolder(event: Event, target: HTMLElement): unknown;
        _onDrop(event: DragEvent): unknown;
        _handleDroppedEntry(
            target: HTMLElement | null,
            data: object,
        ): Promise<unknown>;
        /** What a duplicate has different from `document`. */
        _prepareDuplicateData(document: Document): { name: string };
    }

    interface DocumentDirectoryClass {
        new (options?: object): DocumentDirectory;
        readonly prototype: DocumentDirectory;
    }

    interface SidebarTab {
        tooltip?: string;
        icon?: string;
        documentName?: string;
        gmOnly?: boolean;
    }

    /** What a dialog button's callback gets as its second argument. */
    interface DialogButton {
        form?: HTMLFormElement | null;
    }

    interface DialogV2Options {
        window?: { title?: string };
        /** HTML. */
        content?: string;
        /** Resolve with null instead of rejecting when the dialog is closed. */
        rejectClose?: boolean;
    }

    interface DialogV2Class {
        /**
         * Resolves to what `ok.callback` returns; to the button's action
         * (e.g. "ok") when it returns null or undefined; null if closed.
         */
        prompt<T>(
            options: DialogV2Options & {
                ok?: {
                    label?: string;
                    callback?: (event: Event, button: DialogButton) => T;
                };
            },
        ): Promise<NonNullable<T> | string | null>;
        confirm(options: DialogV2Options): Promise<boolean | null>;
    }

    interface ContextMenuEntry {
        label: string;
        /** HTML. */
        icon: string;
        onClick: () => void;
        visible?: () => boolean;
    }

    interface ContextMenu {
        /** Undefined until the menu is first opened. */
        readonly element: HTMLElement | undefined;
        close(options?: { animate?: boolean }): Promise<void>;
    }

    interface FilePicker {
        render(options: ApplicationRenderOptions): Promise<this>;
    }

    /** `HTMLProseMirrorElement.create`'s config (the parts this module sets). */
    interface ProseMirrorInputConfig {
        name: string;
        /** Raw HTML to edit. Put in the DOM as is: clean it first. */
        value: string;
        /** false: always active (no edit button). */
        toggled: boolean;
        collaborate: boolean;
        /** In pixels. */
        height?: number;
    }

    /** The `<prose-mirror>` element. Fires `plugins` (a CustomEvent whose `detail` is the plugin map) while activating, and `change` on save. */
    interface HTMLProseMirrorElement extends HTMLElement {
        /** The current HTML (the live editor content while active). */
        value: string;
        disabled: boolean;
    }

    // ProseMirror, as far as a plugin that watches document changes needs it.
    interface ProseMirrorNode {
        readonly content: unknown;
        eq(other: ProseMirrorNode): boolean;
    }

    interface ProseMirrorEditorState {
        readonly doc: ProseMirrorNode;
    }

    interface ProseMirrorEditorView {
        readonly state: ProseMirrorEditorState;
    }

    interface ProseMirrorPluginSpec {
        view?: (view: ProseMirrorEditorView) => {
            update?(
                view: ProseMirrorEditorView,
                previous: ProseMirrorEditorState,
            ): void;
            destroy?(): void;
        };
    }

    // ── Game, UI and configuration ───────────────────────────────────────────

    interface Module {
        readonly id: string;
        readonly active: boolean;
        readonly version: string;
        /** Set by the module itself. */
        api?: unknown;
    }

    interface CompendiumCollection {
        /** "scope.name". */
        readonly collection: string;
        readonly documentName: string;
        readonly title: string;
        readonly locked: boolean;
        /** Whether the user can open it. */
        readonly visible: boolean;
        /** Has the usual fields; `getIndex` loads those added in `CONFIG`. */
        readonly index: Collection<IndexEntry>;
        getIndex(): Promise<Iterable<IndexEntry>>;
        readonly metadata: {
            readonly packageType: "world" | "system" | "module";
        };
        testUserPermission(
            user: User,
            permission: keyof OwnershipLevels,
        ): boolean;
    }

    interface ClientSettings {
        get(namespace: string, key: string): unknown;
        set(namespace: string, key: string, value: unknown): Promise<unknown>;
        register(namespace: string, key: string, data: object): void;
    }

    interface Game {
        readonly ready: boolean;
        readonly release: { generation: number; version: string };
        readonly system: { id: string; version: string };
        readonly i18n: {
            /** The client's language code, e.g. "en" or "pt-BR". */
            readonly lang: string;
            localize(key: string): string;
            format(key: string, data: Record<string, string>): string;
            /** Whether `key` has a translation (with `fallback`, also in the English fallback). */
            has(key: string, fallback?: boolean): boolean;
        };
        readonly modules: Collection<Module>;
        readonly settings: ClientSettings;
        readonly clipboard: { copyPlainText(text: string): Promise<void> };
        readonly user: User;
        readonly users: Collection<User> & { readonly activeGM: User | null };
        readonly actors: Collection<Actor>;
        readonly scenes: Collection<Scene>;
        readonly items: Collection<Item>;
        readonly macros: Collection<Macro>;
        readonly folders: Collection<Folder>;
        readonly journal: Collection<JournalEntry> & {
            /** Undefined if the user cancels. `dialog`: ask before replacing the one with its id. */
            importDocument(
                document: JournalEntry,
                options?: { dialog?: boolean },
            ): Promise<JournalEntry | undefined>;
        };
        readonly messages: Collection<ChatMessage>;
        readonly packs: Collection<CompendiumCollection>;
    }

    interface Notifications {
        info(message: string): unknown;
        warn(message: string): unknown;
        error(message: string): unknown;
    }

    interface UI {
        /** Missing before the UI is set up. */
        readonly notifications?: Notifications;
    }

    /** Returns the reply, or a promise of it. */
    /** `timeout`: how long the sender waits for the reply (ms), if it set one. */
    type QueryHandler = (
        data: unknown,
        options: { user: User; timeout?: number },
    ) => unknown;

    interface Config {
        readonly queries: Record<string, QueryHandler>;
        readonly sounds: { readonly dice: string };
        /** Fields compendium indexes have besides the usual ones, set before the world loads. */
        readonly JournalEntry: { readonly compendiumIndexFields: string[] };
        readonly Folder: { readonly documentClass: FolderClass };
        /** The classes `ui` is made from. */
        readonly ui: {
            /** `TABS`: in the order they're shown. */
            readonly sidebar: { readonly TABS: Record<string, SidebarTab> };
            [name: string]: unknown;
        };
    }

    interface Const {
        readonly DOCUMENT_OWNERSHIP_LEVELS: OwnershipLevels;
    }

    interface Hooks {
        on(hook: string, fn: (...args: never[]) => unknown): number;
        once(hook: string, fn: (...args: never[]) => unknown): number;
        off(hook: string, id: number): void;
        callAll(hook: string, ...args: unknown[]): boolean;
    }

    /** The `foundry` global. */
    interface Namespace {
        readonly utils: {
            randomID(length?: number): string;
            escapeHTML(value: string): string;
            /** Keeps only allowed tags and attributes (no scripts, event handlers or `javascript:` URLs). */
            cleanHTML(raw: string): string;
            getProperty(object: object, path: string): unknown;
            setProperty(object: object, path: string, value: unknown): boolean;
            saveDataToFile(data: string, type: string, filename: string): void;
            readTextFromFile(file: File): Promise<string>;
            isNewerVersion(v1: string | number, v0: string | number): boolean;
        };
        readonly dice: { readonly Roll: RollClass };
        readonly prosemirror: {
            readonly state: {
                readonly Plugin: new (spec: ProseMirrorPluginSpec) => object;
            };
            readonly dom: {
                /** A document fragment as an HTML string. */
                serializeString(content: unknown): string;
                /** HTML parsed into a document, as the editor would. */
                parseString(html: string): ProseMirrorNode;
            };
        };
        readonly documents: {
            readonly Actor: DocumentClass<Actor>;
            readonly Item: DocumentClass<Item>;
            readonly Macro: DocumentClass<Macro>;
            readonly JournalEntry: DocumentClass<JournalEntry>;
        };
        readonly data: {
            readonly operators: {
                /** Marks a key for deletion in update data (v14; earlier versions use `-=key`). */
                readonly ForcedDeletion: new () => object;
                /** Marks a value that replaces the stored one outright instead of merging into it. */
                readonly ForcedReplacement: { create(value: unknown): object };
            };
        };
        readonly applications: {
            readonly api: {
                readonly ApplicationV2: ApplicationV2Class;
                readonly DocumentSheetV2: DocumentSheetV2Class;
                readonly DialogV2: DialogV2Class;
            };
            readonly sidebar: {
                readonly DocumentDirectory: DocumentDirectoryClass;
            };
            /** Open applications by id. */
            readonly instances: Map<string, ApplicationV2>;
            readonly ux: {
                readonly ContextMenu: new (
                    container: HTMLElement,
                    selector: string,
                    entries: ContextMenuEntry[],
                    options: { jQuery: false; fixed?: boolean },
                ) => ContextMenu;
                readonly TextEditor: {
                    readonly implementation: {
                        getDragEventData(event: DragEvent): unknown;
                        /**
                         * Content links, inline rolls, embeds… Doesn't sanitise: it
                         * parses `content` in the live document, so clean it first.
                         */
                        enrichHTML(
                            content: string,
                            options?: {
                                secrets?: boolean;
                                /** Relative content links (`@UUID[.Item.x]`) resolve from it. */
                                relativeTo?: Document;
                                /** `@` references in inline rolls. */
                                rollData?: Record<string, unknown>;
                            },
                        ): Promise<string>;
                    };
                };
                readonly FormDataExtended: new (
                    form: HTMLFormElement,
                ) => object;
            };
            readonly elements: {
                readonly HTMLProseMirrorElement: {
                    create(
                        config: ProseMirrorInputConfig,
                    ): HTMLProseMirrorElement;
                };
            };
            readonly apps: {
                readonly DocumentSheetConfig: {
                    /** Entries choose it with the flag `core.sheetClass`: "scope.ClassName". */
                    registerSheet(
                        documentClass: DocumentClass<Document>,
                        scope: string,
                        sheetClass: DocumentSheetV2Class,
                        options: {
                            label: string;
                            canBeDefault: boolean;
                            canConfigure: boolean;
                        },
                    ): void;
                };
                readonly FilePicker: {
                    readonly implementation: new (options: {
                        type: "image";
                        current: string;
                        callback: (path: string) => void;
                    }) => FilePicker;
                };
            };
        };
    }
}
