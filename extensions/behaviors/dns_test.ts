import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./dns.ts";
import { fakeOvh } from "./_lib/fake_ovh.ts";

const creds = {
  endpoint: "ovh-eu",
  applicationKey: "ak",
  applicationSecret: "as",
  consumerKey: "ck",
} as const;

const seed = () =>
  fakeOvh({
    zones: {
      "example.com": [
        { id: 1, subDomain: "", fieldType: "A", target: "192.0.2.10", ttl: 0 },
        {
          id: 2,
          subDomain: "www",
          fieldType: "CNAME",
          target: "example.com.",
          ttl: 0,
        },
      ],
      "example.org": [{
        id: 3,
        subDomain: "",
        fieldType: "A",
        target: "198.51.100.1",
        ttl: 0,
      }],
    },
  });

// deno-lint-ignore no-explicit-any
const run = (method: keyof typeof behavior.methods, args: any, ctx: any) =>
  // deno-lint-ignore no-explicit-any
  (behavior.methods[method].execute as any)(args, ctx);

Deno.test("listZones writes one zone record per zone", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("listZones", { _client: ovh.client }, context);
  assertEquals(getWrittenResources().map((w) => w.name), [
    "zone-example.com",
    "zone-example.org",
  ]);
});

Deno.test("syncRecords narrows to the zones named and fails on an unknown one", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run(
    "syncRecords",
    { zones: ["EXAMPLE.org"], _client: ovh.client },
    context,
  );
  const [w] = getWrittenResources();
  assertEquals(w.name, "records-example.org");
  assertEquals(w.data.count, 1);
  await assertRejects(() =>
    run("syncRecords", { zones: ["example.net"], _client: ovh.client }, context)
  );
});

Deno.test("ensureRecords with dryRun changes nothing at OVH", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("ensureRecords", {
    zone: "example.com",
    records: [{ subDomain: "api", fieldType: "A", target: "192.0.2.20" }],
    dryRun: true,
    _client: ovh.client,
  }, context);
  assertEquals(ovh.zones.get("example.com")!.length, 2);
  assertEquals(ovh.refreshed, []);
  const change = getWrittenResources().find((w) => w.specName === "change")!;
  assertEquals(change.data.status, "planned");
  assertEquals((change.data.created as unknown[]).length, 1);
});

Deno.test("ensureRecords applies, refreshes the zone once and re-reads the records", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("ensureRecords", {
    zone: "example.com",
    records: [
      { subDomain: "", fieldType: "A", target: "192.0.2.11" },
      { subDomain: "api", fieldType: "A", target: "192.0.2.20", ttl: 300 },
    ],
    replaceSets: true,
    _client: ovh.client,
  }, context);
  const targets = ovh.zones.get("example.com")!.map((r) =>
    `${r.subDomain}/${r.fieldType}/${r.target}`
  ).sort();
  assertEquals(targets, [
    "/A/192.0.2.11",
    "api/A/192.0.2.20",
    "www/CNAME/example.com.",
  ]);
  assertEquals(ovh.refreshed, ["example.com"]);
  const written = getWrittenResources();
  assertEquals(written.map((w) => w.specName), ["change", "records"]);
  assertEquals(written[0].data.status, "applied");
  assertEquals(written[1].data.count, 3);
});

Deno.test("ensureRecords with nothing to do still refreshes the zone", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("ensureRecords", {
    zone: "example.com",
    records: [{ subDomain: "@", fieldType: "A", target: "192.0.2.10" }],
    _client: ovh.client,
  }, context);
  assertEquals(ovh.refreshed, ["example.com"]);
  const change = getWrittenResources()[0].data;
  assertEquals([change.status, change.refreshed], ["unchanged", true]);
});

Deno.test("a dry run with nothing to do does not refresh", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("ensureRecords", {
    zone: "example.com",
    records: [{ subDomain: "@", fieldType: "A", target: "192.0.2.10" }],
    dryRun: true,
    _client: ovh.client,
  }, context);
  await run("deleteRecords", {
    zone: "example.com",
    records: [{ subDomain: "gone", fieldType: "A" }],
    _client: ovh.client,
  }, context);
  assertEquals(ovh.refreshed, []);
  assertEquals(
    getWrittenResources().filter((w) => w.specName === "change")
      .map((w) => [w.data.status, w.data.refreshed]),
    [["unchanged", false], ["unchanged", false]],
  );
});

Deno.test("a failure part-way records what was applied, refreshes, and fails the run", async () => {
  const ovh = seed();
  ovh.failNext("POST /domain/zone/example.com/record");
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await assertRejects(() =>
    run("ensureRecords", {
      zone: "example.com",
      records: [
        { subDomain: "", fieldType: "A", target: "192.0.2.11" },
        { subDomain: "api", fieldType: "A", target: "192.0.2.20" },
      ],
      replaceSets: true,
      _client: ovh.client,
    }, context)
  );
  const change = getWrittenResources().find((w) => w.specName === "change")!;
  assertEquals(change.data.status, "partial");
  assertEquals((change.data.updated as unknown[]).length, 1);
  assertEquals((change.data.created as unknown[]).length, 0);
  assertEquals(ovh.refreshed, ["example.com"]);
});

