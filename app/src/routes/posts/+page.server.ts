import { redirect } from '@sveltejs/kit';
import { ImageModel } from '$lib/server/models/imageModel';
import { buildImageSearchFilter } from '$lib/server/searchFilter';
import type { PageServerLoad } from './$types';

export const load = (async ({ url, locals }) => {
	if (!locals.user) {
		console.debug('no user:'); //expand out to debug flag check + log user session or some id; works for now
		redirect(307, '/login');
	}

	const { searchParams } = url;
	const imageId: string = searchParams.get('imageId') as string;
	let pageNum: number = parseInt(searchParams.get('page') as string) || 1; //we sure about this?
	const searchTerm: string = (searchParams.get('search') as string) || '';
	const notag: string = (searchParams.get('notag') as string) || '';
	const currPage = Math.max(pageNum, 1);

	let lengthNum = parseInt(searchParams.get('len') as string);
	if (isNaN(lengthNum) || lengthNum < 1 || lengthNum > 100) {
		lengthNum = 24;
	}

	const filter = buildImageSearchFilter(searchTerm, notag);

	let skip = (currPage - 1) * lengthNum;

	if (imageId) {
		const image = await ImageModel.getImageById(imageId);
		if (image) {
			let docsBeforeImage = 0;

			if (Object.keys(filter).length > 0) {
				docsBeforeImage = await countDocumentsBeforeDate(filter, image.uploadDate);
			} else {
				docsBeforeImage = await countDocumentsBeforeDate({}, image.uploadDate);
			}

			pageNum = Math.floor(docsBeforeImage / lengthNum) + 1;
			skip = (pageNum - 1) * lengthNum;
		}
	}

	const [images, totalCount] = await Promise.all([
		ImageModel.findImages(filter, lengthNum, skip),
		ImageModel.countFilteredImages(filter)
	]);
	const numPages = Math.max(1, Math.ceil(totalCount / lengthNum));

	return {
		status: 200,
		images: images,
		pagination: {
			total: totalCount,
			pageCount: numPages,
			currentPage: pageNum,
			itemsPerPage: lengthNum
		},
		searchTerm: searchTerm,
		notag: notag
	};
}) satisfies PageServerLoad;

//need to improve this later... Possibly add it to a model
async function countDocumentsBeforeDate(filter: any, uploadDate: string): Promise<number> {
	const countFilter = { ...filter, uploadDate: { $gt: uploadDate } };

	const count = await ImageModel.countFilteredImages(countFilter);
	return count;
}
