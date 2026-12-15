/**
 * Shared review-listing filter + page size.
 *
 * routes/review/+page.server.ts (load) and routes/api/review/page/+server.ts
 * (GET) call this so both keep identical query behavior. The actual parser and
 * Mongo filter live in `searchFilter.ts` so every image listing uses the same
 * stackable tag/prompt search syntax.
 */
import { buildImageSearchFilter } from './searchFilter';

export const REVIEW_PAGE_SIZE = 200;

export function buildReviewFilter(searchTerm: string, notag: string): any {
	return buildImageSearchFilter(searchTerm, notag);
}
