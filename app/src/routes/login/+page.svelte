<script lang="ts">
	import { authClient } from '$lib/auth-client';
	import { goto } from '$app/navigation';

	let email = $state('');
	let password = $state('');
	let error = $state('');
	let isLoading = $state(false);

	async function handleLogin(event: SubmitEvent) {
		event.preventDefault();
		error = '';
		isLoading = true;

		try {
			const { error: authError } = await authClient.signIn.email({
				email,
				password
			});

			if (authError) {
				error = authError.message || 'Login failed';
				return;
			}

			// Redirect on successful login
			goto('/');
		} catch (e) {
			// A rejected promise (offline, CORS, 5xx) must not leave the button
			// stuck on "Logging in…".
			error = e instanceof Error ? e.message : 'Login failed';
		} finally {
			isLoading = false;
		}
	}
</script>

<main>
	<section class="loginCard" aria-labelledby="login-title">
		<h1 id="login-title">Login</h1>
		<!--
			method="post" is a safety net, not the real path: the handler calls
			preventDefault and talks to better-auth. If the click lands before
			hydration attaches the handler, a native GET would put the password in
			the URL and browser history; a POST keeps it in the request body.
		-->
		<form method="post" onsubmit={handleLogin}>
			{#if error}
				<div class="error" role="alert">{error}</div>
			{/if}
			<label>
				Email
				<input
					type="email"
					name="email"
					id="email"
					bind:value={email}
					autocomplete="email"
					required
				/>
			</label>
			<label>
				Password
				<input
					type="password"
					name="password"
					id="password"
					bind:value={password}
					autocomplete="current-password"
					required
				/>
			</label>
			<button type="submit" disabled={isLoading}>
				{isLoading ? 'Logging in…' : 'Login'}
			</button>
		</form>
	</section>
</main>

<style>
	main {
		display: flex;
		flex: 1;
		align-items: center;
		justify-content: center;
		min-height: calc(100vh - var(--app-chrome));
		min-height: calc(100dvh - var(--app-chrome));
		padding: 2rem 1rem;
		box-sizing: border-box;
	}

	.loginCard {
		width: min(100%, 22rem);
		box-sizing: border-box;
		padding: 2rem;
		background: var(--bg-card);
		border: 1px solid var(--border-color);
		border-radius: 12px;
		box-shadow: 0 10px 30px rgb(0 0 0 / 0.12);
	}

	h1 {
		margin: 0 0 1.5rem;
		font-family: 'Orbitron', sans-serif;
		font-size: 1.75rem;
		letter-spacing: 0.05em;
		color: var(--text-accent);
		text-align: center;
	}

	form {
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}

	label {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.9rem;
		font-weight: 600;
		color: var(--text-primary);
	}

	input {
		width: 100%;
		box-sizing: border-box;
		padding: 0.7rem 0.8rem;
		font-family: 'Montserrat', sans-serif;
		font-size: 16px;
		color: var(--text-primary);
		background: var(--bg-input);
		border: 1px solid var(--border-color);
		border-radius: 8px;
		transition:
			border-color 0.2s ease,
			box-shadow 0.2s ease;
	}

	input::placeholder {
		color: var(--text-muted);
	}

	input:focus {
		outline: none;
		border-color: var(--text-accent);
		box-shadow: 0 0 0 3px color-mix(in srgb, var(--text-accent) 25%, transparent);
	}

	button {
		padding: 0.7rem 1rem;
		font-family: 'Montserrat', sans-serif;
		font-size: 1rem;
		font-weight: 600;
		color: #fff;
		background: var(--button-primary);
		border: none;
		border-radius: 8px;
		cursor: pointer;
		transition:
			filter 0.2s ease,
			transform 0.1s ease;
	}

	button:hover:not(:disabled) {
		filter: brightness(1.12);
	}

	button:active:not(:disabled) {
		transform: translateY(1px);
	}

	button:focus-visible {
		outline: 2px solid var(--text-accent);
		outline-offset: 2px;
	}

	button:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.error {
		padding: 0.6rem 0.75rem;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.9rem;
		color: var(--error-text);
		background: var(--error-bg);
		border: 1px solid var(--error-border);
		border-radius: 8px;
	}
</style>
