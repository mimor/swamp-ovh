import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./domain.ts";
import { fakeOvh } from "./_lib/fake_ovh.ts";

const creds = {
  endpoint: "ovh-eu",
  applicationKey: "ak",
  applicationSecret: "as",
  consumerKey: "ck",
} as const;

const domain = (name: string) => ({
  domain: name,
  state: "ok",
  suspensionState: "not_suspended",
  offer: "gold",
  expirationDate: "2027-03-01T00:00:00Z",
  renewalDate: "2027-02-01T00:00:00Z",
  renewalState: "automatic_renew",
  transferLockStatus: "locked",
  nameServerType: "hosted",
  nameServers: [
    {
      id: 1,
      nameServer: "dns1.example.net",
      ipv4: null,
      ipv6: null,
      nameServerType: "hosted",
    },
    {
      id: 2,
      nameServer: "ns1.example.net",
      ipv4: null,
      ipv6: null,
      nameServerType: "hosted",
    },
  ],
  dnssecState: "disabled",
  dnssecSupported: true,
  lastUpdate: "2026-01-01T00:00:00Z",
});

const seed = () =>
  fakeOvh({
    domains: {
      "example.com": domain("example.com"),
      "example.org": domain("example.org"),
    },
  });

// deno-lint-ignore no-explicit-any
const run = (method: keyof typeof behavior.methods, args: any, ctx: any) =>
  // deno-lint-ignore no-explicit-any
  (behavior.methods[method].execute as any)(args, ctx);

Deno.test("sync records each domain with its expiry, lock, renewal and name servers", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("sync", { _client: ovh.client }, context);
  const written = getWrittenResources();
  assertEquals(written.map((w) => w.name), [
    "domain-example.com",
    "domain-example.org",
  ]);
  const d = written[0].data;
  assertEquals(d.expirationDate, "2027-03-01T00:00:00Z");
  assertEquals(d.autoRenew, true);
  assertEquals(d.transferLockStatus, "locked");
  assertEquals((d.nameServers as { host: string }[]).map((n) => n.host), [
    "dns1.example.net",
    "ns1.example.net",
  ]);
});

Deno.test("sync of an unknown domain fails and names the ones the account has", async () => {
  const ovh = seed();
  const { context } = createModelTestContext({ globalArgs: creds });
  const err = await assertRejects(() =>
    run("sync", { domains: ["example.net"], _client: ovh.client }, context)
  );
  assertEquals(
    (err as Error).message.includes("example.com, example.org"),
    true,
  );
});

Deno.test("setNameServers queues the change and records the task", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("setNameServers", {
    domain: "example.com",
    nameServers: [{ host: "ns1.example.net" }, { host: "ns2.example.net" }],
    _client: ovh.client,
  }, context);
  const [task, dom] = getWrittenResources();
  assertEquals(task.data.taskId, 42);
  assertEquals(dom.data.nameServerType, "external");
  assertEquals(
    ovh.calls.includes("POST /domain/example.com/nameServers/update"),
    true,
  );
});

Deno.test("setTransferLock unlocks a domain", async () => {
  const ovh = seed();
  const { context } = createModelTestContext({ globalArgs: creds });
  await run("setTransferLock", {
    domain: "example.org",
    locked: false,
    _client: ovh.client,
  }, context);
  assertEquals(ovh.domains.get("example.org")!.transferLockStatus, "unlocked");
});

Deno.test("setAutoRenew sets manual payment to its opposite and keeps forced and the period", async () => {
  for (const automatic of [true, false]) {
    for (const manualPayment of [true, false, null]) {
      for (const deleteAtExpiration of [true, false]) {
        const ovh = seed();
        ovh.serviceInfos.set("example.com", {
          renew: {
            automatic: !automatic,
            deleteAtExpiration,
            forced: true,
            manualPayment,
            period: 24,
          },
        });
        const { context } = createModelTestContext({ globalArgs: creds });
        await run("setAutoRenew", {
          domain: "example.com",
          automatic,
          _client: ovh.client,
        }, context);
        assertEquals(ovh.bodies.map((b) => b.body), [{
          renew: {
            automatic,
            deleteAtExpiration: automatic ? false : deleteAtExpiration,
            forced: true,
            manualPayment: !automatic,
            period: 24,
          },
        }]);
      }
    }
  }
});

