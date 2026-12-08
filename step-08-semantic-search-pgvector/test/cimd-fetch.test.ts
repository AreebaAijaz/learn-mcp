import { describe, expect, it } from "vitest";
import { CimdFetchError, createCimdFetcher, type ResolveHost } from "../src/cimd-fetch";

// The fetcher is tested with a fake network: `fetch` records what was asked
// and answers with a chosen status, and `resolve` plays DNS. No real requests.

const DOC = JSON.stringify({ client_id: "https://app.example.com/client.json", client_name: "Example", redirect_uris: ["https://app.example.com/cb"] });

function fakeNetwork(status = 200, { addresses = ["93.184.215.14"], headers = {} as Record<string, string> } = {}) {
  const requested: string[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push(String(input));
    expect(init?.redirect).toBe("manual"); // redirects must never be followed for us
    const body = status === 304 || (status >= 300 && status < 400) ? null : DOC;
    return new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
  }) as typeof globalThis.fetch;
  const resolve: ResolveHost = async () => addresses;
  return { fetch, resolve, requested };
}

async function expectRefused(url: string, network = fakeNetwork(), match?: RegExp) {
  const fetcher = createCimdFetcher(network);
  const attempt = Promise.resolve().then(() => fetcher(url));
  await expect(attempt).rejects.toBeInstanceOf(CimdFetchError);
  if (match) await expect(attempt).rejects.toThrow(match);
}

describe("CIMD fetcher: the happy path", () => {
  it("fetches a public HTTPS document", async () => {
    const network = fakeNetwork(200);
    const response = await createCimdFetcher(network)("https://app.example.com/client.json");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ client_name: "Example" });
    expect(network.requested).toEqual(["https://app.example.com/client.json"]);
  });

  it("lets 304 Not Modified through, because Better Auth revalidates cached documents", async () => {
    const response = await createCimdFetcher(fakeNetwork(304))("https://app.example.com/client.json", {
      headers: { "if-none-match": '"v1"' },
    });
    expect(response.status).toBe(304);
  });
});

describe("CIMD fetcher: refuses redirects", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      await expectRefused(
        "https://app.example.com/client.json",
        fakeNetwork(status, { headers: { location: "http://127.0.0.1/admin" } }),
        new RegExp(`redirect \\(${status}\\)`),
      );
    });
  }
});

describe("CIMD fetcher: refuses local and private addresses written in the URL", () => {
  const cases: [string, string][] = [
    ["localhost", "https://localhost/client.json"],
    ["a *.localhost name", "https://app.localhost/client.json"],
    ["loopback 127.0.0.1", "https://127.0.0.1/client.json"],
    ["loopback 127.x written short (127.1)", "https://127.1/client.json"],
    ["loopback elsewhere in 127.0.0.0/8", "https://127.45.6.7/client.json"],
    ["private 10.x", "https://10.0.0.5/client.json"],
    ["private 172.16-31.x", "https://172.20.1.1/client.json"],
    ["private 192.168.x", "https://192.168.1.10/client.json"],
    ["link-local 169.254.x", "https://169.254.10.20/client.json"],
    ["the cloud metadata address", "https://169.254.169.254/latest/meta-data"],
    ["unspecified 0.0.0.0", "https://0.0.0.0/client.json"],
    ["IPv6 loopback ::1", "https://[::1]/client.json"],
    ["IPv6 link-local fe80::", "https://[fe80::1]/client.json"],
    ["IPv6 private fc00::/7", "https://[fd12:3456::1]/client.json"],
    ["IPv4-mapped IPv6 of a private address", "https://[::ffff:192.168.1.1]/client.json"],
  ];
  for (const [label, url] of cases) {
    it(`refuses ${label}`, async () => {
      const network = fakeNetwork(200);
      await expectRefused(url, network);
      expect(network.requested).toEqual([]); // refused before any request is made
    });
  }
});

describe("CIMD fetcher: refuses public-looking names that resolve to private addresses", () => {
  const cases: [string, string][] = [
    ["127.0.0.1", "loopback"],
    ["10.1.2.3", "private"],
    ["192.168.0.1", "private"],
    ["169.254.169.254", "link-local"],
    ["fe80::abcd", "link-local"],
    ["::1", "loopback"],
  ];
  for (const [address, kind] of cases) {
    it(`refuses a name that resolves to ${address} (${kind})`, async () => {
      const network = fakeNetwork(200, { addresses: ["93.184.215.14", address] });
      await expectRefused("https://sneaky.example.com/client.json", network, new RegExp(kind));
      expect(network.requested).toEqual([]);
    });
  }

  it("refuses a name that doesn't resolve", async () => {
    await expectRefused("https://nowhere.example.com/client.json", fakeNetwork(200, { addresses: [] }), /does not resolve/);
  });
});

describe("CIMD fetcher: other rules", () => {
  it("refuses plain http", async () => {
    await expectRefused("http://app.example.com/client.json", fakeNetwork(), /only https/);
  });

  it("refuses credentials in the URL", async () => {
    await expectRefused("https://user:pass@app.example.com/client.json", fakeNetwork(), /credentials/);
  });

  it("refuses a document over the size limit", async () => {
    const network = fakeNetwork(200);
    const fetcher = createCimdFetcher({ ...network, maxBytes: 10 });
    await expect(fetcher("https://app.example.com/client.json")).rejects.toThrow(/byte limit/);
  });
});
