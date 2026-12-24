/**
 * Whether the item editor around a component only shows its item. Its fields
 * and buttons are then disabled by the fieldset around them, so what unfolds
 * a section can't be a button.
 */
import { createContext } from "svelte";

const [get, set] = createContext<boolean>();

export const setReadOnly = set;

export function isReadOnly(): boolean {
    try {
        return get();
    } catch {
        // Not inside an item editor.
        return false;
    }
}

/** For a toggle that isn't a button: Enter and Space press it, as they do a button. */
export const pressOnKey = (press: () => void) => (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    press();
};
