/**
 * For `vp check`, whose type checker can't read Svelte files. svelte-check
 * reads the components themselves, so it still checks their props.
 */
declare module "*.svelte" {
    import type { Component } from "svelte";

    const component: Component<any>;
    export default component;
}
