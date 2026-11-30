<script lang="ts">
	import Authorize from '#lib/client/mcp/Authorize.svelte';
</script>

<main>
	<Authorize />
</main>

<style>
	main {
		flex: 1;
		overflow: auto;
		/* So the legend that's only for screen readers scrolls along, like in Settings.svelte,
		   instead of making the whole page higher. */
		position: relative;
	}
</style>
