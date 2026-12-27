[![Build Status](https://github.com/NicTool/api/actions/workflows/ci.yml/badge.svg)](https://github.com/NicTool/api/actions/workflows/ci.yml)
[![Coverage Status](https://coveralls.io/repos/github/NicTool/api/badge.svg)](https://coveralls.io/github/NicTool/api)

# NicTool API v3

A RESTful JSON web service that exposes DNS management functions to users.

## Install

1. Install [Node.js](https://nodejs.org/en/download/)
2. Download the NicTool v3 API

```
mkdir nictool && cd nictool
git clone https://github.com/NicTool/api.git
cd api
npm install
```

## Upgrade from NicTool 2

NicTool 3 shares its MySQL database with NicTool 2.43, so both can run against it and you can switch back. Upgrade NicTool 2 to 2.43 first, which runs its `sql/upgrade.pl`, then point NicTool 3 at the same database. `sql/upgrade/09_report_deleted_nameservers.sql` lists zones that still name a deleted nameserver, for an admin to fix.

## Configure

Edit the files in conf.d to reflect your local settings.

Each config file has a default section which lists all available config settings. Below the `default` section are optional deployment environments such as `production`, `development`, and `test`. When a deployment environment is detected, overrides in the matching deployment section are applied.

### Failed logins

Ten wrong passwords for one account from one client, or a hundred from one client across all accounts, are refused for 15 minutes. IPv6 clients count by their /64. Set the limits in the `http` section of `api.json`:

```json
"login": { "attempts": 10, "window": 900 },
"trustedProxies": ["127.0.0.1", "::1"]
```

Requests from `trustedProxies` are counted against the client named in their `X-Forwarded-For`. When the NicTool server proxies to this API from another host, add the server's address.

## Start the service

Running one of these commands:

`npm run start (production)`

or

`npm run develop (development)`

will start up the HTTP service on the port specified in `conf.d/http.yml`. The default URL for the service is [http://localhost:3000](http://localhost:3000) and the API methods have documentation at [http://localhost:3000/documentation#/](http://localhost:3000/documentation#/).

## Using the API service

Until the NicTool 3.0 HTTP client is written, using a web browser (in Developer mode) or a CLI HTTP utility like curl can be used. Here's a quick tutorial:

### Create the First Admin

A store with no users can't be logged into, so `/setup` creates the first admin, and the root group if there is none. It works only while the store holds no users, deleted ones included.

`curl -X POST http://localhost:3000/setup --header "Content-Type: application/json" -d '{"username":"admin","email":"admin@example.com","password":"Wh@tA-Decent#P6ssw0rd"}'`

### Start a New Session

`curl -X POST http://localhost:3000/session`

```json
{ "statusCode": 400, "error": "Bad Request", "message": "Invalid request payload input" }
```

The request was rejected because it's missing the required parameters, as shown in the documentation. Create a file called nt-auth.json and store the credentials of a NicTool user therein, with the username qualified by the user's group name:

```json
{ "username": "unit-test@example.com", "password": "Wh@tA-Decent#P6ssw0rd" }
```

Then try the auth request again:

`curl -X POST http://localhost:3000/session --header "Content-Type: application/json" -d @nt-auth.json | json_pp`

```json
{
  "group": {
    "id": 4096,
    "name": "example.com"
  },
  "meta": {
    "api": {
      "version": "3.0.3"
    },
    "msg": "you are logged in"
  },
  "session": {
    "id": 1,
    "token": "eyJhbGciOiJIUzUxMiIsInR5cCI6IkpXVCJ9.eyJhdWQiOiJ1cm46YXVkaWVuY2U6dGVzdCIs..."
  },
  "user": {
    "email": "unit-test@example.com",
    "first_name": "Unit",
    "id": 4096,
    "is_admin": false,
    "last_name": "Test",
    "username": "unit-test"
  }
}
```

`session.token` is a JWT, valid for 8 hours. Send it as a Bearer token in the `Authorization` header of every other request. With [jq](https://jqlang.org/), save it to a shell variable:

```sh
TOKEN=$(curl -s -X POST http://localhost:3000/session --header "Content-Type: application/json" -d @nt-auth.json | jq -r .session.token)
```

and then use it:

```sh
curl -s http://localhost:3000/user/4096 --header "Authorization: Bearer $TOKEN" | json_pp
```

```json
{
  "group": {
    "id": 4096
  },
  "meta": {
    "api": {
      "version": "3.0.3"
    },
    "msg": "here's your user"
  },
  "user": [
    {
      "deleted": false,
      "email": "unit-test@example.com",
      "first_name": "Unit",
      "id": 4096,
      "inherit_group_permissions": true,
      "is_admin": false,
      "last_name": "Test",
      "permissions": { "...": "..." },
      "username": "unit-test"
    }
  ]
}
```

Without the header, the API answers `401`:

```json
{ "statusCode": 401, "error": "Unauthorized", "message": "Missing authentication" }
```
