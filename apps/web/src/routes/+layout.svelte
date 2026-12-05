<script lang="ts">
	import '@fontsource-variable/onest';
	import '#lib/styles/tokens.css';
	import '#lib/styles/base.css';
	import favicon from '#lib/assets/favicon.svg';
	import { navigating, page } from '$app/state';
	import { SPLASH_SCREENS } from '#lib/brand/splash-screens.ts';
	import { preferences } from '#lib/preferences.svelte.ts';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();

	$effect(() => preferences.persist());

	// The page's buttons work while this is set: on from hydration (a layout's effects run after
	// its page's), off while a client navigation loads. e2e specs wait for it (e2e/test.ts).
	$effect(() => {
		document.documentElement.toggleAttribute('data-hydrated', !navigating.to);
	});

	// Link previews need absolute image URLs (see brand/ for how the cards are made).
	const description = 'Small signals of light in the dark: a personal news reader.';
	const imageAlt =
		'A cheerful old man with a firefly lantern rides an open book through a night sky full of fireflies, next to the words “hotaru 蛍, small signals of light in the dark.”';
</script>

<svelte:head>
	<link rel="icon" href={favicon} type="image/svg+xml" />
	{#each SPLASH_SCREENS as screen (screen.href)}
		<link rel="apple-touch-startup-image" href={screen.href} media={screen.media} />
	{/each}
	<meta name="description" content={description} />
	<meta property="og:type" content="website" />
	<meta property="og:site_name" content="Hotaru" />
	<meta property="og:title" content="Hotaru" />
	<meta property="og:description" content={description} />
	<meta property="og:image" content={new URL('/social/og.png', page.url.origin).href} />
	<meta property="og:image:width" content="1200" />
	<meta property="og:image:height" content="630" />
	<meta property="og:image:alt" content={imageAlt} />
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:title" content="Hotaru" />
	<meta name="twitter:description" content={description} />
	<meta name="twitter:image" content={new URL('/social/x.png', page.url.origin).href} />
	<meta name="twitter:image:alt" content={imageAlt} />
</svelte:head>

{@render children()}
