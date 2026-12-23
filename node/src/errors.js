/** Error hierarchy for pinreap. All errors extend PinterestError. */

export class PinterestError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = new.target.name;
  }
}

export class BootstrapError extends PinterestError {}

export class TransportError extends PinterestError {
  constructor(message, { url = "", cause } = {}) {
    super(message, { cause });
    this.url = url;
  }
}

export class ResourceError extends PinterestError {
  constructor(message, { status = null, code = null, resource = "", payload = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.resource = resource;
    this.payload = payload;
  }
}

export class RateLimitError extends ResourceError {}
export class NotFoundError extends ResourceError {}

export class ImageDownloadError extends PinterestError {
  constructor(message, { url = "", cause } = {}) {
    super(message, { cause });
    this.url = url;
  }
}
