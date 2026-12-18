import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import {
  normaliseTarget,
  planRecords,
  selectRecords,
  type ZoneRecord,
} from "./dns_plan.ts";

const rec = (
  id: number,
  subDomain: string,
  fieldType: string,
  target: string,
  ttl = 0,
): ZoneRecord => ({
  id,
  zone: "example.com",
  subDomain,
  fieldType,
  target,
  ttl,
});

const zone = [
  rec(1, "", "A", "192.0.2.10"),
  rec(2, "www", "CNAME", "example.com."),
  rec(3, "", "MX", "10 mx1.example.net."),
  rec(4, "", "MX", "20 mx2.example.net."),
  rec(5, "", "TXT", '"v=spf1 include:example.net -all"'),
];

Deno.test("a record that already exists is left alone", () => {
  const plan = planRecords(zone, [{
    subDomain: "@",
    fieldType: "A",
    target: "192.0.2.10",
  }]);
  assertEquals(plan.create, []);
  assertEquals(plan.update, []);
  assertEquals(plan.delete, []);
  assertEquals(plan.unchanged.map((r) => r.id), [1]);
});

Deno.test("a new record is created without a TTL when none is given, so OVH gives the zone default", () => {
  const plan = planRecords(zone, [{
    subDomain: "api",
    fieldType: "A",
    target: "192.0.2.20",
  }]);
  assertEquals(plan.create, [{
    subDomain: "api",
    fieldType: "A",
    target: "192.0.2.20",
  }]);
});

Deno.test("without replaceSets a different value is added beside the old one", () => {
  const plan = planRecords(zone, [{
    subDomain: "",
    fieldType: "A",
    target: "192.0.2.11",
  }]);
  assertEquals(plan.create.length, 1);
  assertEquals(plan.update, []);
  assertEquals(plan.delete, []);
});

Deno.test("with replaceSets a changed value is updated in place", () => {
  const plan = planRecords(zone, [{
    subDomain: "",
    fieldType: "A",
    target: "192.0.2.11",
    ttl: 300,
  }], { replaceSets: true });
  assertEquals(plan.create, []);
  assertEquals(plan.delete, []);
  assertEquals(plan.update.map((u) => [u.id, u.to]), [[1, {
    subDomain: "",
    target: "192.0.2.11",
    ttl: 300,
  }]]);
});

Deno.test("replaceSets deletes leftover values of the set and nothing else", () => {
  const plan = planRecords(zone, [{
    subDomain: "",
    fieldType: "MX",
    target: "10 mx1.example.net.",
  }], { replaceSets: true });
  assertEquals(plan.delete.map((r) => r.id), [4]);
  assertEquals(plan.unchanged.map((r) => r.id), [3]);
});

Deno.test("a changed TTL is an update of the same record", () => {
  const plan = planRecords(zone, [{
    subDomain: "www",
    fieldType: "CNAME",
    target: "EXAMPLE.com.",
    ttl: 3600,
  }]);
  assertEquals(plan.update.map((u) => [u.id, u.to.ttl, u.to.target]), [[
    2,
    3600,
    "example.com.",
  ]]);
});

Deno.test("TXT values match with or without their quotes", () => {
  const plan = planRecords(zone, [{
    subDomain: "",
    fieldType: "TXT",
    target: "v=spf1 include:example.net -all",
  }]);
  assertEquals(plan.unchanged.map((r) => r.id), [5]);
});

Deno.test("a host name with and without its final dot are different values", () => {
  assertEquals(
    normaliseTarget("CNAME", "Example.com.") ===
      normaliseTarget("CNAME", "example.com"),
    false,
  );
});

Deno.test("asking for the same record twice is refused", () => {
  assertThrows(() =>
    planRecords(zone, [
      { subDomain: "x", fieldType: "A", target: "192.0.2.1" },
      { subDomain: "X", fieldType: "A", target: "192.0.2.1" },
    ])
  );
});

Deno.test("a selector without a target picks every value of the name and type", () => {
  assertEquals(
    selectRecords(zone, [{ subDomain: "@", fieldType: "MX" }]).map((r) => r.id),
    [3, 4],
  );
  assertEquals(
    selectRecords(zone, [{
      subDomain: "",
      fieldType: "MX",
      target: "20 MX2.example.net.",
    }]).map((r) => r.id),
    [4],
  );
});

Deno.test("a new record keeps the TTL it is given, 0 included", () => {
  const plan = planRecords(zone, [
    { subDomain: "a", fieldType: "A", target: "192.0.2.30", ttl: 0 },
    { subDomain: "b", fieldType: "A", target: "192.0.2.31", ttl: 600 },
  ]);
  assertEquals(plan.create.map((c) => c.ttl), [0, 600]);
});

Deno.test("a text value split over several quoted strings matches the joined value", () => {
  const long = [
    rec(9, "sel._domainkey", "TXT", '"v=DKIM1; k=rsa; p=AAAA" "BBBB"'),
  ];
  const plan = planRecords(long, [{
    subDomain: "sel._domainkey",
    fieldType: "TXT",
    target: "v=DKIM1; k=rsa; p=AAAABBBB",
  }]);
  assertEquals(plan.create, []);
  assertEquals(plan.unchanged.map((r) => r.id), [9]);
});

Deno.test("quotes inside a value that is not quoted as a whole are part of the value", () => {
  assertEquals(normaliseTarget("TXT", 'a "b" c'), 'a "b" c');
  assertEquals(normaliseTarget("A", '"192.0.2.1"'), '"192.0.2.1"');
});

Deno.test("with replaceSets one of two equal existing records is kept and the other deleted", () => {
  const twice = [rec(1, "", "A", "192.0.2.10"), rec(2, "", "A", "192.0.2.10")];
  const plan = planRecords(twice, [{
    subDomain: "",
    fieldType: "A",
    target: "192.0.2.10",
  }], { replaceSets: true });
  assertEquals(plan.unchanged.map((r) => r.id), [1]);
  assertEquals(plan.delete.map((r) => r.id), [2]);
});

Deno.test("a selector that matches nothing picks nothing", () => {
  assertEquals(
    selectRecords(zone, [{ subDomain: "nope", fieldType: "A" }]),
    [],
  );
});
