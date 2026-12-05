import axios, { AxiosError, AxiosRequestConfig } from "axios";
import { FortnoxError } from "./errors.js";
import {
  AuthRequiredError,
  EnvVarTokenProvider,
  getTokenProvider,
} from "../auth/index.js";
import { getCurrentUserId, getRequestContext } from "../auth/context.js";
import { ensureLocalAuth } from "./auth.js";
import {
  configuredLocalAccount,
  getLocalAccountProvider,
  listLocalAccounts,
} from "./localAccounts.js";
import {
  FORTNOX_API_BASE_URL,
  RATE_LIMIT_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
  MAX_FETCH_ALL_RESULTS,
  MAX_FETCH_ALL_PAGES,
  FETCH_ALL_PAGE_SIZE,
  FETCH_ALL_DELAY_MS,
} from "../constants.js";

export type FortnoxQueryValue =
  | string
  | number
  | boolean
  | readonly (string | number | boolean)[]
  | undefined;

export interface FortnoxRequestOptions {
  contentType?: string;
  accept?: string;
  responseType?: "json" | "text" | "arraybuffer";
  headers?: Record<string, string>;
  onResponseContentType?: (contentType: string | undefined) => void;
}

// Rate limiting state
let requestTimestamps: number[] = [];
let rateLimitQueue = Promise.resolve();
const maxReadRetries = 2;
const maxRetryDelayMs = 30000;

/**
 * Simple rate limiter for Fortnox API (25 requests per 5 seconds)
 */
function waitForRateLimit(): Promise<void> {
  const slot = rateLimitQueue.then(async () => {
    while (true) {
      const now = Date.now();
      requestTimestamps = requestTimestamps.filter(
        (timestamp) => now - timestamp < RATE_LIMIT_WINDOW_MS,
      );
      if (requestTimestamps.length < RATE_LIMIT_REQUESTS) {
        requestTimestamps.push(now);
        return;
      }
      await delay(RATE_LIMIT_WINDOW_MS - (now - requestTimestamps[0]) + 50);
    }
  });
  rateLimitQueue = slot;
  return slot;
}

function retryDelayMs(retryAfter: unknown, retries: number): number {
  const value =
    typeof retryAfter === "string" || typeof retryAfter === "number"
      ? String(retryAfter).trim()
      : "";
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date)
    ? Math.max(0, date - Date.now())
    : 1000 * 2 ** retries;
}

/**
 * Make an authenticated request to the Fortnox API
 * Automatically uses the current user context in remote mode
 */
export async function fortnoxRequest<T>(
  endpoint: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
  data?: unknown,
  params?: Record<string, FortnoxQueryValue>,
  options: FortnoxRequestOptions = {},
): Promise<T> {
  // Get access token using the token provider
  // In local mode, userId is undefined and ignored
  // In remote mode, userId comes from the request context
  const account = getRequestContext()?.account;
  let tokenProvider = account
    ? getLocalAccountProvider(account)
    : getTokenProvider();
  const userId = getCurrentUserId();
  let accessToken: string;

  try {
    accessToken = await tokenProvider.getAccessToken(userId);
  } catch (error) {
    if (
      !(
        tokenProvider instanceof EnvVarTokenProvider &&
        error instanceof AuthRequiredError
      )
    ) {
      throw error;
    }

    if (
      account &&
      (account !== configuredLocalAccount() ||
        listLocalAccounts().includes(account))
    ) {
      throw new FortnoxError(
        `Company '${account}' needs authorization. Use fortnox_connect_company with reconnect=true.`,
        error.code,
        "Reconnect the same Fortnox account using fortnox_connect_company with reconnect=true.",
      );
    }
    await ensureLocalAuth();
    tokenProvider = getTokenProvider();
    accessToken = await tokenProvider.getAccessToken(userId);
  }

  // Clean undefined params
  const cleanParams: Record<
    string,
    string | number | boolean | readonly (string | number | boolean)[]
  > = {};
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        cleanParams[key] = value;
      }
    }
  }

  const isFormData =
    typeof FormData !== "undefined" && data instanceof FormData;
  const config: AxiosRequestConfig = {
    method,
    url: `${FORTNOX_API_BASE_URL}${endpoint}`,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(isFormData
        ? {}
        : { "Content-Type": options.contentType ?? "application/json" }),
      Accept: options.accept ?? "application/json",
      ...options.headers,
    },
    timeout: 30000,
    params: Object.keys(cleanParams).length > 0 ? cleanParams : undefined,
    paramsSerializer: {
      serialize: (values) => {
        const serialized = new URLSearchParams();
        for (const [key, value] of Object.entries(values)) {
          if (Array.isArray(value)) {
            for (const item of value) {
              serialized.append(key, String(item));
            }
          } else if (value !== undefined && value !== null) {
            serialized.append(key, String(value));
          }
        }
        return serialized.toString();
      },
    },
    data,
    responseType: options.responseType,
  };

  for (let retries = 0; ; retries++) {
    await waitForRateLimit();
    let response;
    try {
      response = await axios<T>(config);
    } catch (error) {
      if (
        method === "GET" &&
        retries < maxReadRetries &&
        error instanceof AxiosError &&
        error.response?.status === 429
      ) {
        const retryAfter = Object.entries(error.response.headers ?? {}).find(
          ([name]) => name.toLowerCase() === "retry-after",
        )?.[1];
        const waitTime = retryDelayMs(retryAfter, retries);
        if (waitTime <= maxRetryDelayMs) {
          await delay(waitTime);
          continue;
        }
      }
      const apiError = handleApiError(error, endpoint);
      if (
        method !== "GET" &&
        error instanceof AxiosError &&
        (!error.response || error.response.status >= 500)
      ) {
        throw new FortnoxError(
          `${apiError.message} Write outcome is unknown. Verify the record in Fortnox before retrying.`,
          "WRITE_OUTCOME_UNKNOWN",
          "Verify the record in Fortnox before retrying the write.",
          error.response?.status,
        );
      }
      throw apiError;
    }
    const contentType = response.headers["content-type"];
    options.onResponseContentType?.(
      typeof contentType === "string" ? contentType : undefined,
    );
    return response.data;
  }
}

