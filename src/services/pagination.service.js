// Shared pagination contract for paginated list endpoints
// (public products, admin users): query params `page` and `size`,
// response sibling metadata
//   pagination: { totalCount, page, totalPages, pageSize }
// `data` always remains the current page's item array.

export const DEFAULT_PAGE = 1;
export const DEFAULT_PAGE_SIZE = 12;
export const MAX_PAGE_SIZE = 50;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parsePositiveInteger(raw, name) {
  const value = String(raw).trim();
  if (!/^\d+$/.test(value)) {
    throw httpError(400, `${name} must be a positive integer`);
  }
  return Number(value);
}

/**
 * Validate `page`/`size` query params. Defaults: page 1, size 12.
 * Invalid values (non-integer, zero/negative, size above the
 * maximum) throw a clear 400.
 */
export function parsePaginationParams(query = {}) {
  let page = DEFAULT_PAGE;
  let pageSize = DEFAULT_PAGE_SIZE;

  if (query.page !== undefined) {
    page = parsePositiveInteger(query.page, "page");
    if (page < 1) {
      throw httpError(400, "page must be at least 1");
    }
  }
  if (query.size !== undefined) {
    pageSize = parsePositiveInteger(query.size, "size");
    if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw httpError(
        400,
        `size must be between 1 and ${MAX_PAGE_SIZE}`
      );
    }
  }

  return { page, pageSize };
}

/** Metadata object returned next to the page items array. */
export function buildPagination(totalCount, page, pageSize) {
  return {
    totalCount,
    page,
    totalPages: Math.ceil(totalCount / pageSize),
    pageSize,
  };
}

/** Skip/limit values for a validated page/pageSize pair. */
export function paginationWindow(page, pageSize) {
  return { skip: (page - 1) * pageSize, limit: pageSize };
}