Deno.test("deleteRecords without confirm only plans", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("deleteRecords", {
    zone: "example.com",
    records: [{ subDomain: "www", fieldType: "CNAME" }],
    _client: ovh.client,
  }, context);
  assertEquals(ovh.zones.get("example.com")!.length, 2);
  assertEquals(getWrittenResources()[0].data.status, "planned");
});

Deno.test("deleteRecords with confirm deletes only the records picked", async () => {
  const ovh = seed();
  const { context } = createModelTestContext({ globalArgs: creds });
  await run("deleteRecords", {
    zone: "example.com",
    records: [{ subDomain: "www", fieldType: "CNAME" }],
    confirm: true,
    _client: ovh.client,
  }, context);
  assertEquals(ovh.zones.get("example.com")!.map((r) => r.id), [1]);
  assertEquals(ovh.refreshed, ["example.com"]);
});

Deno.test("exportZone saves the zone file", async () => {
  const ovh = seed();
  const { context, getWrittenFiles } = createModelTestContext({
    globalArgs: creds,
  });
  await run(
    "exportZone",
    { zone: "example.org", _client: ovh.client },
    context,
  );
  const [f] = getWrittenFiles();
  assertEquals(f.name, "zonefile-example.org");
  assertEquals(f.text, "$ORIGIN example.org.\n");
});

Deno.test("a record OVH holds with a null TTL or subdomain is stored as the default and the apex", async () => {
  const ovh = fakeOvh({
    zones: {
      "example.com": [
        {
          id: 1,
          subDomain: null as unknown as string,
          fieldType: "A",
          target: "192.0.2.10",
          ttl: null,
        },
      ],
    },
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("syncRecords", { _client: ovh.client }, context);
  assertEquals(getWrittenResources()[0].data.records, [
    {
      id: 1,
      zone: "example.com",
      subDomain: "",
      fieldType: "A",
      target: "192.0.2.10",
      ttl: 0,
    },
  ]);
});

Deno.test("a field OVH adds to a record is not stored", async () => {
  const ovh = seed();
  // deno-lint-ignore no-explicit-any
  (ovh.zones.get("example.org")![0] as any).somethingNew = true;
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run(
    "syncRecords",
    { zones: ["example.org"], _client: ovh.client },
    context,
  );
  assertEquals(
    Object.keys((getWrittenResources()[0].data.records as object[])[0]).sort(),
    [
      "fieldType",
      "id",
      "subDomain",
      "target",
      "ttl",
      "zone",
    ],
  );
});

Deno.test("a zone named twice is read once", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("syncRecords", {
    zones: ["example.org", "EXAMPLE.ORG"],
    _client: ovh.client,
  }, context);
  assertEquals(getWrittenResources().map((w) => w.name), [
    "records-example.org",
  ]);
});

Deno.test("ensureRecords sends no TTL for a new record that was given none", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("ensureRecords", {
    zone: "example.com",
    records: [
      { subDomain: "api", fieldType: "A", target: "192.0.2.20" },
      { subDomain: "app", fieldType: "A", target: "192.0.2.21", ttl: 300 },
    ],
    _client: ovh.client,
  }, context);
  assertEquals(
    ovh.bodies.filter((b) =>
      b.call.startsWith("POST") && b.call.endsWith("/record")
    ).map((b) => b.body),
    [
      { subDomain: "api", fieldType: "A", target: "192.0.2.20" },
      { subDomain: "app", fieldType: "A", target: "192.0.2.21", ttl: 300 },
    ],
  );
  const change = getWrittenResources().find((w) => w.specName === "change")!;
  assertEquals((change.data.created as { ttl: number }[]).map((r) => r.ttl), [
    0,
    300,
  ]);
});

Deno.test("ensureRecords on a zone the account does not host fails before any write", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  const err = await assertRejects(() =>
    run("ensureRecords", {
      zone: "example.net",
      records: [{ subDomain: "api", fieldType: "A", target: "192.0.2.20" }],
      _client: ovh.client,
    }, context)
  );
  assertEquals(
    (err as Error).message.includes("example.com, example.org"),
    true,
  );
  assertEquals(getWrittenResources(), []);
  assertEquals(ovh.calls.filter((c) => !c.startsWith("GET")), []);
});

Deno.test("deleteRecords with confirm and dryRun still only plans", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("deleteRecords", {
    zone: "example.com",
    records: [{ subDomain: "www", fieldType: "CNAME" }],
    confirm: true,
    dryRun: true,
    _client: ovh.client,
  }, context);
  assertEquals(ovh.zones.get("example.com")!.length, 2);
  const change = getWrittenResources()[0].data;
  assertEquals(change.status, "planned");
  assertEquals(change.dryRun, true);
  assertEquals((change.deleted as { id: number }[]).map((r) => r.id), [2]);
});

