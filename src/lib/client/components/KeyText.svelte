<script lang="ts">
	// A key of 13 groups of 4 characters, to show in a CopyField. It's on one line where that fits.
	// Otherwise its lines are about as long as each other, rather than leaving one group on the last:
	// 7 and 6 groups, or 5, 4 and 4. For that it only wraps after 5, 7 or 9 groups. (Firefox doesn't
	// balance these lines with `text-wrap`.)

	let {
		text,
		label
	}: {
		/** The key, with a dash or a space between its groups. */
		text: string;
		/** What it is, for screen readers. */
		label: string;
	} = $props();

	const parts = $derived.by(() => {
		const groups = text.split(/(?<=[- ])/);
		return [groups.slice(0, 5), groups.slice(5, 7), groups.slice(7, 9), groups.slice(9)].map(
			(part) => part.join('')
		);
	});
</script>

<!-- prettier-ignore -->
<output aria-label={label}>{#each parts as part, index (index)}<span>{part}</span><wbr />{/each}</output>

<style>
	output {
		display: block;
		/* Smaller on the narrowest phones, so 5 groups still fit. */
		font-size: min(1rem, 5.5cqi);
		/* At most 7 groups on a line, of 5 characters each with what's between them. */
		max-width: 35.5ch;
		user-select: all;

		/* Just small enough for all of it to fit on one line. */
		@container (width >= 37rem) {
			font-size: 0.875rem;
			max-width: none;
		}
	}

	span {
		white-space: nowrap;
	}
</style>
