/**
 * Working out what to change in an OVH DNS zone, without calling OVH.
 *
 * `planRecords` compares the records a zone holds with the records asked for
 * and returns the creates, updates and deletes that get from one to the other.
 * It never touches a record whose name and type were not asked for.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";

/** The record types OVH zones accept (`domain.zone.RecordTypeEnum`). */
export const RECORD_TYPES = [
  "A",
  "AAAA",
  "CAA",
  "CNAME",
  "DKIM",
  "DMARC",
  "DNAME",
  "HTTPS",
  "LOC",
  "MX",
  "NAPTR",
  "NS",
  "PTR",
  "RP",
  "SPF",
  "SRV",
  "SSHFP",
  "SVCB",
  "TLSA",
  "TXT",
] as const;

/** One of the record types OVH zones accept. */
export const RecordTypeSchema = z.enum(RECORD_TYPES);

/** A record as OVH returns it (`domain.zone.Record`). */
export const RecordSchema = z.object({
  id: z.number().describe("OVH record id"),
  zone: z.string().describe("Zone the record is in"),
  subDomain: z.string().describe("Name below the zone; empty for the apex"),
  fieldType: z.string().describe("Record type, such as A or TXT"),
  target: z.string().describe("Record value"),
  ttl: z.number().describe("TTL in seconds; 0 means the zone default"),
});

/** A record as OVH returns it. */
export type ZoneRecord = z.infer<typeof RecordSchema>;

/** A record asked for. Leaving `ttl` out keeps the TTL a record has. */
export const DesiredRecordSchema = z.object({
  subDomain: z.string().default("")
    .describe("Name below the zone, such as www; empty or @ for the apex"),
  fieldType: RecordTypeSchema.describe("Record type"),
  target: z.string().min(1)
    .describe('Record value, such as 192.0.2.10 or "v=spf1 -all"'),
  ttl: z.number().int().min(0).optional()
    .describe(
      "TTL in seconds; 0 is the zone default; omit to keep the current one",
    ),
});

/** A record asked for. */
export type DesiredRecord = z.infer<typeof DesiredRecordSchema>;

/** A record to delete, by name and type, and by value when `target` is given. */
export const RecordSelectorSchema = z.object({
  subDomain: z.string().default("")
    .describe("Name below the zone; empty or @ for the apex"),
  fieldType: RecordTypeSchema.describe("Record type"),
  target: z.string().optional()
    .describe(
      "Only the record with this value; omit for every value of the name and type",
    ),
});

/** A record to delete. */
export type RecordSelector = z.infer<typeof RecordSelectorSchema>;

/** An update of one existing record. */
export type RecordUpdate = {
  id: number;
  from: ZoneRecord;
  to: { subDomain: string; target: string; ttl: number };
};

/** What `planRecords` decided. */
export type RecordPlan = {
  /** Records to create; without a `ttl` OVH gives the zone default. */
  create: {
    subDomain: string;
    fieldType: string;
    target: string;
    ttl?: number;
  }[];
  update: RecordUpdate[];
  delete: ZoneRecord[];
  unchanged: ZoneRecord[];
};

/** Types whose values are text, where OVH may hand them back quoted. */
const TEXT_TYPES = new Set(["TXT", "SPF", "DKIM", "DMARC"]);

/** Types whose values are host names, compared without regard to case. */
const HOST_TYPES = new Set(["CNAME", "DNAME", "NS", "PTR", "MX", "SRV"]);

/** The subdomain as OVH stores it: lower case, with `@` for the apex as "". */
export function normaliseSubDomain(
  subDomain: string | null | undefined,
): string {
  const s = (subDomain ?? "").trim().toLowerCase();
  return s === "@" ? "" : s;
}

