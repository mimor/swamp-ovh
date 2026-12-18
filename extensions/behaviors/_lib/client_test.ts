import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  mapLimit,
  MAX_ATTEMPTS,
  OvhApiError,
  OvhClient,
  retryWait,
  sha1Hex,
  sign,
} from "./client.ts";

Deno.test("sha1Hex matches the known digest of 'abc'", async () => {
  assertEquals(
    await sha1Hex("abc"),
    "a9993e364706816aba3e25717850c26c9cd0d89d",
  );
});

Deno.test("the signature hashes secret, consumer key, method, url, body and time joined by +", async () => {
  const signature = await sign({
    applicationSecret: "secret",
    consumerKey: "consumer",
    method: "GET",
    url: "https://eu.api.ovh.com/1.0/domain/zone",
    body: "",
    timestamp: 1700000000,
  });
  assertEquals(
    signature,
    "$1$" +
      await sha1Hex(
        "secret+consumer+GET+https://eu.api.ovh.com/1.0/domain/zone++1700000000",
      ),
  );
});

Deno.test("a call is signed with OVH's clock and sends the OVH headers", async () => {
  const seen: {
    url: string;
    headers: Record<string, string>;
    body?: string;
  }[] = [];
  const client = new OvhClient(
    {
      endpoint: "ovh-eu",
      applicationKey: "ak",
      applicationSecret: "as",
      consumerKey: "ck",
    },
    {
      fetch: (url, init) => {
        if (url.endsWith("/auth/time")) {
          return Promise.resolve(new Response("2000000000"));
        }
        seen.push({
          url,
          headers: init.headers as Record<string, string>,
          body: init.body as string,
        });
        return Promise.resolve(new Response(JSON.stringify({ id: 1 })));
      },
    },
  );
  assertEquals(
    await client.post("/domain/zone/example.com/record", {
      target: "192.0.2.1",
    }),
    { id: 1 },
  );
  const [call] = seen;
  assertEquals(
    call.url,
    "https://eu.api.ovh.com/1.0/domain/zone/example.com/record",
  );
  assertEquals(call.headers["X-Ovh-Application"], "ak");
  assertEquals(call.headers["X-Ovh-Consumer"], "ck");
  const ts = Number(call.headers["X-Ovh-Timestamp"]);
  assertEquals(Math.abs(ts - 2000000000) <= 1, true);
  assertEquals(
    call.headers["X-Ovh-Signature"],
    await sign({
      applicationSecret: "as",
      consumerKey: "ck",
      method: "POST",
      url: call.url,
      body: call.body!,
      timestamp: ts,
    }),
  );
});

Deno.test("query parameters are encoded and undefined ones left out", async () => {
  const urls: string[] = [];
  const client = new OvhClient(
    {
      endpoint: "ovh-ca",
      applicationKey: "a",
      applicationSecret: "b",
      consumerKey: "c",
    },
    {
      fetch: (url) => {
        if (url.endsWith("/auth/time")) {
          return Promise.resolve(
            new Response(String(Math.floor(Date.now() / 1000))),
          );
        }
        urls.push(url);
        return Promise.resolve(new Response("[]"));
      },
    },
  );
  await client.get("/domain/zone/example.com/record", {
    subDomain: "a b",
    fieldType: undefined,
  });
  assertEquals(urls, [
    "https://ca.api.ovh.com/1.0/domain/zone/example.com/record?subDomain=a%20b",
  ]);
});

Deno.test("an API error carries OVH's status, message and class", async () => {
  const client = new OvhClient(
    {
      endpoint: "ovh-eu",
      applicationKey: "a",
      applicationSecret: "b",
      consumerKey: "c",
    },
    {
      fetch: (url) =>
        Promise.resolve(
          url.endsWith("/auth/time") ? new Response("0") : new Response(
            JSON.stringify({
              class: "Client::Forbidden",
              message: "This credential is not valid",
            }),
            { status: 403 },
          ),
        ),
    },
  );
  const err = await assertRejects(() => client.get("/domain"), OvhApiError);
  assertEquals(err.status, 403);
  assertEquals(err.errorClass, "Client::Forbidden");
  assertEquals(
    err.message,
    "OVH GET /domain failed with 403: This credential is not valid",
  );
});