Deno.test("setAutoRenew turns renewal off and on again, and stores what OVH holds each time", async () => {
  const ovh = seed();
  const before = ovh.serviceInfos.get("example.com")!.renew;
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  for (const automatic of [false, true]) {
    await run("setAutoRenew", {
      domain: "example.com",
      automatic,
      _client: ovh.client,
    }, context);
  }
  assertEquals(ovh.serviceInfos.get("example.com")!.renew, before);
  const stored = getWrittenResources().filter((w) => w.specName === "domain");
  assertEquals(
    stored.map((
      { data: d },
    ) => [d.autoRenew, d.manualPayment, d.deleteAtExpiration]),
    [[false, true, true], [true, false, false]],
  );
});

Deno.test("setAutoRenew warns when OVH will delete the domain at expiration", async () => {
  for (const automatic of [false, true]) {
    const ovh = seed();
    const { context, getLogsByLevel } = createModelTestContext({
      globalArgs: creds,
    });
    await run("setAutoRenew", {
      domain: "example.com",
      automatic,
      _client: ovh.client,
    }, context);
    assertEquals(getLogsByLevel("warning").length, automatic ? 0 : 1);
  }
});

Deno.test("setAutoRenew says the change was made when the domain cannot be read afterwards", async () => {
  for (const automatic of [false, true]) {
    const ovh = seed();
    ovh.failNext("GET /domain/example.com");
    // The settings are read before the change, so let that one pass.
    const get = ovh.client.get.bind(ovh.client);
    let reads = 0;
    // deno-lint-ignore no-explicit-any
    (ovh.client as any).get = (path: string) =>
      path.endsWith("/serviceInfos") && reads++ === 0
        ? Promise.resolve(ovh.serviceInfos.get("example.com"))
        : get(path);
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: creds,
    });
    const err = await assertRejects(() =>
      run("setAutoRenew", {
        domain: "example.com",
        automatic,
        _client: ovh.client,
      }, context)
    ) as Error;
    assertEquals(
      err.message.startsWith(
        `Automatic renewal of example.com is now ${automatic ? "on" : "off"}, `,
      ),
      true,
    );
    assertEquals(err.message.includes("marked it for deletion"), !automatic);
    assertEquals(err.message.includes("failed with 500"), true);
    assertEquals(getWrittenResources().map((r) => r.name), [
      "task-example.com",
    ]);
  }
});

Deno.test("setAutoRenew sends no period when OVH holds none", async () => {
  const ovh = seed();
  ovh.serviceInfos.set("example.com", { renew: null });
  const { context } = createModelTestContext({ globalArgs: creds });
  await run("setAutoRenew", {
    domain: "example.com",
    automatic: true,
    _client: ovh.client,
  }, context);
  assertEquals(ovh.serviceInfos.get("example.com")!.renew, {
    automatic: true,
    deleteAtExpiration: false,
    forced: false,
    manualPayment: false,
  });
});

Deno.test("setNameServers sends the name servers as OVH's update payload", async () => {
  const ovh = seed();
  const { context } = createModelTestContext({ globalArgs: creds });
  await run("setNameServers", {
    domain: "example.com",
    nameServers: [{ host: "ns1.example.com", ip: "192.0.2.53" }, {
      host: "ns2.example.net",
    }],
    _client: ovh.client,
  }, context);
  assertEquals(ovh.bodies, [{
    call: "POST /domain/example.com/nameServers/update",
    body: {
      nameServers: [{ host: "ns1.example.com", ip: "192.0.2.53" }, {
        host: "ns2.example.net",
      }],
    },
  }]);
});

