# Linkdesk

An affiliate link directory with member accounts, an admin panel and click tracking.

- **Admins** keep every affiliate site in one list, search and edit them, pause links, and see when each link was last clicked.
- **Members** get a personal link for every site and see the clicks it brings.
- **Visitors** see a public page with the active sites. Those links are tracked too.

It needs Node 22.13 or newer and has no other dependencies. Data lives in one SQLite file.

## Try it with made-up data

```bash
npm run demo
```

Open http://localhost:3000 and log in as `admin@example.com` or `ana@example.com` with the password `demo-password`. The demo has its own database, is reset at every start, and only accepts connections from the same computer.

## Run it for real

```bash
npm start
```

The first start prints a private link for creating the admin account. The link changes at each start until the account exists.

With Docker, the same link appears in the container's log:

```bash
docker compose up -d --build
```

```bash
docker compose logs linkdesk
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `BASE_URL` | taken from the request | Public address, such as `https://links.example.com`. Set it in production. |
| `PORT` | `3000` | Port to listen on |
| `DB_PATH` | `data/linkdesk.db` | Database file |
| `TRUST_PROXY` | `0` | Set to `1` behind one reverse proxy, so visitor addresses are read from `X-Forwarded-For` |
| `TZ` | system | Time zone used for days in charts and filters |

Put it behind HTTPS before using it on the internet. To back it up, stop the app and copy the `data` folder.

## How clicks are counted

- `/go/<site>` is the public link and `/go/<site>/<member code>` is a member's link. Both record the click, then redirect.
- Known bots are recorded but left out of the numbers. Turn on "Show bots" on the Clicks page to see them. Browser prefetches are not recorded.
- One visitor is counted at most 60 times a minute. The redirect always works.
- IP addresses are not stored. A visitor is a hash with a random salt that is replaced daily, so someone who returns tomorrow counts as a new visitor.
- Clicks are deleted after one year unless you change this in Settings.
- A click is not a sale. Sales are only visible in each affiliate program. If a program supports sub-IDs, fill in "Sub-ID parameter" on the site and each click passes on `<member code>-<click ID>`, which you can match with the program's report.

## Tests

```bash
npm test
```
