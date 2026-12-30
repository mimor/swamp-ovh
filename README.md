# @mimor/ovh

A [swamp](https://swamp-club.com) extension that manages the domains and DNS
zones of an [OVHcloud](https://www.ovhcloud.com) account through the OVH API. It
has two types:

- `@mimor/ovh/domain` records the **domains** the account has registered, with
  their state, expiry, renewal, transfer lock and name servers, and changes the
  name servers, the transfer lock and automatic renewal.
- `@mimor/ovh/dns` records the **zones** OVH hosts for the account and their
  **records**, exports a zone as a BIND zone file, and creates, updates and
  deletes records without touching the ones it was not given.

## Installation

```sh
swamp extension pull @mimor/ovh
```

## Requirements

- swamp `20261013.185836.0` or newer.
- An OVHcloud account, and an application key, application secret and consumer
  key for its API.
- A vault in the swamp repository. `swamp repo init` makes one.

## Credentials

Create the three keys at <https://eu.api.ovh.com/createToken/>. Accounts in
Canada use <https://ca.api.ovh.com/createToken/>, accounts in the United States
<https://api.us.ovhcloud.com/createToken/>. Grant the consumer key only what you
will use:

| Use            | Rules                                                                     |
| -------------- | ------------------------------------------------------------------------- |
| Read domains   | `GET /domain`, `GET /domain/*`                                            |
| Change domains | also `PUT /domain/*`, `POST /domain/*/nameServers/update`                 |
| Read zones     | `GET /domain/zone`, `GET /domain/zone/*`                                  |
| Change zones   | also `POST /domain/zone/*`, `PUT /domain/zone/*`, `DELETE /domain/zone/*` |

Put the three values in a swamp vault. The command asks for each value, so none
ends up in your shell history:

```sh
swamp vault put default ovh-application-key
swamp vault put default ovh-application-secret
swamp vault put default ovh-consumer-key
```

## Usage

One definition of each type covers the whole account:

```sh
swamp behavior create @mimor/ovh/domain ovh-domains \
  --global-arg endpoint=ovh-eu \
  --global-arg 'applicationKey=${{ vault.get(default, ovh-application-key) }}' \
  --global-arg 'applicationSecret=${{ vault.get(default, ovh-application-secret) }}' \
  --global-arg 'consumerKey=${{ vault.get(default, ovh-consumer-key) }}'
swamp behavior create @mimor/ovh/dns ovh-dns \
  --global-arg endpoint=ovh-eu \
  --global-arg 'applicationKey=${{ vault.get(default, ovh-application-key) }}' \
  --global-arg 'applicationSecret=${{ vault.get(default, ovh-application-secret) }}' \
  --global-arg 'consumerKey=${{ vault.get(default, ovh-consumer-key) }}'
```

Record every domain, and read when each one expires:

```sh
swamp behavior run ovh-domains sync
swamp data query 'behavior("ovh-domains") && specName == "domain"' \
  --select 'attributes.domain + " " + attributes.expirationDate'
```

Back a zone up, plan a change to it, and then make it:

```sh
swamp behavior run ovh-dns exportZone --input zone=example.com
swamp behavior run ovh-dns ensureRecords --input-file change.yaml --input dryRun=true
swamp behavior run ovh-dns ensureRecords --input-file change.yaml
```

```yaml
# change.yaml
zone: example.com
replaceSets: true
records:
  - { subDomain: "@", fieldType: A, target: 192.0.2.10, ttl: 300 }
  - { subDomain: www, fieldType: CNAME, target: example.com. }
  - { subDomain: "@", fieldType: TXT, target: "v=spf1 -all" }
```

## Global arguments

Both types take the same four. In the United States the API of OVH has zones but
no domains, so with `ovh-us` only the dns type works:

| Argument            | Default  | Meaning                                                               |
| ------------------- | -------- | --------------------------------------------------------------------- |
| `endpoint`          | `ovh-eu` | The region of the account: `ovh-eu`, `ovh-ca` or `ovh-us`.            |
| `applicationKey`    | required | Application key. Sensitive.                                           |
| `applicationSecret` | required | Application secret. Sensitive.                                        |
| `consumerKey`       | required | Consumer key, which holds the rules of what may be called. Sensitive. |

Swamp refuses a literal value for a sensitive argument: use an expression.

## The domain type

| Method            | Arguments                                           | Does                                                                     |
| ----------------- | --------------------------------------------------- | ------------------------------------------------------------------------ |
| `sync`            | `domains`, optional                                 | Stores every domain of the account, or the ones named.                   |
| `setNameServers`  | `domain`, `nameServers`: at least two `{host, ip?}` | Asks OVH to point the domain at these name servers.                      |
| `setTransferLock` | `domain`, `locked`                                  | Locks the domain against a transfer to another registrar, or unlocks it. |
| `setAutoRenew`    | `domain`, `automatic`                               | Turns automatic renewal on or off, and manual payment the other way.     |

The records:

| Record            | Resource | Holds                                                                                                                                             |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain-<domain>` | `domain` | State, offer, expiry and renewal dates, `autoRenew`, `manualPayment`, `deleteAtExpiration`, the transfer lock, the name servers and DNSSEC state. |
| `task-<domain>`   | `task`   | The last change a method asked for: what was sent, and OVH's task id when it queued one.                                                          |

`setAutoRenew` keeps `forced` and the renewal period, and changes two more
settings along with `automatic`:

- `manualPayment` becomes the opposite of `automatic`, as in the control panel
  of OVH, which shows a domain as renewed by hand while it is true.
- Turning automatic renewal on clears `deleteAtExpiration`, also when you had
  set it yourself: OVH refuses the two together. Turning it off sends that
  setting as it was.

**Turning automatic renewal off can mark the domain for deletion.** OVH then set
`deleteAtExpiration` by itself, although it was sent as false. The method warns
when the domain is marked so, and `domain-<domain>` stores it. To keep the
domain, turn automatic renewal on again before it expires. Whether a renewal by
hand clears the mark has not been tried.

Up to version `2026.12.29.1` the method did not send `manualPayment`, and could
not turn automatic renewal on for a domain that was marked for deletion: OVH
answered `Arguments conflicting`.

A domain or zone the account does not have fails the method before anything is
sent, and the error lists the ones it has.

Every method that changes a domain writes `task-<domain>` and then reads the
domain again. The registry carries out a change of name servers later, and a
lock can pass through `locking` or `unlocking` first, so `domain-<domain>` may
still show the old state right after. Run `sync` again later. `ip` is the glue
address of a name server that lies inside the domain itself.

## The dns type

| Method          | Arguments                                                      | Does                                                                    |
| --------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `listZones`     | `zones`, optional                                              | Stores every zone of the account, or the ones named.                    |
| `syncRecords`   | `zones`, optional                                              | Stores every record of those zones.                                     |
| `exportZone`    | `zone`                                                         | Saves the zone as a BIND zone file.                                     |
| `ensureRecords` | `zone`, `records`, `replaceSets` (`false`), `dryRun` (`false`) | Creates and updates the records given. Leaves every other record alone. |
| `deleteRecords` | `zone`, `records`, `confirm` (`false`), `dryRun` (`false`)     | Deletes the records its selectors pick, and only with `confirm: true`.  |

The records:

| Record            | Resource   | Holds                                                                            |
| ----------------- | ---------- | -------------------------------------------------------------------------------- |
| `zone-<zone>`     | `zone`     | The name servers of the zone, DNSSEC and anycast, and its last update.           |
| `records-<zone>`  | `records`  | Every record of the zone, and their `count`.                                     |
| `change-<zone>`   | `change`   | What the last change did or would do: `created`, `updated`, `deleted`, `status`. |
| `zonefile-<zone>` | `zonefile` | The zone file `exportZone` saved. A file, not a resource.                        |

A record is `{subDomain, fieldType, target, ttl?}`. `subDomain` is `""` or `@`
for the name of the zone itself. A `ttl` of 0 is the default of the zone, and
that is how a stored record on the default shows.

### Changes are additive

`ensureRecords` never removes a record you did not name:

- A record with the same name, type and value is kept. Its TTL is updated when
  you gave one that differs, and kept when you gave none.
- A record that is missing is created. Without a `ttl` it gets the default of
  the zone.
- With `replaceSets: true`, the _other_ values of each name and type you gave
  are replaced: changed in place where there is a new value to take their place,
  deleted when left over. Use it to move an `A` record or to set the full `MX`
  list of a name. Names and types you did not give stay untouched.

`deleteRecords` takes selectors: `{subDomain, fieldType, target?}`. Without a
`target` a selector picks every value of that name and type. Without
`confirm: true` the method only plans, whatever `dryRun` says. A selector that
picks nothing is not an error.

With `dryRun: true` either method reads the zone, writes the plan to
`change-<zone>` with `status: planned`, and changes nothing. A change that is
made is followed by one refresh of the zone, which is what makes OVH publish it,
and by a fresh `records-<zone>`. When there was nothing to change, the status is
`unchanged`, and the zone is refreshed all the same, in case an earlier run
changed it and could not publish that. A dry run never refreshes.

A refresh publishes every pending change of the zone, also one that was made
elsewhere and not published yet.

### How values are compared

Values must match exactly, with two exceptions:

- Text values (`TXT`, `SPF`, `DKIM`, `DMARC`) match with or without their
  surrounding quotes, and a value OVH holds as several quoted strings matches
  the same value written as one.
- Host names (`CNAME`, `DNAME`, `MX`, `NS`, `PTR`, `SRV`) match regardless of
  case.

`host` and `host.` are different values, as they are in a zone file.

### When a change stops part-way

Records are changed one at a time: updates first, then creates, then deletes.
When OVH refuses one, the method stops there and fails. Before it fails it
refreshes the zone, so that what was changed is published, and writes
`change-<zone>` with `status: partial`, the records it did change and the error,
and a fresh `records-<zone>`. Run the same change again to finish it: what is
already there is left alone.

When the refresh itself fails, the method fails the same way. The records are
changed at OVH by then but not published. Run the same change again: it finds
nothing left to change and refreshes the zone. Up to version `2026.12.18.1` it
did not, so after such a failure with an older version, update and run the
change once more.

## Errors

When OVH refuses a call, the run fails with the call, the HTTP status and OVH's
own message:

```text
OVH GET /domain/zone failed with 403: This call has not been granted. The consumer key is granted only: GET /domain, GET /domain/*
```

For a call that was not granted, as above, the error also lists the rules the
consumer key holds. `This credential is not valid` means the consumer key
expired or was revoked: create a new one. No error holds a key or the secret.

A call that OVH rate-limits (HTTP 429) is made again after the wait OVH asks
for, four times in all, before the run fails.

## Not covered

- DynHost records and logins (`/domain/zone/*/dynHost`).
- DNSSEC: switching it on or off for a zone, and the DS records of a domain.
- Redirections, registering, renewing or transferring a domain, and contacts.

## Development

```sh
deno task fmt:check
deno task lint
deno task check
deno task test
```

The tests run against an in-memory stand-in for the OVH API and never reach the
real one. The terms used here are in [GLOSSARY.md](GLOSSARY.md).

## Licence

MIT, see [LICENSE](LICENSE).