Deno.test("a change to a domain the account does not have fails before anything is sent", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await assertRejects(() =>
    run("setTransferLock", {
      domain: "example.net",
      locked: false,
      _client: ovh.client,
    }, context)
  );
  await assertRejects(() =>
    run("setAutoRenew", {
      domain: "example.net",
      automatic: false,
      _client: ovh.client,
    }, context)
  );
  assertEquals(ovh.calls, ["GET /domain", "GET /domain"]);
  assertEquals(getWrittenResources(), []);
});

Deno.test("a change OVH refuses fails the run and writes nothing", async () => {
  const ovh = seed();
  ovh.failNext("PUT /domain/example.com");
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await assertRejects(() =>
    run("setTransferLock", {
      domain: "example.com",
      locked: true,
      _client: ovh.client,
    }, context)
  );
  assertEquals(getWrittenResources(), []);
});

Deno.test("setTransferLock and setAutoRenew record what was asked, with no task id", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("setTransferLock", {
    domain: "example.com",
    locked: true,
    _client: ovh.client,
  }, context);
  await run("setAutoRenew", {
    domain: "example.com",
    automatic: false,
    _client: ovh.client,
  }, context);
  const tasks = getWrittenResources().filter((w) => w.specName === "task");
  assertEquals(
    tasks.map((t) => [t.name, t.data.action, t.data.taskId, t.data.requested]),
    [
      ["task-example.com", "setTransferLock", null, {
        transferLockStatus: "locked",
      }],
      ["task-example.com", "setAutoRenew", null, {
        renew: {
          automatic: false,
          deleteAtExpiration: false,
          forced: false,
          manualPayment: true,
          period: 12,
        },
      }],
    ],
  );
});

Deno.test("sync stores null for automatic renewal when OVH gives no renewal settings", async () => {
  const ovh = seed();
  ovh.serviceInfos.set("example.org", { renew: null });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("sync", {
    domains: ["example.org", "EXAMPLE.org"],
    _client: ovh.client,
  }, context);
  const written = getWrittenResources();
  assertEquals(written.map((w) => w.name), ["domain-example.org"]);
  assertEquals(written[0].data.autoRenew, null);
  assertEquals(written[0].data.manualPayment, null);
  assertEquals(written[0].data.deleteAtExpiration, null);
});

Deno.test("every resource a domain method writes fits the schema of its spec", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("sync", { _client: ovh.client }, context);
  await run("setNameServers", {
    domain: "example.com",
    nameServers: [{ host: "ns1.example.net" }, { host: "ns2.example.net" }],
    _client: ovh.client,
  }, context);
  await run("setTransferLock", {
    domain: "example.com",
    locked: false,
    _client: ovh.client,
  }, context);
  await run("setAutoRenew", {
    domain: "example.com",
    automatic: true,
    _client: ovh.client,
  }, context);
  const written = getWrittenResources();
  assertEquals(written.length, 8);
  for (const w of written) {
    const spec =
      behavior.resources[w.specName as keyof typeof behavior.resources];
    // deno-lint-ignore no-explicit-any
    (spec.schema as any).strict().parse(w.data);
  }
});

Deno.test("a domain answer without its expiry fails naming the field, and stores nothing", async () => {
  const ovh = seed();
  delete ovh.domains.get("example.org")!.expirationDate;
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  const err = await assertRejects(() =>
    run("sync", { domains: ["example.org"], _client: ovh.client }, context)
  );
  assertEquals(
    (err as Error).message.includes(
      "GET /domain/example.org with an unexpected shape (expirationDate:",
    ),
    true,
  );
  assertEquals(getWrittenResources(), []);
});

Deno.test("fields OVH leaves null on a domain are left out rather than stored as null", async () => {
  const ovh = seed();
  Object.assign(ovh.domains.get("example.org")!, {
    offer: null,
    renewalDate: null,
    dnssecState: null,
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("sync", { domains: ["example.org"], _client: ovh.client }, context);
  const d = getWrittenResources()[0].data;
  assertEquals([d.offer, d.renewalDate, d.dnssecState], [
    undefined,
    undefined,
    undefined,
  ]);
  // deno-lint-ignore no-explicit-any
  (behavior.resources.domain.schema as any).strict().parse(
    JSON.parse(JSON.stringify(d)),
  );
});
