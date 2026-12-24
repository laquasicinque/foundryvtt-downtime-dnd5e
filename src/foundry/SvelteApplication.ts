/**
 * Base class of the module's windows: an ApplicationV2 that mounts
 * `options.svelte.component` into its content, with what `_prepareContext`
 * returns plus `sheet` (the window) as props.
 */
import { type Component, mount, unmount } from "svelte";
import { ApplicationV2 } from "./applications";

type RenderOptions = Foundry.latest.ApplicationRenderOptions;

/** A window's options: Foundry's, the Svelte component, and the window's own (`T`). */
export type Configuration<T = {}> = Foundry.latest.ApplicationConfiguration & {
    svelte: { component: Component<any> };
} & T;

export interface MountedComponent {
    unmount(): void;
}

/** Mount a component into the content of a window whose frame was just rendered. */
export function mountInFrame(
    app: { readonly hasFrame: boolean },
    frame: HTMLElement,
    component: Component<any>,
    props: object,
): MountedComponent | null {
    const target = app.hasFrame
        ? frame.querySelector(".window-content")
        : frame;
    if (!target) return null;
    const mounted = mount(component, { target, props });
    return { unmount: () => void unmount(mounted) };
}

export class SvelteApplication<T = {}> extends ApplicationV2<Configuration<T>> {
    #component: MountedComponent | null = null;

    override async close(
        options: Foundry.latest.ApplicationClosingOptions = {},
    ): Promise<this> {
        this.#component?.unmount();
        this.#component = null;
        return super.close({ ...options, animate: false });
    }

    override async _prepareContext(_options: RenderOptions): Promise<object> {
        return {};
    }

    // The component renders the content, not Foundry's HTML rendering.
    override async _renderHTML(): Promise<string> {
        return "";
    }

    override _replaceHTML(): void {}

    override async _renderFrame(options: RenderOptions): Promise<HTMLElement> {
        const context = await this._prepareContext(options);
        const frame = await super._renderFrame(options);
        this.#component = mountInFrame(
            this,
            frame,
            this.options.svelte.component,
            { ...context, sheet: this },
        );
        return frame;
    }
}
