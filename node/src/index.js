/**
 * pinreap — search Pinterest, browse a local image wall, download pins.
 *
 * Quick start:
 *   import { PinterestClient } from "pinreap";
 *   const client = new PinterestClient();
 *   for await (const pin of client.search("cyberpunk city", { limit: 10 })) {
 *     console.log(pin.title, pin.imageUrl("orig"));
 *   }
 *   await client.searchAndDownload("cyberpunk city", "out", { limit: 50 });
 */

export { PinterestClient, parsePinId, parseUsername, parseBoardRef, BASE_URL } from "./client.js";
export { Pin, Board, User, pickImageUrl, IMAGE_SIZE_ORDER, RESIZABLE_SIZES } from "./models.js";
export {
  downloadImage, downloadPins, fetchImage, rewriteImageSize, normalizeSize,
  pinFilename, urlFilename, slugify, DEFAULT_USER_AGENT,
} from "./download.js";
export {
  PinterestError, BootstrapError, TransportError, ResourceError, RateLimitError,
  NotFoundError, ImageDownloadError,
} from "./errors.js";

export const VERSION = "0.1.0";
