import { ImageModel, type AppImageData } from '$lib/server/models/imageModel';
import { EmbeddingModel } from '$lib/server/models/embeddingModel';
import { MapModel } from '$lib/server/models/mapModel';
import { FileModel } from '$lib/server/models/fileModel';
import { localImageStorage } from '$lib/server/services/imageStorageAdapter/localImageStorage';
import { localImageProcessing } from '$lib/server/services/imageStorageAdapter/localImageProcessing';
import { trashService } from '$lib/server/services/trashService';
import { dhash } from '$lib/server/services/perceptualHash';

const constDefaultPath = 'images/';

interface imgFile extends File {
	name: string;
}

class ImageController {
	defaultPath: string;

	constructor(defaultPath: string = 'images/') {
		this.defaultPath = defaultPath;
	}

	async getImage(id: string) {
		const image = await ImageModel.getImageById(id);
		return image;
	}

	async getImageByTimestamp(timestamp: string) {
		const image = await ImageModel.getImageByTimestamp(timestamp);
		return image;
	}

	async getAdjacents(sort: keyof AppImageData, value: string) {
		return await ImageModel.getAdjacents(sort, value);
	}

	async getImagePage(params: { page: number; length: number; search?: string; sort?: string }) {
		const search = params.search || '';
		const filter = search ? { tags: { $regex: search, $options: 'i' } } : {};
		const length = params.length;
		const skip = (params.page - 1) * length;
		const sort = params.sort;

		const images = await ImageModel.findImages(filter, length, skip, sort);

		return images;
	}

	async getImageCount() {
		return await ImageModel.countAllImages();
	}

	/**
	 * Soft-delete one or more images. Files move to `trash/<id>/` and a doc
	 * snapshot is written, so `restoreImage` can undo the whole gesture. See
	 * `services/trashService.ts` and `services/imagePaths.ts`.
	 */
	/**
	 * Deleting an image also removes its derived embedding vectors and map
	 * points, so search/map counts stay consistent and no ghost points remain.
	 * Best-effort: a cleanup failure must not resurrect a successfully trashed
	 * image; the incremental embedding / map place jobs will reconcile later.
	 */
	private async removeDerivedData(imageId: string): Promise<void> {
		try {
			await EmbeddingModel.deleteForImage(imageId);
		} catch (error) {
			console.warn(`Failed to remove embeddings for deleted image ${imageId}:`, error);
		}
		try {
			await MapModel.removePointsForImage(imageId);
		} catch (error) {
			console.warn(`Failed to remove map points for deleted image ${imageId}:`, error);
		}
	}

	async deleteImage(imageData: AppImageData | AppImageData[] | string | string[]) {
		const entries = Array.isArray(imageData) ? imageData : [imageData];
		const results = [];

		for (const entry of entries) {
			const requestedId = typeof entry === 'string' ? entry : entry._id;
			const image = await ImageModel.getImageById(requestedId);
			if (!image) {
				results.push({
					success: false,
					message: `Image ${requestedId} not found`,
					id: requestedId
				});
				continue;
			}

			try {
				const trashed = await trashService.trashImage(image);
				if (trashed.success) {
					await this.removeDerivedData(image._id);
				}
				results.push({
					success: trashed.success,
					message: trashed.success ? 'Image moved to trash' : trashed.message,
					id: image._id
				});
			} catch (error: any) {
				console.error('Error deleting image:', error);
				results.push({
					success: false,
					message: 'Failed to delete image',
					id: image._id
				});
			}
		}

		const successCount = results.filter((r) => r.success).length;
		const totalCount = results.length;

		return {
			success: successCount > 0,
			message: `Deleted ${successCount} of ${totalCount} images`,
			results: results
		};
	}

	/** Restore soft-deleted images from the trash. */
	async restoreImage(imageIds: string | string[]) {
		const ids = Array.isArray(imageIds) ? imageIds : [imageIds];
		const results = [];

		for (const id of ids) {
			try {
				const restored = await trashService.restoreImage(id);
				results.push({ success: restored.success, message: restored.message, id });
			} catch (error: any) {
				console.error('Error restoring image:', error);
				results.push({ success: false, message: 'Failed to restore image', id });
			}
		}

		const successCount = results.filter((r) => r.success).length;
		return {
			success: successCount > 0,
			message: `Restored ${successCount} of ${results.length} images`,
			results
		};
	}

