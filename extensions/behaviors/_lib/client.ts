/**
 * A small client for the OVHcloud API, shared by the `@mimor/ovh/*` behaviors.
 *
 * Every call is signed the way OVH asks for: the application secret, the
 * consumer key, the method, the full URL, the body and the server-aligned
 * timestamp, joined with `+` and hashed with SHA-1.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";

/** The OVH API regions, by the name the official SDKs use for them. */
export const ENDPOINTS = {
  "ovh-eu": "https://eu.api.ovh.com/1.0",
  "ovh-ca": "https://ca.api.ovh.com/1.0",
  "ovh-us": "https://api.us.ovhcloud.com/1.0",
} as const;

/** The global arguments every OVH behavior takes: where to call and as whom. */
export const OvhCredentialsSchema = z.object({
  endpoint: z.enum(["ovh-eu", "ovh-ca", "ovh-us"]).default("ovh-eu")
    .describe("OVH API region; ovh-eu for accounts at ovh.com/nl/be/fr/…"),
  applicationKey: z.string().min(1).meta({ sensitive: true })
    .describe(
      "Application key, e.g. ${{ vault.get(default, ovh-application-key) }}",
    ),
  applicationSecret: z.string().min(1).meta({ sensitive: true })
    .describe(
      "Application secret, e.g. ${{ vault.get(default, ovh-application-secret) }}",
    ),
  consumerKey: z.string().min(1).meta({ sensitive: true })
    .describe("Consumer key, e.g. ${{ vault.get(default, ovh-consumer-key) }}"),
});

/** Credentials and region, as the behaviors receive them. */
export type OvhCredentials = z.infer<typeof OvhCredentialsSchema>;

/** The HTTP methods the OVH API accepts. */
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/** An error the OVH API answered with, carrying its status and message. */
export class OvhApiError extends Error {
  /** HTTP status of the failed call. */
  readonly status: number;
  /** OVH's own error class, such as `Client::NotFound`, when it sent one. */
  readonly errorClass?: string;

  constructor(
    method: string,
    path: string,
    status: number,
    message: string,
    errorClass?: string,
  ) {
    super(`OVH ${method} ${path} failed with ${status}: ${message}`);
    this.name = "OvhApiError";
    this.status = status;
    this.errorClass = errorClass;
  }
}

/** The part of `fetch` the client uses, so tests can stand in for the API. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Waits between tries; tests pass one that does not wait. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** How often a call that OVH rate-limits (HTTP 429) is made before giving up. */
export const MAX_ATTEMPTS = 4;

/** The longest wait before a retry, whatever `Retry-After` asks. */
const MAX_RETRY_WAIT_MS = 30_000;

/**
 * How long to wait before retrying a rate-limited call: what `Retry-After`
 * asks in seconds, or one second more per attempt when it says nothing.
 */
export function retryWait(retryAfter: string | null, attempt: number): number {
  const seconds = Number(retryAfter);
  const ms = retryAfter !== null && retryAfter.trim() !== "" &&
      Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : attempt * 1000;
  return Math.min(ms, MAX_RETRY_WAIT_MS);
}

/** Wait `ms`, or fail at once when the run is cancelled. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Hex SHA-1 of a string, as the OVH signature wants it. */
export async function sha1Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The `X-Ovh-Signature` header value for one call. */
export async function sign(input: {
  applicationSecret: string;
  consumerKey: string;
  method: string;
  url: string;
  body: string;
  timestamp: number;
}): Promise<string> {
  const { applicationSecret, consumerKey, method, url, body, timestamp } =
    input;
  const payload = [applicationSecret, consumerKey, method, url, body, timestamp]
    .join("+");
  return "$1$" + await sha1Hex(payload);
}

/** A signed OVH API client for one set of credentials. */
export class OvhClient {
  readonly #creds: OvhCredentials;
  readonly #fetch: Fetch;
  readonly #signal?: AbortSignal;
  readonly #sleep: Sleep;
  #timeDelta?: number;

  constructor(
    creds: OvhCredentials,
    options: { fetch?: Fetch; signal?: AbortSignal; sleep?: Sleep } = {},
  ) {
    this.#creds = creds;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#signal = options.signal;
    this.#sleep = options.sleep ?? sleep;
  }

