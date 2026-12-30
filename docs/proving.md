# Proving

## 2026.12.29.2: automatic renewal off and on

### Second session

Run on 2026-12-29 with the reviewed code, against the same domain.

Verdict of the maintainer: **proven**

| Step                                   | Result                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------- |
| `setAutoRenew` with `automatic: false` | accepted; OVH set `deleteAtExpiration: true` again; the method stored that and warned |
| `setAutoRenew` with `automatic: true`  | accepted; `manualPayment` and `deleteAtExpiration` false; every setting was as before |

Not run: what OVH does when only `manualPayment` is left out, a renewal by hand
of a domain that is marked for deletion, and the methods that did not change.

### First session

Run on 2026-12-29 with the code as it was then, against one domain on the
maintainer's own account in the `ovh-eu` region, which was on automatic renewal.

Verdict of the maintainer: **not proven**

| Step                                                | Result                                                         |
| --------------------------------------------------- | -------------------------------------------------------------- |
| `setAutoRenew` with `automatic: false`              | accepted; OVH stored `deleteAtExpiration: true`, sent as false |
| `setAutoRenew` with `automatic: true`, 2026.12.29.1 | refused with `400: Arguments conflicting`                      |
| `setAutoRenew` with `automatic: true`, this version | refused with the same error, twice                             |
| the first settings sent by hand                     | accepted; the domain was as before                             |

The method sent `deleteAtExpiration` back as it had read it, which OVH refuses
together with `automatic: true`. It is sent as false then since.

## 2026.12.29.1: a refresh with nothing left to change

Run on 2026-12-29 by `swamp` 20261229.022328.0 with the reviewed code, against
one zone of 21 records on the maintainer's own account in the `ovh-eu` region.
The consumer key could read the account and refresh that zone, and could not
create, change or delete a record.

Verdict of the maintainer: **proven**

| Step                                                           | Result                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------- |
| `listZones` and `syncRecords` of the zone                      | stored the zone and its 21 records                       |
| `ensureRecords` of a record that is there, `dryRun: true`      | `unchanged`, not refreshed                               |
| `deleteRecords` of a name that is not there, without `confirm` | `unchanged`, not refreshed                               |
| `ensureRecords` of the same record                             | `unchanged`, refreshed; the serial and last update moved |
| `deleteRecords` of the same name, `confirm: true`              | `unchanged`, refreshed; the serial and last update moved |
| `syncRecords` of the zone again                                | the same 21 records                                      |

Not run: a refresh that OVH refuses, which cannot be brought about there and is
covered by the tests only, and a run that creates, updates or deletes a record.

## 2026.12.18.1: the first release

What was run before `@mimor/ovh` was first published, on 2026-12-18, by `swamp`
20261218.014708.0 running the extension from the private repository it was
developed in, before this public one was made from it, against the maintainer's
own OVHcloud account in the `ovh-eu` region. The keys came from a swamp vault;
none was typed or printed. The records themselves stay out of the repo; this
page holds what was read from them.

### Verdict

**To be judged by the maintainer.**

Every method that only reads ran against the live account and did what the
README says. No method that changes anything at OVH has been run against a live
account: those are covered by the tests only.

### The bar

- Every read-only method of both types runs against the live account.
- Nothing on the account is changed. No method that can change a domain or a
  zone is run, not even as a dry run.
- What the methods store matches what the OVH API schema says it returns.

### Runs

| Step                                      | Result                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `sync` of the domain type                 | stored 5 domains, each with every field of the `domain` resource                            |
| `listZones`                               | stored 5 zones                                                                              |
| `syncRecords`                             | stored 47 records over 5 zones, of the types A, CNAME, MX, NS, SPF, SRV and TXT             |
| `exportZone` of one zone                  | saved the zone file                                                                         |
| `syncRecords` of a zone that is not there | failed before anything was stored, with an error listing the zones of the account           |
| `sync` with keys OVH does not accept      | failed with `OVH GET /domain failed with 403: This credential is not valid`; nothing stored |
| the `swamp data query` line of the README | returned one line per domain                                                                |

What the runs showed about the API, beyond its schema:

- 38 of the 47 records had a TTL of 0, which is how OVH returns a record on the
  default of the zone.
- 11 of the 13 text records came back inside quotes. None was split over several
  quoted strings.
- OVH names its own name servers `hosting` on these domains, where its schema
  also lists `hosted`. The extension stores the name as it comes.

### Checked against the API schema

The paths, methods, request bodies and answers the extension uses were compared
with <https://eu.api.ovh.com/1.0/domain.json> on 2026-12-18: every call exists
there as a production call, the bodies sent hold only fields the schema lets a
caller set, and the record types accepted are the schema's
`domain.zone.RecordTypeEnum`. The schema of the `ovh-ca` region offers `/domain`
as well. That of `ovh-us` has `/domain/zone` only, so the domain type cannot
work there; this page said otherwise until 2026-12-29.

### Not run

- `ensureRecords` and `deleteRecords`, also not as a dry run.
- `setNameServers`, `setTransferLock` and `setAutoRenew`.
- A rate-limited call (HTTP 429) and a change that stops part-way. Both are
  covered by the tests only.
- The `ovh-ca` and `ovh-us` regions.

That a record created without a `ttl` gets the default of the zone is taken from
the schema, where `ttl` is optional on a create, and has not been seen on a live
zone. Neither has a `DKIM` or `DMARC` record: whether OVH returns those under
the type they were given is not known.
