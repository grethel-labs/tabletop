import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class DownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DownloadError";
  }
}

const MAX_REDIRECTS = 5;

// Fetches url and follows redirects by hand, each only to an https host in redirectHosts.
// Returns the final response, which is 2xx. Messages name hosts and statuses, never a
// full URL: signed download links carry their signature in the query.
export async function follow(url: string, fetchImpl: FetchImpl, redirectHosts: string[]): Promise<Response> {
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(current.href, { redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      const next = new URL(location, current);
      if (next.protocol !== "https:" || !redirectHosts.includes(next.host)) {
        throw new DownloadError(`${current.host} redirected to ${next.protocol}//${next.host}, which is not allowed`);
      }
      if (hop >= MAX_REDIRECTS) throw new DownloadError(`too many redirects from ${new URL(url).host}`);
      current = next;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new DownloadError(`${current.host} answered HTTP ${res.status}`);
    }
    return res;
  }
}

// Streams url into file (through file.part, renamed at the end) and returns its size and
// sha256. Stops early when the body grows past maxBytes.
export async function download(
  url: string,
  file: string,
  fetchImpl: FetchImpl,
  opts: { redirectHosts: string[]; maxBytes?: number },
): Promise<{ size: number; sha256: string }> {
  const res = await follow(url, fetchImpl, opts.redirectHosts);
  if (!res.body) throw new DownloadError(`${new URL(url).host} sent no body`);
  const hash = createHash("sha256");
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length;
      if (opts.maxBytes !== undefined && size > opts.maxBytes) {
        done(new DownloadError(`the download is larger than the expected ${opts.maxBytes} bytes`));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  const part = `${file}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), count, createWriteStream(part, { mode: 0o644 }));
    await rename(part, file);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
  return { size, sha256: hash.digest("hex") };
}