	async addImage(imageData: AppImageData, buffer: Buffer) {
		const writeResult = await localImageStorage.writeImage(imageData.imagePath, buffer);
		if (!writeResult.success) {
			// Failing fast here avoids orphaned DB records pointing at missing files.
			throw new Error(writeResult.message || `Failed to save image to ${imageData.imagePath}`);
		}
		return await ImageModel.addImage(imageData);
	}

	async updateImageProperty<ImageProp extends keyof AppImageData>(
		id: string,
		propToUpdate: ImageProp,
		value: AppImageData[ImageProp]
	) {
		const results = await ImageModel.updateImage(id, propToUpdate, value);
		return {
			success: results.success,
			updatedImage: results.document
		};
	}

	async addImageToGroup(imageId: string, groupId: string) {
		try {
			let imageGroups = (await ImageModel.getImageById(imageId)).group;
			if (imageGroups.indexOf(groupId) !== -1) {
				throw Error('group already exists on image');
			}

			imageGroups.push(groupId);
			const results = await ImageModel.updateImage(imageId, 'group', imageGroups);

			return {
				success: results.success,
				message: 'group added to ' + results.document?._id
			};
		} catch (error: any) {
			return {
				success: false,
				error: error.message
			};
		}
	}

	/**
	 * Process a new image upload.
	 * Saves image to disk and inserts metadata into database.
	 * Thumbnail generation and prompt extraction are deferred to the background task queue
	 * (imageProcessor.processAllImages()) to avoid blocking the upload response.
	 * @returns Structured result indicating success, duplicate, or error state.
	 */
	async newImage(
		file: imgFile,
		uniqueID: string
	): Promise<{ status: 'success' | 'duplicate' | 'error'; data?: any; error?: string }> {
		// Read file into buffer for hashing and storage
		let buffer = Buffer.from(await file.arrayBuffer());
		let hash = await FileModel.hashFile(buffer);

		if ((await ImageModel.uniqueHash(hash)) > 0) {
			console.log(`Duplicate image skipped. _id:${hash} file.name:${file.name}`);
			return { status: 'duplicate', error: `Duplicate: ${file.name}` };
		}

		const supportedVideo = ['mp4', 'webm'];
		let ext = file.name.split('.').pop() ?? '';
		let newFileName = `${uniqueID}.${ext}`;

		let type: 'image' | 'video' = supportedVideo.includes(ext) ? 'video' : 'image';

		// Compute perceptual dHash for image-type uploads (not video)
		let perceptualHash: string | undefined;
		if (type === 'image') {
			try {
				perceptualHash = await dhash(buffer);
			} catch (err) {
				console.warn(`Failed to compute dHash for ${file.name}: ${err}`);
			}
		}

		const imageDataObj: AppImageData = {
			_id: hash,
			originalName: file.name,
			sanitizedFilename: newFileName,
			imagePath: `${this.defaultPath}${newFileName}`,
			uploadDate: uniqueID,
			thumbnailPath: '',
			group: [],
			tags: [],
			type: type,
			dhash: perceptualHash
		};

		try {
			// Save image to disk and insert metadata into database
			// Thumbnail/prompt work is deferred to background processor
			const dbResults = await this.addImage(imageDataObj, buffer);

			// Release buffer reference to allow GC to reclaim memory
			// Image is now safely on disk, buffer is no longer needed
			buffer = Buffer.alloc(0);

			return { status: 'success', data: dbResults };
		} catch (error: any) {
			console.error(`Failed to upload image "${file.name}":`, error);
			return { status: 'error', error: error.message || String(error) };
		}
	}

	async updateAllThumbnails() {
		const total = await ImageModel.countAllImages();
		const page = total / 500;
		for (let i = 0; i < page; i++) {
			const images = await ImageModel.findImages({}, 500, i * 500);
			for (let j = 0; j < images.length; j++) {
				const imageData = images[j];
				const buffer = await FileModel.read(imageData.imagePath);
				await localImageProcessing.createThumbnail(imageData, buffer);
			}
		}
	}

	async updateMissingThumbnails() {
		const images = await ImageModel.findImages({ thumbnailPath: '' });
		for (let i = 0; i < images.length; i++) {
			const imageData = images[i];
			const buffer = await FileModel.read(imageData.imagePath);
			await localImageProcessing.createThumbnail(imageData, buffer);
		}
	}
}

export default new ImageController(constDefaultPath);