/** A text value written as one or more quoted strings, as in a zone file. */
const QUOTED_STRINGS = /^"(?:[^"\\]|\\.)*"(?:\s+"(?:[^"\\]|\\.)*")*$/;

/**
 * The value used to tell two targets of one type apart. Text records lose
 * their surrounding quotes, and a value split over several quoted strings (as
 * a long TXT record is) is joined; host names lose their case. Nothing else
 * changes, so `host` and `host.` stay different, as they are in a zone file.
 */
export function normaliseTarget(fieldType: string, target: string): string {
  let t = target.trim();
  if (TEXT_TYPES.has(fieldType) && QUOTED_STRINGS.test(t)) {
    t = [...t.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join("");
  }
  if (HOST_TYPES.has(fieldType)) t = t.toLowerCase();
  return t;
}

/** The key of a name and type, the unit `replaceSets` works on. */
function setKey(subDomain: string, fieldType: string): string {
  return `${fieldType} ${subDomain}`;
}

/** The key of one record value within a set. */
function recordKey(subDomain: string, fieldType: string, target: string) {
  return `${setKey(subDomain, fieldType)} ${
    normaliseTarget(fieldType, target)
  }`;
}

/**
 * The changes that make a zone hold every desired record.
 *
 * - A desired record that exists with the same value is kept; its TTL is
 *   updated when one is given and differs.
 * - A desired record that does not exist is created.
 * - With `replaceSets`, the other values of each name and type asked for go:
 *   paired with new values as in-place updates where it can, deleted when
 *   left over. Names and types not asked for are never touched.
 *
 * Throws when the same record is asked for twice.
 */
export function planRecords(
  existing: readonly ZoneRecord[],
  desired: readonly DesiredRecord[],
  options: { replaceSets?: boolean } = {},
): RecordPlan {
  const wanted = desired.map((d) => ({
    ...d,
    subDomain: normaliseSubDomain(d.subDomain),
  }));

  const seen = new Set<string>();
  for (const d of wanted) {
    const key = recordKey(d.subDomain, d.fieldType, d.target);
    if (seen.has(key)) {
      throw new Error(
        `The record ${d.fieldType} ${
          d.subDomain || "@"
        } ${d.target} is asked for twice`,
      );
    }
    seen.add(key);
  }

  const current = existing.map((r) => ({
    ...r,
    subDomain: normaliseSubDomain(r.subDomain),
  }));
  const byKey = new Map<string, ZoneRecord[]>();
  for (const r of current) {
    const key = recordKey(r.subDomain, r.fieldType, r.target);
    byKey.set(key, [...(byKey.get(key) ?? []), r]);
  }

  const plan: RecordPlan = {
    create: [],
    update: [],
    delete: [],
    unchanged: [],
  };
  const claimed = new Set<number>();
  const missing: typeof wanted = [];

  for (const d of wanted) {
    const match = byKey.get(recordKey(d.subDomain, d.fieldType, d.target))
      ?.find((r) => !claimed.has(r.id));
    if (!match) {
      missing.push(d);
      continue;
    }
    claimed.add(match.id);
    if (d.ttl !== undefined && d.ttl !== match.ttl) {
      plan.update.push({
        id: match.id,
        from: match,
        to: { subDomain: match.subDomain, target: match.target, ttl: d.ttl },
      });
    } else {
      plan.unchanged.push(match);
    }
  }

  // Values of a set asked for that no desired record claimed.
  const leftover = new Map<string, ZoneRecord[]>();
  if (options.replaceSets) {
    const sets = new Set(wanted.map((d) => setKey(d.subDomain, d.fieldType)));
    for (const r of current) {
      const key = setKey(r.subDomain, r.fieldType);
      if (sets.has(key) && !claimed.has(r.id)) {
        leftover.set(key, [...(leftover.get(key) ?? []), r]);
      }
    }
  }

  for (const d of missing) {
    const spare = leftover.get(setKey(d.subDomain, d.fieldType))?.shift();
    if (spare) {
      plan.update.push({
        id: spare.id,
        from: spare,
        to: {
          subDomain: spare.subDomain,
          target: d.target,
          ttl: d.ttl ?? spare.ttl,
        },
      });
    } else {
      plan.create.push({
        subDomain: d.subDomain,
        fieldType: d.fieldType,
        target: d.target,
        ...(d.ttl !== undefined ? { ttl: d.ttl } : {}),
      });
    }
  }
  for (const rest of leftover.values()) plan.delete.push(...rest);

  return plan;
}

/** The existing records a delete selector picks out. */
export function selectRecords(
  existing: readonly ZoneRecord[],
  selectors: readonly RecordSelector[],
): ZoneRecord[] {
  return existing.filter((r) =>
    selectors.some((s) =>
      normaliseSubDomain(s.subDomain) === normaliseSubDomain(r.subDomain) &&
      s.fieldType === r.fieldType &&
      (s.target === undefined ||
        normaliseTarget(r.fieldType, s.target) ===
          normaliseTarget(r.fieldType, r.target))
    )
  );
}

/** Records in a stable order: by name, then type, then value. */
export function sortRecords<T extends ZoneRecord>(records: readonly T[]): T[] {
  return [...records].sort((a, b) =>
    a.subDomain.localeCompare(b.subDomain) ||
    a.fieldType.localeCompare(b.fieldType) ||
    a.target.localeCompare(b.target) ||
    a.id - b.id
  );
}
