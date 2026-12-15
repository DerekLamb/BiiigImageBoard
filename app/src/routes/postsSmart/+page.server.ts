import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/**
 * /postsSmart was the legacy selection/manage grid. Selection now lives on the
 * dedicated /review page, so preserve old links/bookmarks by redirecting there
 * with the original query string (search, len, page, etc.) intact.
 */
export const load: PageServerLoad = ({ url }) => {
	redirect(307, `/review${url.search}`);
};
