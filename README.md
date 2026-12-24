# Linkdesk

An affiliate link directory with member accounts, an admin panel and click tracking.

- **Admins** keep every affiliate site in one list, search and edit them, pause links, and see when each link was last clicked. They also record sales and see what brings the most clicks.
- **Members** get a personal link for every site and see the clicks and sales it brings.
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

Put it behind HTTPS before using it on the internet.

To back it up, use "Download backup" in Settings. To restore, stop the app, delete `linkdesk.db-wal` and `linkdesk.db-shm` if they exist, put the backup in place of `linkdesk.db`, and start the app again. A database from an older version is upgraded at start.

If an admin forgets their password, run `npm run reset-password -- you@example.com` on the server. It prints a new one. Set `DB_PATH` if you use it for the app.

## How clicks are counted

- `/go/<site>` is the public link and `/go/<site>/<member code>` is a member's link. Both record the click, then redirect.
- Known bots are recorded but left out of the numbers. Turn on "Show bots" on the Clicks page to see them. Browser prefetches are not recorded.
- One visitor is counted at most 60 times a minute. The redirect always works.
- IP addresses are not stored. A visitor is a hash with a random salt that is replaced daily, so someone who returns tomorrow counts as a new visitor.
- Clicks are deleted after one year unless you change this in Settings.
- Adding `?s=instagram` to a link labels its clicks. Members do this with "Label your links". The label is not passed on to the affiliate site.

## How sales are recorded

A click is not a sale. Only the affiliate program knows about sales, so there are two ways to record them:

- **By hand**, on the Sales page.
- **Automatically**, if the program supports postbacks. Each site has its own address under "Record sales automatically". It accepts GET or POST with these values:

| Value | Required | Meaning |
| --- | --- | --- |
| `id` | yes | The program's order number. Sending it again updates the same sale. |
| `amount` | yes, the first time | Your commission, such as `12.50` |
| `currency` | no | Three letters. The main currency from Settings if missing. |
| `status` | no | `approved`, `pending` or `rejected`. Common words such as `paid`, `confirmed`, `declined` and `refunded` work too. Anything else counts as pending. |
| `subid` | no | The sub-ID the program received with the click |

To credit the right member, fill in "Sub-ID parameter" on the site. Each click then passes on `<member code>-<click ID>`, and the program sends it back as `subid`.

"Member share" in Settings decides which part of a commission members see as theirs. It is saved with each sale, so a later change does not affect earlier ones. The member's page shows how much is still to be paid from approved sales. Linkdesk does not move money: pay the member yourself, then note the payment there.

## Tests

```bash
npm test
```