/**
 * Handle API errors with descriptive messages
 */
export function handleApiError(error: unknown, context?: string): Error {
  const prefix = context ? `[${context}] ` : "";

  if (error instanceof AxiosError) {
    const status = error.response?.status;
    const data = error.response?.data;
    const upstream =
      data?.ErrorInformation?.code ??
      data?.ErrorInformation?.Code ??
      data?.code ??
      data?.error;
    const fortnoxCode =
      typeof upstream === "string" || typeof upstream === "number"
        ? upstream
        : undefined;
    const createError = (message: string, code: string, action: string) =>
      new FortnoxError(
        `${prefix}${message}`,
        code,
        action,
        status,
        fortnoxCode,
      );
    switch (fortnoxCode) {
      case "period_locked":
        return createError(
          "The bookkeeping period is locked.",
          "PERIOD_LOCKED",
          "Check the locked period in Fortnox before changing the posting date.",
        );
      case "insufficient_scope":
        return createError(
          "The Fortnox token is missing a required scope.",
          "INSUFFICIENT_SCOPE",
          "Authorize the required scope for the same company.",
        );
      case "module_not_enabled":
        return createError(
          "The Fortnox module is not enabled.",
          "MODULE_UNAVAILABLE",
          "Check the company's Fortnox licenses and module access.",
        );
    }

    // Extract Fortnox-specific error message
    const fortnoxError =
      data?.ErrorInformation?.message ||
      data?.ErrorInformation?.Message ||
      data?.message ||
      data?.error;

    switch (status) {
      case 400:
        return createError(
          `Bad request: ${fortnoxError || "Invalid parameters"}.`,
          "INVALID_REQUEST",
          "Check the required fields and values.",
        );
      case 401:
        return createError(
          "Authentication failed. The access token may be expired or invalid.",
          "AUTHORIZATION_REQUIRED",
          "Refresh authorization for the same company.",
        );
      case 403:
        return createError(
          "Permission denied by Fortnox.",
          "PERMISSION_DENIED",
          "Check the app scopes and company module permissions.",
        );
      case 404:
        return createError(
          "Resource not found. The requested item does not exist or has been deleted.",
          "NOT_FOUND",
          "Verify the record identifier and company.",
        );
      case 429:
        return createError(
          "Rate limit exceeded. Fortnox allows 25 requests per 5 seconds.",
          "RATE_LIMITED",
          "Wait before retrying.",
        );
      case 500:
      case 502:
      case 503:
        return createError(
          `Fortnox server error (${status}). The service may be temporarily unavailable.`,
          "UPSTREAM_UNAVAILABLE",
          "Try again later.",
        );
      default:
        return createError(
          status === undefined
            ? "Could not reach Fortnox."
            : `API error ${status}: ${fortnoxError || "Unexpected response"}`,
          status === undefined ? "UPSTREAM_UNAVAILABLE" : "UPSTREAM_ERROR",
          "Check the error and Fortnox status before retrying.",
        );
    }
  }

  if (error instanceof Error) {
    if (error instanceof FortnoxError || error instanceof AuthRequiredError)
      return error;
    if (
      error.message.includes("ECONNABORTED") ||
      error.message.includes("timeout")
    ) {
      return new Error(
        `${prefix}Request timed out. The Fortnox API is not responding. Please try again.`,
      );
    }
    if (
      error.message.includes("ENOTFOUND") ||
      error.message.includes("ECONNREFUSED")
    ) {
      return new Error(
        `${prefix}Cannot connect to Fortnox API. Check your internet connection.`,
      );
    }
    return new Error(`${prefix}${error.message}`);
  }

  return new Error(`${prefix}Unexpected error: ${String(error)}`);
}

