<script lang="ts">
    /**
     * User-written HTML (a tracked item's description), cleaned and then
     * enriched. Shows the cleaned HTML (without players' hidden secrets)
     * until enrichment is done, or if it fails.
     */
    import { cleanRichText, enrichRichText } from "../foundry/richText";

    type Props = {
        html: string;
        /** The actor the text belongs to: links and inline rolls resolve against it. */
        actorUuid?: string | null;
    };

    const { html, actorUuid = null }: Props = $props();

    let enriched = $state<{ source: string; html: string } | null>(null);
    const content = $derived(
        enriched?.source === html ? enriched.html : cleanRichText(html),
    );

    $effect(() => {
        const source = html;
        const relativeTo = actorUuid;
        let cancelled = false;
        const load = async () => {
            try {
                const result = await enrichRichText(source, relativeTo);
                if (!cancelled) enriched = { source, html: result };
            } catch {
                // Keep showing the cleaned HTML.
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
    });
</script>

{@html content}