Deno.test("a call that is not granted lists the rules the key holds", async () => {
  const client = new OvhClient(
    {
      endpoint: "ovh-eu",
      applicationKey: "a",
      applicationSecret: "b",
      consumerKey: "c",
    },
    {
      fetch: (url) => {
        if (url.endsWith("/auth/time")) {
          return Promise.resolve(new Response("0"));
        }
        if (url.endsWith("/auth/currentCredential")) {
          return Promise.resolve(
            new Response(JSON.stringify({
              credentialId: 1,
              status: "validated",
              expiration: null,
              rules: [{ method: "GET", path: "/domain" }],
            })),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ message: "This call has not been granted" }),
            { status: 403 },
          ),
        );
      },
    },
  );
  const err = await assertRejects(
    () => client.get("/domain/zone"),
    OvhApiError,
  );
  assertEquals(
    err.message,
    "OVH GET /domain/zone failed with 403: This call has not been granted. The consumer key is granted only: GET /domain",
  );
});

Deno.test("mapLimit keeps order and never runs more than the limit at once", async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, n));
    running--;
    return n * 10;
  });
  assertEquals(out, [50, 10, 40, 20, 30]);
  assertEquals(peak, 2);
});

const limited = (answers: Response[]) => {
  const waits: number[] = [];
  let calls = 0;
  const client = new OvhClient(
    {
      endpoint: "ovh-eu",
      applicationKey: "a",
      applicationSecret: "b",
      consumerKey: "c",
    },
    {
      fetch: (url) => {
        if (url.endsWith("/auth/time")) {
          return Promise.resolve(new Response("0"));
        }
        calls++;
        return Promise.resolve(answers.shift() ?? new Response("[]"));
      },
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    },
  );
  return { client, waits, calls: () => calls };
};

const tooMany = (retryAfter?: string) =>
  new Response(JSON.stringify({ message: "Too many requests" }), {
    status: 429,
    headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
  });

Deno.test("a rate-limited call is made again after the wait OVH asks for", async () => {
  const { client, waits, calls } = limited([
    tooMany("7"),
    tooMany(),
    new Response('["example.com"]'),
  ]);
  assertEquals(await client.get("/domain"), ["example.com"]);
  assertEquals(waits, [7000, 2000]);
  assertEquals(calls(), 3);
});

Deno.test("a call that stays rate-limited fails with 429 after the last attempt", async () => {
  const { client, waits, calls } = limited(
    Array.from({ length: MAX_ATTEMPTS }, () => tooMany("1")),
  );
  const err = await assertRejects(() => client.get("/domain"), OvhApiError);
  assertEquals(err.status, 429);
  assertEquals(calls(), MAX_ATTEMPTS);
  assertEquals(waits.length, MAX_ATTEMPTS - 1);
});

Deno.test("an error other than 429 is not retried", async () => {
  const { client, waits, calls } = limited([
    new Response(JSON.stringify({ message: "boom" }), { status: 500 }),
  ]);
  await assertRejects(
    () => client.post("/domain/zone/example.com/record", {}),
    OvhApiError,
  );
  assertEquals(calls(), 1);
  assertEquals(waits, []);
});

Deno.test("the wait before a retry is capped and falls back when Retry-After says nothing useful", () => {
  assertEquals(retryWait("3", 1), 3000);
  assertEquals(retryWait("3600", 1), 30000);
  assertEquals(retryWait(null, 2), 2000);
  assertEquals(retryWait("soon", 3), 3000);
});

Deno.test("a clock answer that is not a timestamp fails before anything is signed", async () => {
  const urls: string[] = [];
  const client = new OvhClient(
    {
      endpoint: "ovh-eu",
      applicationKey: "a",
      applicationSecret: "b",
      consumerKey: "c",
    },
    {
      fetch: (url) => {
        urls.push(url);
        return Promise.resolve(new Response("<html>maintenance</html>"));
      },
    },
  );
  const err = await assertRejects(() => client.get("/domain"), OvhApiError);
  assertEquals(err.message.includes("expected a timestamp"), true);
  assertEquals(urls, ["https://eu.api.ovh.com/1.0/auth/time"]);
});

Deno.test("a successful answer that is not JSON is an error naming the call", async () => {
  const { client } = limited([new Response("<html>")]);
  const err = await assertRejects(() => client.get("/domain"), OvhApiError);
  assertEquals(
    err.message,
    "OVH GET /domain failed with 200: the answer is not JSON",
  );
});

Deno.test("no error text holds the application secret or the consumer key", async () => {
  const client = new OvhClient(
    {
      endpoint: "ovh-eu",
      applicationKey: "app-key",
      applicationSecret: "app-secret",
      consumerKey: "consumer-key",
    },
    {
      fetch: (url) =>
        Promise.resolve(
          url.endsWith("/auth/time")
            ? new Response("0")
            : new Response(JSON.stringify({ message: "Invalid signature" }), {
              status: 400,
            }),
        ),
    },
  );
  const err = await assertRejects(
    () => client.get("/domain/zone"),
    OvhApiError,
  );
  for (const secret of ["app-key", "app-secret", "consumer-key"]) {
    assertEquals(err.message.includes(secret), false);
  }
});