Deno.test("deleteRecords of a record that is already gone only refreshes the zone", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("deleteRecords", {
    zone: "example.com",
    records: [{ subDomain: "gone", fieldType: "A" }],
    confirm: true,
    _client: ovh.client,
  }, context);
  assertEquals(getWrittenResources()[0].data.status, "unchanged");
  assertEquals(ovh.calls.filter((c) => !c.startsWith("GET")), [
    "POST /domain/zone/example.com/refresh",
  ]);
});

Deno.test("running a change again after its refresh failed publishes it", async () => {
  const changes = [
    ["ensureRecords", {
      records: [{ subDomain: "api", fieldType: "A", target: "192.0.2.20" }],
    }],
    ["deleteRecords", {
      records: [{ subDomain: "www", fieldType: "CNAME" }],
      confirm: true,
    }],
  ] as const;
  for (const [method, args] of changes) {
    const ovh = seed();
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: creds,
    });
    const again = () =>
      run(method, {
        zone: "example.com",
        ...args,
        _client: ovh.client,
      }, context);
    ovh.failNext("POST /domain/zone/example.com/refresh");
    await assertRejects(again);
    assertEquals(ovh.refreshed, []);
    await again();
    assertEquals(ovh.refreshed, ["example.com"]);
    const change = getWrittenResources().filter((w) => w.specName === "change")
      .at(-1)!;
    assertEquals([change.data.status, change.data.refreshed], [
      "unchanged",
      true,
    ]);
  }
});

Deno.test("a refresh that fails with nothing to change is recorded and fails the run", async () => {
  const ovh = seed();
  ovh.failNext("POST /domain/zone/example.com/refresh");
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  const err = await assertRejects(() =>
    run("ensureRecords", {
      zone: "example.com",
      records: [{ subDomain: "@", fieldType: "A", target: "192.0.2.10" }],
      _client: ovh.client,
    }, context)
  );
  const { message } = err as Error;
  assertEquals(
    message.includes("nothing left to change, but the zone refresh failed"),
    true,
  );
  assertEquals(message.includes("part-way"), false);
  const written = getWrittenResources();
  assertEquals(written.map((w) => w.specName), ["change", "records"]);
  assertEquals([written[0].data.status, written[0].data.refreshed], [
    "partial",
    false,
  ]);
});

Deno.test("a refresh that fails after the records changed is recorded and fails the run", async () => {
  const ovh = seed();
  ovh.failNext("POST /domain/zone/example.com/refresh");
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  const err = await assertRejects(() =>
    run("ensureRecords", {
      zone: "example.com",
      records: [{ subDomain: "api", fieldType: "A", target: "192.0.2.20" }],
      _client: ovh.client,
    }, context)
  );
  assertEquals((err as Error).message.includes("zone refresh failed"), true);
  const change = getWrittenResources().find((w) => w.specName === "change")!;
  assertEquals(change.data.status, "partial");
  assertEquals(change.data.refreshed, false);
  assertEquals((change.data.created as unknown[]).length, 1);
});

Deno.test("every resource a dns method writes fits the schema of its spec", async () => {
  const ovh = seed();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  await run("listZones", { _client: ovh.client }, context);
  await run("syncRecords", { _client: ovh.client }, context);
  await run("ensureRecords", {
    zone: "example.com",
    records: [{ subDomain: "api", fieldType: "A", target: "192.0.2.20" }],
    dryRun: true,
    _client: ovh.client,
  }, context);
  await run("ensureRecords", {
    zone: "example.com",
    records: [
      { subDomain: "", fieldType: "A", target: "192.0.2.11", ttl: 60 },
      { subDomain: "api", fieldType: "A", target: "192.0.2.20" },
    ],
    replaceSets: true,
    _client: ovh.client,
  }, context);
  await run("deleteRecords", {
    zone: "example.com",
    records: [{ subDomain: "api", fieldType: "A" }],
    confirm: true,
    _client: ovh.client,
  }, context);
  const written = getWrittenResources();
  assertEquals(written.length > 6, true);
  for (const w of written) {
    const spec =
      behavior.resources[w.specName as keyof typeof behavior.resources];
    // deno-lint-ignore no-explicit-any
    (spec.schema as any).strict().parse(w.data);
  }
});

Deno.test("an answer of an unexpected shape fails naming the call and the field, and stores nothing", async () => {
  const ovh = seed();
  // deno-lint-ignore no-explicit-any
  (ovh.zones.get("example.org")![0] as any).target = 42;
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: creds,
  });
  const err = await assertRejects(() =>
    run("syncRecords", { zones: ["example.org"], _client: ovh.client }, context)
  );
  assertEquals(
    (err as Error).message.startsWith(
      "OVH answered GET /domain/zone/example.org/record/3 with an unexpected shape (target:",
    ),
    true,
  );
  assertEquals(getWrittenResources(), []);
});