/**
 * Format a date for Fortnox API (YYYY-MM-DD)
 */
export function formatDate(date: Date): string {
  return date.toISOString().split("T")[0];
}

/**
 * Parse a Fortnox date string to Date object
 */
export function parseDate(dateStr: string): Date {
  return new Date(dateStr);
}

/**
 * Configuration for fetchAllPages
 */
export interface FetchAllConfig {
  /** Maximum total results to fetch (default: MAX_FETCH_ALL_RESULTS) */
  maxResults?: number;
  /** Maximum pages to fetch (default: MAX_FETCH_ALL_PAGES) */
  maxPages?: number;
  /** Page size for each request (default: FETCH_ALL_PAGE_SIZE) */
  pageSize?: number;
  /** Delay between page requests in ms (default: FETCH_ALL_DELAY_MS) */
  delayBetweenPages?: number;
}

/**
 * Result from fetchAllPages
 */
export interface FetchAllResult<T> {
  /** All items fetched */
  items: T[];
  /** Total count from API (may be higher than items.length if truncated) */
  total: number;
  /** Number of pages fetched */
  pagesFetched: number;
  /** Whether results were truncated due to limits */
  truncated: boolean;
  /** Reason for truncation if truncated is true */
  truncationReason?: string;
}

/**
 * Delay execution for specified milliseconds
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch all pages of a paginated Fortnox API endpoint
 *
 * This function automatically paginates through all results from a Fortnox endpoint.
 * It includes safety limits to prevent runaway queries and respects rate limits.
 *
 * @param endpoint - API endpoint (e.g., "/3/invoices")
 * @param params - Query parameters to pass to each request
 * @param extractItems - Function to extract items array from response
 * @param extractTotal - Function to extract total count from response
 * @param config - Optional configuration for limits and delays
 * @returns All items fetched with metadata about the fetch operation
 *
 * @example
 * const result = await fetchAllPages<Invoice, InvoiceListResponse>(
 *   "/3/invoices",
 *   { filter: "unpaid" },
 *   (r) => r.Invoices || [],
 *   (r) => r.MetaInformation?.["@TotalResources"] || 0
 * );
 */
export async function fetchAllPages<T, R>(
  endpoint: string,
  params: Record<string, string | number | boolean | undefined>,
  extractItems: (response: R) => T[],
  extractTotal: (response: R) => number,
  config?: FetchAllConfig,
): Promise<FetchAllResult<T>> {
  const maxResults = config?.maxResults ?? MAX_FETCH_ALL_RESULTS;
  const maxPages = config?.maxPages ?? MAX_FETCH_ALL_PAGES;
  const pageSize = config?.pageSize ?? FETCH_ALL_PAGE_SIZE;
  const delayMs = config?.delayBetweenPages ?? FETCH_ALL_DELAY_MS;

  const allItems: T[] = [];
  let page = 1;
  let total = 0;
  let hasMore = true;
  let truncated = false;
  let truncationReason: string | undefined;

  while (hasMore) {
    // Check page limit
    if (page > maxPages) {
      truncated = true;
      truncationReason = `Reached maximum page limit (${maxPages} pages). Use filters to narrow results.`;
      break;
    }

    // Check result limit
    if (allItems.length >= maxResults) {
      truncated = true;
      truncationReason = `Reached maximum result limit (${maxResults} items). Use filters to narrow results.`;
      break;
    }

    // Make request
    const response = await fortnoxRequest<R>(endpoint, "GET", undefined, {
      ...params,
      limit: pageSize,
      page,
    });

    const items = extractItems(response);
    total = extractTotal(response);

    if (items.length === 0) {
      hasMore = false;
    } else {
      const remaining = maxResults - allItems.length;
      if (items.length > remaining) {
        allItems.push(...items.slice(0, remaining));
        truncated = true;
        truncationReason = `Reached maximum result limit (${maxResults} items). Use filters to narrow results.`;
        break;
      }
      allItems.push(...items);

      // Check if we've fetched all available items
      if (allItems.length >= total) {
        hasMore = false;
      } else {
        page++;
        // Delay to respect rate limits (except on last page)
        if (hasMore) {
          await delay(delayMs);
        }
      }
    }
  }

  return {
    items: allItems,
    total,
    pagesFetched: page,
    truncated,
    truncationReason,
  };
}