  /** The base URL calls go to, such as `https://eu.api.ovh.com/1.0`. */
  get baseUrl(): string {
    return ENDPOINTS[this.#creds.endpoint ?? "ovh-eu"];
  }

  /** Seconds between OVH's clock and ours, fetched once per client. */
  async #delta(): Promise<number> {
    if (this.#timeDelta === undefined) {
      const res = await this.#fetch(`${this.baseUrl}/auth/time`, {
        method: "GET",
        signal: this.#signal,
      });
      if (!res.ok) {
        throw new OvhApiError(
          "GET",
          "/auth/time",
          res.status,
          await res.text(),
        );
      }
      const text = await res.text();
      const serverTime = Number(text);
      if (text.trim() === "" || !Number.isFinite(serverTime)) {
        throw new OvhApiError(
          "GET",
          "/auth/time",
          res.status,
          `expected a timestamp, got ${JSON.stringify(text.slice(0, 80))}`,
        );
      }
      this.#timeDelta = serverTime - Math.floor(Date.now() / 1000);
    }
    return this.#timeDelta;
  }

  /**
   * Call the API and return the parsed JSON answer (null for an empty one).
   * `query` values that are undefined are left out of the URL. A call OVH
   * rate-limits (HTTP 429) was not carried out, so it is made again after the
   * wait OVH asks for, up to `MAX_ATTEMPTS` times in all.
   */
  async request<T = unknown>(
    method: HttpMethod,
    path: string,
    options: {
      body?: unknown;
      query?: Record<string, string | number | boolean | undefined>;
    } = {},
  ): Promise<T> {
    let url = this.baseUrl + path;
    const params = Object.entries(options.query ?? {})
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) =>
        `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`
      );
    if (params.length > 0) url += "?" + params.join("&");

    const body = options.body === undefined ? "" : JSON.stringify(options.body);
    let res: Response;
    let text: string;
    for (let attempt = 1;; attempt++) {
      const timestamp = Math.floor(Date.now() / 1000) + await this.#delta();
      const signature = await sign({
        applicationSecret: this.#creds.applicationSecret,
        consumerKey: this.#creds.consumerKey,
        method,
        url,
        body,
        timestamp,
      });

      res = await this.#fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Ovh-Application": this.#creds.applicationKey,
          "X-Ovh-Consumer": this.#creds.consumerKey,
          "X-Ovh-Timestamp": String(timestamp),
          "X-Ovh-Signature": signature,
        },
        body: body === "" ? undefined : body,
        signal: this.#signal,
      });
      text = await res.text();
      if (res.status !== 429 || attempt >= MAX_ATTEMPTS) break;
      await this.#sleep(
        retryWait(res.headers.get("Retry-After"), attempt),
        this.#signal,
      );
    }

    if (!res.ok) {
      let message = text;
      let errorClass: string | undefined;
      try {
        const parsed = JSON.parse(text);
        message = parsed.message ?? text;
        errorClass = parsed.class;
      } catch {
        // not JSON: keep the raw text
      }
      if (res.status === 403 && /not been granted/i.test(message)) {
        message += await this.#grantedRulesHint();
      }
      throw new OvhApiError(method, path, res.status, message, errorClass);
    }
    if (text === "") return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new OvhApiError(
        method,
        path,
        res.status,
        "the answer is not JSON",
      );
    }
  }

  /** GET a path. */
  get<T = unknown>(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<T> {
    return this.request<T>("GET", path, { query });
  }

  /** POST a body to a path. */
  post<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("POST", path, { body });
  }

  /** PUT a body to a path. */
  put<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>("PUT", path, { body });
  }

  /** DELETE a path. */
  delete<T = unknown>(path: string): Promise<T> {
    return this.request<T>("DELETE", path);
  }

  /**
   * A sentence listing the rules the consumer key holds, to add to a "not
   * granted" error; empty when the rules cannot be read.
   */
  async #grantedRulesHint(): Promise<string> {
    try {
      const cred = await this.currentCredential();
      const rules = cred.rules.map((r) => `${r.method} ${r.path}`).join(", ");
      return `. The consumer key is granted only: ${rules || "nothing"}`;
    } catch {
      return "";
    }
  }

  /**
   * The access rules of the consumer key, to explain a 403 with what the key
   * may do instead of OVH's bare "This call has not been granted".
   */
  currentCredential(): Promise<{
    credentialId: number;
    status: string;
    expiration: string | null;
    rules: { method: string; path: string }[];
  }> {
    return this.get("/auth/currentCredential");
  }
}

/**
 * Check an answer against the shape the caller relies on, and return it with
 * only the fields of that shape. The error names the fields that are wrong,
 * never their values.
 */
export function expectShape<T>(
  schema: z.ZodType<T>,
  answer: unknown,
  call: string,
): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) {
    const where = parsed.error.issues
      .map((i) => `${i.path.join(".") || "the answer"}: ${i.message}`)
      .join("; ");
    throw new Error(`OVH answered ${call} with an unexpected shape (${where})`);
  }
  return parsed.data;
}

/** Encode one path segment, such as a zone or domain name. */
export function seg(value: string | number): string {
  return encodeURIComponent(String(value));
}

/** Run `fn` over `items` with at most `limit` calls in flight, keeping order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
