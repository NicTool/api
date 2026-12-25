# Changelog

The format is based on [Keep a Changelog](https://keepachangelog.com/).

# CHANGES

### Unreleased

### [3.1.0] - 2026-12-25

#### Added

- limit password guesses (#126)
- read the change history (#123)
- make, change and remove delegations (#116)
- honor NicTool 2 delegations (#115)

#### Fixed

- choose the TLS certificate predictably (#125)
- remove cleartext login fall back (#122)
- drop socket discovery; pin the server's RSA key instead (#121)
- on localhost, connect by socket (#119)
- restoring a deleted record no longer returns 404 (#118)

#### Other

- dep(validate): bump to 1.0.3 (#124)
- test(delegation): name the permissions each POST grants (#117)
- log: record group, user and nameserver changes as NicTool 2 does (#114)
- log: record zone and record changes as NicTool 2 does (#113)
- config: mint the jwt secret for a drop-in http section (#112)
- user, zone_record: read NicTool 2 data that broke logins and lists (#111)
- setup: create the first admin on a store with no users (#110)
- enforce permissions and group scope on every route (#109)

- feat(session): repeated wrong passwords from one client are refused #126
- fix(config): api.json's TLS wins; a .pem without a key is never used #125
- dep(validate): 1.0.3, so a delegation POST grants only what it names #124
- feat(log): GET /log, /log/zone and /log/zone_record read the history #123
- fix(mysql): cleartext login only with store.enableCleartextPlugin #122
- fix(mysql): store.serverPublicKey lets logins work after a MySQL restart #121
- fix(zone_record): restoring a deleted record no longer returns 404 #118
- feat(delegation): on MySQL, /delegation makes, changes and removes them #116
- feat(delegation): on MySQL, zones and records delegated in NicTool 2 work #115
- fix(user): destroying a user on MySQL removes its permissions #115
- feat(log): on MySQL, group, user and nameserver changes are logged too #114
- feat(log): on MySQL, zone and record changes are logged as NicTool 2 does #113
- fix(config): a drop-in api.json with an http section gets a jwt secret #112
- fix(user): NicTool 2 SHA-1 passwords work when logging in as user@group #111
- fix(user): users with an empty first or last name no longer break lists #111
- fix(zone_record): group-wide lists leave out records of deleted zones #111
- feat: /setup creates the first admin on a store with no users #110
- feat: every route enforces NicTool 2's permissions and group scope #109
- feat: only permissions you hold can be granted or removed #109
- fix(group, user): permissions can be set #109
- fix(group): a move takes the group's subgroups along #109
- fix(group): refuse to move a group inside itself #109
- fix(group): PUT can't delete a group that isn't empty #109
- fix(nameserver): keys and logins are shown only with nameserver_write #109
- fix(user): usable nameservers come from the group, as in NicTool 2 #109
- fix(mysql): users with their own permissions can be read #109

### [3.0.5] - 2026-12-20

- change(user): non-admins need the current password to set a new one #101
- fix(user): only an admin can change is_admin #106
- fix(mysql): user reads report is_admin #106
- fix(user): draw password salts from a secure random source
- fix(zone, zone_record): changes bump the zone serial #107
- fix(zone): refuse deleted or missing nameservers #102
- fix(nameserver): refuse to delete one a live zone uses #102

### [3.0.4] - 2026-12-20

- change: ids are allocated by the store, never the caller #70
- change(zone): `nameservers` holds nameserver ids #86
- change(zone, zone_record): store names in lowercase #88, #103
- feat: refuse duplicate zones, records, groups & usernames #84, #99, #100, #103
- feat(sql): upgrade scripts for 2.x databases #72, #88, #91, #103
- fix(zone_record): PUT keeps and checks the stored rdata #77, #95
- fix(zone_record): RRSIG, SRV & address checks #95, #97
- fix(session): logout revokes the token #83
- fix(user): moving a user moves their permissions #92
- fix(user): users without names can log in #94
- fix(permission): read v2 group rows #80
- fix(json, toml): match mysql on deletes & login #68, #78, #93, #98
- fix(mysql): load on Node 26.14+ #104
- fix(mysql): searches ignore case #103
- deps(all): bump to latest

### [3.0.3] - 2026-07-27

- many updates for data stores and NS backends
- feat(mysql): new NS columns: engine, listen, publisher, transport, dnssec
- change: */store/toml -> */store/file
- change(sql/*.sql): made setup non-destructive
- feat: self describing password hashes (#56)

### [3.0.2] - 2026-07-25

- dep(rr): bump version
- fix: generate conf.d/http.toml on 1st start

### 3.0.0-alpha.13 - 2026-07-24

- fix(sql): quote mysql 8 keyword rank
- fix: subgroup searching
- feat: paginate zone records (#53)

### 3.0.0-alpha.12 - 2026-04-14

- toml backend (#49)
  - add: TOML stores for group, nameserver, permission, session (#47)
  - move mysql teardown/disconnect into mysql classes
- fix: don't log sensitive information
- routes file reorg (#46)
- factories for groups (#44)
- ci: remove local codeql config (#43)
- ci: update permissions to be explicit (#42)
- docker compose support + env var config overrides (#40)

### 3.0.0-alpha.11 - 2026-04-07

- decorate user & group with permissions
- add some missing PUT routes
- better error handling validation errors
- constraining views by GID
- zone record factory & subclasses
- zone factory & subclasses
- user factory, toml, mysql, mongodb, elastic classes

### 3.0.0-alpha.10 - 2026-03-25

- config: replace .yaml with .toml
- zone_record can be empty, default 0
- feat(zone records): create and delete

### 3.0.0-alpha.9 - 2026-03-15

- feat(zone): use DataTable for list, added search/limit options
- routes/zr: add extra data about ZR parse failures

### 3.0.0-alpha.8 - 2026-03-14

- lib/zone: add limit option
- lib/nameserver.js: handle null fields from DB
- routes/zone: report zone name on validation failure

### 3.0.0-alpha.6 - 2025-04-08

- dep(eslint): upgraded to v9
- dep(\*): bump versions to latest
- feat(conf.d/http): added tls
- feat(session): added JWT for session auth
- feat(zone): removed location
- feat(routes/zone_record): added, fixes #17
- change(routes/users): result is always array
- change(routes/ns): GET id is optional, result is always array
- change(routes/zone): GET id is optional, result is always array

### 3.0.0-alpha.5 - 2024-03-06

- feat(lib/zone): added, with tests, fixes #22
- feat(lib/zone_record): added, with tests, fixes #23
- feat: default GET sets deleted=false
  - group, nameserver, permission, user, zone
- sql: return indicative boolean for delete
- test(zr): added maps from NT SQL 2 to dns-rr std formats

### 3.0.0-alpha.4 - 2024-03-05

- feat(lib/nameserver): added, with tests
- feat(routes/nameserver): added, with tests

### 3.0.0-alpha.3

- routes/permission: added GET, POST, DELETE
- permission.get: default search with deleted=0
- session.put: added
- session: store user/group info in cookie (saves DB trips)
- mysql(insert, select, update, delete): return just the query
- lib/group.get: convert booleans
- lib/user.get: convert booleans

[3.0.2]: https://github.com/NicTool/api/releases/tag/v3.0.2
[3.0.3]: https://github.com/NicTool/api/releases/tag/v3.0.3
[3.0.0-alpha.0]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.0
[3.0.0-alpha.1]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.1
[3.0.0-alpha.2]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.2
[3.0.0-alpha.3]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.3
[3.0.0-alpha.4]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.4
[3.0.0-alpha.5]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.5
[3.0.0-alpha.6]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.6
[3.0.0-alpha.9]: https://github.com/NicTool/api/releases/tag/3.0.0-alpha.9
[3.0.0]: https://github.com/NicTool/api/releases/tag/v3.0.0
[3.0.0-alpha.10]: https://github.com/NicTool/api/releases/tag/v3.0.0-alpha.10
[3.0.0-alpha.11]: https://github.com/NicTool/api/releases/tag/v3.0.0-alpha.11
[3.0.0-alpha.12]: https://github.com/NicTool/api/releases/tag/v3.0.0-alpha.12
[3.0.0-alpha.13]: https://github.com/NicTool/api/releases/tag/v3.0.0-alpha.13
[3.0.0-alpha.7]: https://github.com/NicTool/api/releases/tag/v3.0.0-alpha.7
[3.0.0-alpha.8]: https://github.com/NicTool/api/releases/tag/v3.0.0-alpha.8
[3.0.4]: https://github.com/NicTool/api/releases/tag/v3.0.4
[3.0.5]: https://github.com/NicTool/api/releases/tag/v3.0.5
[3.1.0]: https://github.com/NicTool/api/releases/tag/v3.1.0
