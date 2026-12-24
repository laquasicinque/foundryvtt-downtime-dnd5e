/** Activity roll adapters: how a dnd5e activity rolls for a tool method. */
import type { RollLike, RollMarker } from "./rolls";
import type { RollSummary } from "./data";

export interface ActivityRollResult {
    /** The (evaluated) roll; attached to the downtime card later. */
    roll: RollLike;
    rolled: RollSummary["rolled"];
    /** The activity's own DC, if it has one. Used only when the method has none. */
    dc: number | null;
}

export interface ActivityRollOption {
    /** Shown in the picker. */
    label: string;
    /**
     * Make the roll. Spread `marker` into the dnd5e roll config and set
     * `forwardsMarker`, so the roll's chat message goes on the downtime card.
     */
    roll: (marker: RollMarker) => Promise<ActivityRollResult | null>;
    /**
     * `roll` passes `marker` to dnd5e. Without it, the actor's rolls made
     * during `roll` are held back; the one `roll` returns goes on the card
     * and the others post as usual.
     */
    forwardsMarker?: boolean;
}

export interface ActivityRollAdapter<Activity = unknown, Actor = unknown> {
    /** dnd5e activity type, e.g. "check", or a custom module's type. */
    type: string;
    /** Registering module id, for logging and conflict warnings. */
    source: string;
    /**
     * The ways this activity can roll for the actor (e.g. one per associated
     * skill/tool of a check). Empty = not rollable. May throw; callers treat
     * that as "unavailable".
     */
    options(activity: Activity, actor: Actor): ActivityRollOption[];
}
