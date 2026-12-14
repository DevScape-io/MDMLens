# MDMLens — Setup Guide
## Fleet inventory for Jamf Pro

---

## Prerequisites

| Requirement | Notes |
|---|---|
| **A host with Docker** | Linux or macOS with the Docker Compose plugin. On Windows: Docker Desktop with WSL, or the by-hand steps below |
| **Jamf Pro** | 10.49 or newer (API roles and clients) |
| **Jamf API client** | Read-only (see section 4) |
| **Network** | The host must reach your Jamf Pro server, `sofafeed.macadmins.io` over https (Apple security feed), and your mail server and webhook host if you use notifications |

MDMLens ships as a Docker image. The image carries everything it needs,
including the headless browser that prints the PDF reports.

---

## 1 — Install

> **Sign-in needs https or localhost.** The sign-in cookie is always marked
> `Secure`, so browsers keep it only over `https://` or on `http://localhost`.
> From another computer on plain `http://<server-address>:3000` you can't sign
> in. Until your reverse proxy is in place, use an SSH tunnel from your own
> computer: `ssh -L 3000:localhost:3000 you@your-server`, then open
> `http://localhost:3000`.

The quick way downloads the compose file and starts the published image:

```bash
curl -fsSL https://github.com/DevScape-io/MDMLens/releases/latest/download/install.sh | bash
```

Options, as environment variables in front of `bash`:

| Variable | Default | Meaning |
|---|---|---|
| `MDMLENS_DIR` | `~/mdmlens` | Where the compose file is kept |
| `MDMLENS_PORT` | `3000` | Port the dashboard is served on |
| `MDMLENS_VERSION` | `latest` | Image tag to run, e.g. `1.0.0`. It pins only the image; the compose file always comes from the latest release |

Running the installer again keeps an existing `docker-compose.yml` (it prints a
note instead), so changes to its `environment:` block are safe. At the end it
prints the command that shows the setup code (section 2).

Or do the same by hand: download `docker-compose.yml` from the latest release,
then run `docker compose up -d` next to it.

Settings, accounts, the device cache and the daily history all live in the
`mdmlens-data` volume (mounted at `/data`), so they survive updates.

The port is published on every interface. With the reverse proxy on the same
host, publish it on loopback only by changing the compose file's `ports:` line
to `"127.0.0.1:${MDMLENS_PORT:-3000}:3000"`.

---

## 2 — First run

Open MDMLens at its **https://** address (through your reverse proxy), or at
**http://localhost:3000** on the server itself or through the SSH tunnel above.
The first visit asks you to create the first **owner** account, then to connect
Jamf Pro (section 4). Everyone signs in; nothing is shown to anyone who hasn't.

Setup asks for a **setup code** first, so that only someone who can read the
server's log can claim a new install. The server prints a one-time code in its
log at start-up:

```bash
docker compose logs mdmlens | grep -i "setup code"      # or: docker logs mdmlens
```

To choose your own instead, set `ADMIN_PASSWORD` in the compose file's
`environment:` block before the first start; it replaces the generated code.
Either is only a setup password and signs nobody in. Started from source with
`node server.js` (which listens on `127.0.0.1` only), setup asks for no code.

---

## 3 — Updating and backing up

```bash
cd ~/mdmlens
docker compose pull && docker compose up -d      # update to the newest image
docker compose logs -f                           # watch the server log
```

The container restarts by itself after a reboot (`restart: unless-stopped`).

Back up the data volume before an upgrade or on a schedule:

```bash
docker run --rm -v mdmlens-data:/data -v "$PWD":/backup debian:stable-slim \
  tar czf /backup/mdmlens-data-$(date +%F).tgz -C /data .
```

### Environment variables

| Variable | Meaning |
|---|---|
| `ADMIN_PASSWORD` | Optional setup password, asked for when the first owner account is created, instead of the setup code printed in the log. Signs nobody in |
| `JAMF_ALLOW_SELF_SIGNED` | `true` stops MDMLens verifying Jamf Pro's certificate, for every connection (see Security Notes) |
| `TWO_STEP_RESET` | A username: removes two-step sign-in from that account at start-up (see "Locked out") |
| `TRUST_PROXY` | IP address(es) or CIDR ranges of your reverse proxy as the container sees it, e.g. `172.16.0.0/12` (see "Behind a reverse proxy") |
| `NODE_EXTRA_CA_CERTS` | Path inside the container to a PEM file with your own certificate authority (mount the file too), when the mail server or webhook uses one (see "Notifications") |
| `MDMLENS_SECRET_KEY` | The key that encrypts secrets stored in `/data`: 32 random bytes as base64 (`openssl rand -base64 32`). Better: mount it as a file instead (see "Encryption key for stored secrets") |
| `MDMLENS_SECRET_KEY_FILE` | Path inside the container to a file holding that key (default `/run/secrets/mdmlens_key`) |
| `RELAY` | `on` turns on receiving Jamf webhooks (otherwise Settings › Jamf webhooks does) |
| `RELAY_JAMF_IPS` | `off` stops the daily download of Jamf Cloud's address list (the copy bundled with MDMLens is used) |
| `WEBHOOK_ALLOW_PRIVATE` | `true` lets the webhook be an address on your own network (normally refused; see Security Notes) |
| `APPLE_SECURITY_FEED` | `off` stops MDMLens fetching the Apple security feed (see "The Health page"); a copy already stored is still used |
| `APPLE_SECURITY_FEED_URL` | Another copy of the SOFA v2 feeds, e.g. a mirror inside your network (`https://` only) |
| `PORT`, `HOST` | Where the server listens inside the container (3000, all interfaces) |
| `DATA_DIR` | Where settings and caches are kept (`/data`) |
| `PYTHON_BIN` | The Python that prints PDF reports (`/opt/venv/bin/python3` in the image, `python3` otherwise) |

### Encryption key for stored secrets

MDMLens encrypts the passwords, keys and webhook addresses it stores for
destinations with a key kept **outside** `/data`, so a copy of the data volume or
of a backup cannot be read on its own. Without a key, everything else works, but
destinations that need a secret cannot be saved.

**With the deploy helper** (`deploy/install.sh`), on the Docker host:

```bash
cd ~/mdmlens
sudo bash deploy/secret-key.sh setup     # makes /etc/mdmlens/secret.key (root-only) and mounts it from the next deploy
deploy/deploy.sh                         # or wait for the next deploy
sudo -n /usr/local/sbin/mdmlens-deploy logs 200 | grep '\[secrets\]'
sudo bash deploy/secret-key.sh status    # the fingerprint here must match the one in the log
sudo bash deploy/secret-key.sh show      # copy the key into your password manager
```

**With Docker Compose**, keep the key in a root-only file next to the compose file
and mount it read-only:

```yaml
services:
  mdmlens:
    volumes:
      - mdmlens-data:/data
      - ./secret.key:/run/secrets/mdmlens_key:ro   # head -c 32 /dev/urandom | base64 > secret.key; chmod 400 secret.key
```

The container reads the file as root at start-up and hands the key to the server,
which runs as an unprivileged user that cannot read the file. The log shows
`[secrets] Encryption key loaded (fingerprint …)`.

Keep a copy of the key away from this host and away from the backups. Losing it
means entering every destination secret again; changing it has the same effect.

### Running without Docker (development)

You need Node.js 24 or newer:

```bash
npm install
DATA_DIR=./data node server.js      # http://localhost:3000, this machine only
```

Started this way the server listens on `127.0.0.1` only, and PDF reports need
Python with Playwright and Chromium installed (set `PYTHON_BIN`); the Docker
image has both. Run the tests with `npm test`; they set
`APPLE_SECURITY_FEED=off` themselves and never reach the internet.

### What is kept in /data

`config.json` (Jamf connection and secret, settings, SMTP password, webhook
address; 0600), `users.json` (accounts; 0600), `sessions.json`, `device-key`
(0600), `share-links.json`, `api-tokens.json`, `access-log.jsonl`, `cache/`
(the Jamf inventory, with names and email addresses), `history.json`,
`alerts.json`, `notifications.json`, `apple-security.json`, and optionally
`apple-products.json`. The README's "Data files" table says what each holds.
With an encryption key (see "Encryption key for stored secrets") the Jamf client
secret, SMTP password and webhook address in `config.json` are stored encrypted.
When Jamf webhooks are on, `relay.db` (with `-wal` and `-shm` files) holds the
events received and the messages sent, kept 30 days; `relay-snapshot.sqlite` is
a consistent copy of it, written for backups.
Back up the whole folder and treat the backups as sensitive.

A plain copy of `relay.db` taken while MDMLens runs may be inconsistent. Before
archiving `/data` yourself, write a snapshot and archive that instead:

```bash
docker exec -u node mdmlens node lib/relay/snapshot.js     # writes /data/relay-snapshot.sqlite
```

A data folder restored with a snapshot but no `relay.db` is rebuilt from the
snapshot at the next start. The deploy helper (`deploy/install.sh`) does all of
this itself; after updating MDMLens from a version without it, install the new
helper once with `sudo install -m 755 deploy/mdmlens-deploy /usr/local/sbin/mdmlens-deploy`.

---

## 4 — Jamf Pro API Client Setup (admin, one time)

The dashboard uses **one** Jamf Pro API client for everyone. An owner enters it
once; everyone else signs in with their own MDMLens account and never sees the
credentials.

### In Jamf Pro → Settings → System → API Roles and Clients

1. Create an **API Role** named `MDMLens Read` with:
   - `Read Computers`
   - `Read Mobile Devices`
   - `Read Sites`

   Optional, for the **Health** page (without one, what it covers is shown as
   "not checked"; Jamf Pro's privilege names vary a little between versions):
   - `Read Managed Software Updates` — OS update progress
   - `Read Automated Device Enrollment` (older Jamf Pro: `Read Device Enrollment
     Program Instances`) — enrollment token expiry
   - `Read Volume Purchasing Locations` — Volume Purchasing token expiry
   - `Read PKI` — the built-in certificate authority's expiry
2. Create an **API Client** tied to that role, enable it, and generate a
   **Client Secret**. Copy the Client ID and secret.

### In the dashboard

1. Open the dashboard. On first run you're asked to **create the first owner
   account** (the setup code from the log, or `ADMIN_PASSWORD` if set; then a
   name, username and a password of 12+ characters).
2. Enter the **Jamf Pro URL**, **Client ID** and **Client Secret** (you can skip
   this step and do it later).
3. Finish. The server requests an OAuth token from Jamf before saving, so bad
   credentials are rejected immediately.

To change settings later, sign in as an owner and open **Settings → Jamf Pro**.
Leave the secret blank to keep the stored one.

### Organization, update targets and tracked apps (optional)

Under **Settings → Organization**, **Update targets** and **Tracked apps**.
These save automatically as you change them:

- **Organization name** — shown in the sidebar and on PDF reports.
- **"Reported by"** — printed on PDF reports.
- **Fiscal year starts in** — used by the device life cycle report.
- **Patching policy** — what counts as up to date, for macOS and for iOS /
  iPadOS / tvOS: the newest major version (default), the newest major or the
  one before it (N-1), or a minimum version you choose. The dashboard and the
  PDF reports measure against it and state the target.
- **Tracked apps** — iPhone and iPad apps, or Mac apps, to follow for
  patching. Add each one by name and bundle ID (e.g. `com.example.forms`, or
  `com.google.chrome` for a Mac app), choose **On** (iPhone and iPad, or Mac),
  then choose the sites it applies to (all sites by default). Tracking a Mac app
  makes the computer refresh ask Jamf Pro for installed applications, which
  makes that refresh larger. An app is not expected on every device:
  the dashboard and the Tracked Apps PDF report, of the devices that have the
  app, how many run its target version or newer. The target is the newest
  version installed in the fleet unless you set one on the app's row.

### Compliance requirements (optional)

Under **Settings → Compliance baseline**, list what every managed
device must have. Choose **Add requirement**, then:

- **Applies to**: Macs, or iPhone and iPad. Make one requirement per platform
  when both need the same thing.
- **Requirement**:
  - **App is installed**: by bundle ID, with an optional minimum version.
    Use this for an app that only has to be present, such as Splashtop
    Streamer.
  - **App is installed and running**: Jamf Pro's inventory says whether an app
    is installed, not whether it runs, so name a computer extension attribute
    that reports it and the value it shows when running. CrowdStrike, for one,
    offers an extension attribute that reports the Falcon sensor's state.
  - **Configuration profile is installed**: by the profile's identifier or
    its name, as installed on the device.
  - **Extension attribute has a value**: an attribute that *is*, *contains*
    or simply *has* a value.
- **Required at**: all sites, or the ones you tick.

A device is **compliant** when it meets every requirement that applies to it.
Only managed devices are checked. A device whose inventory doesn't include
what a requirement checks (for example when Jamf Pro refused a section) is
shown as **can't be judged** and left out of the shares, never counted as
missing it. Each requirement is also a *Needs attention* alert.

Adding a requirement that checks something new (an app, a profile or an
attribute no other requirement checks) reloads that platform's inventory: a
computer refresh then also asks Jamf Pro for installed apps, configuration
profiles or extension attributes, which makes it larger. Renaming one or
changing its sites does not.

### Jamf Setup roles (optional)

For Jamf Setup, or an in-house tool that works the same way, where someone
picks a role on a shared iPad or iPhone and the choice is written to a mobile
device extension attribute. Under **Settings → Device roles**:

- **Show roles** turns the feature on.
- **What you call the tool** is the name used in the menu, on the page and in
  report titles (for example FirstRun or mySite). It defaults to Jamf Setup.
- **Extension attribute that holds the role** is the attribute's name in Jamf
  Pro. The dashboard lists the names for you if the API role has
  `Read Mobile Device Extension Attributes`; without it, type the name.

When it is on you get a page of devices by role (with a by-site table), a card
on the overview, a Role column and filter on the mobile device list, the role
on each device page, and a roles PDF report. The dashboard only reads roles;
it never changes them in Jamf Pro. Turning the feature on or choosing another
attribute re-reads every mobile device from Jamf Pro.

### Reports

The Reports page offers seventeen PDF reports (eighteen with Jamf Setup roles
turned on) in four groups, each as a one-page
Overview or a Detailed version: **Fleet** (executive summary, computers, mobile
devices, tracked apps, sites, hardware inventory), **Security & life cycle**
(compliance, security posture, device life cycle, FileVault, OS upgrade
eligibility),
**People** (device assignments: people with more than one device) and **Over
time** (below). The device assignments report prints names and usernames; the
detailed FileVault report also prints email addresses and is limited to
owners, administrators and auditors.
Disk sizes in the hardware inventory come from the Jamf Pro `STORAGE` inventory
section; if your API role refuses it the report shows storage as not reported.
The list can be searched, a report that cannot be made yet is tagged with the
reason, and the preview shows about how many pages the PDF will run to (an
estimate; the printed count can differ slightly).

### Trends, stale devices and CSV

- **Trends** — one snapshot of the fleet is saved each day in
  `/data/history.json` (400 days are kept) and charted on the overview. The
  **Trends report** (Reports page) prints the same measures as a PDF for the
  last 30 days, 90 days or year; it needs at least two daily snapshots. The
  other reports under **Over time** read the same snapshots: site comparison,
  monthly summary, fleet growth (net change in device counts) and OS adoption.
  OS adoption uses per-version counts that are only recorded from the version
  that introduced it, so its history starts on the day you upgrade.
- **Stale devices** — devices not seen for a set number of days (30 by
  default, changed under Organization & reports) are flagged on the overview
  and can be filtered in both device lists.
- **CSV** — the CSV button on a device list downloads the list as filtered,
  with the columns currently shown.

> 🔐 The client secret is stored in
>    `/data/config.json` (mode 0600) inside the Docker volume. The secret is
>    never sent back to any browser. Access tokens are short-lived and renewed
>    automatically.

### Notifications (optional)

**Settings → Alert delivery** and **Settings → Scheduled reports** (an Owner
changes them). Nothing is sent
until a mail server or a webhook is saved.

The section is a short summary: one line each for Email, Chat channel, Links
and time zone and Alert notices, then the scheduled reports. **Start guided
setup** walks through them in order with directions; each line's **Set up** /
**Change** button opens just that step. Each step saves as you go and any can
be skipped.

How to set it up:

1. **Email** — enter the mail server (SMTP) name, port, security and a From
   address, plus a username and password if the server asks for them, then
   **Save and send a test** to your own address.
   - Microsoft 365: `smtp.office365.com`, port 587, STARTTLS, with a mailbox
     that has "Authenticated SMTP" allowed; or an SMTP relay (connector) with
     the name and port your administrator gives you.
   - Google Workspace: `smtp-relay.gmail.com`, port 587, STARTTLS, once the
     SMTP relay service is on in the Admin console; or `smtp.gmail.com` with a
     mailbox's address and an app password.
   - Your own relay: its name, often port 25, security None, no username.
2. **Chat channel** (optional) — paste the channel's webhook address
   (`https://` only) and pick its format, then **Save and send a test message**.
   - Microsoft Teams: in the channel choose the three dots → Workflows → "Post
     to a channel when a webhook request is received", and copy the address it
     shows. Format: Microsoft Teams (Workflows).
   - Slack: at api.slack.com/apps create an app, turn on Incoming Webhooks,
     "Add New Webhook to Workspace", pick the channel. Format: Slack-compatible.
3. **Links and time zone** — the **Dashboard address** (e.g.
   `https://mdmlens.example.org`) is only used for links in messages; the
   **time zone** (a name such as `America/Chicago`) is the one schedule times
   are in. Inside Docker the server's own is UTC, so set it. The guided setup
   offers the address and time zone of the browser you are using.
4. **Alert notices** — tick email (list who gets it and the time of the daily
   email) and/or the chat channel.
   **Which alerts, and when** (optional) — where alerts go (email and chat,
   email only, chat only, or not sent) and how big a rise is news: a number of
   devices **and** a percent, for every alert, and if you like a different rule
   for some. With "a rise of 5 and 10%", 40 devices becomes news at 45, and 200
   at 220. Smaller rises add up until together they reach it. The default (a
   rise of 1, 0%) reports every rise.
5. **Scheduled reports** — **Add schedule**: report, depth, site, weekly or
   monthly, time, recipients.

What each part does:

- **Alert notices** — a message when a *Needs attention* alert appears or its
  count rises above the highest count already told, for all sites. The chat
  channel (webhook) is told after each refresh and the daily snapshot. Email is
  one summary a day at the time you choose (08:00 unless changed, in the
  notification time zone), sent only when something is new or has risen since
  the last one. A count that falls and comes back (12, 11, 12) is not news: the
  highest count told is kept until the alert clears, or for 7 days, after which
  it comes down to the count of the day. Alerts that are turned off are left
  out. Turning a route on sends one message on it headed "Current state".
- **Scheduled reports** — any PDF report, weekly on a weekday or monthly on a
  day from 1 to 28, emailed as an attachment. **Send now** sends one at once.
  Each schedule shows when it was last sent, when it is next due, and the
  reason if a send failed (a failed send is tried again twice, 15 minutes
  apart). A report that came due while the server was down is sent once if the
  server is back within 24 hours, otherwise skipped. The detailed FileVault
  report contains names and email addresses: it goes to everyone on the list.

What this means for running the server:

- The container must be able to reach the mail server and the webhook host.
  All traffic is from the server; the pages still make no outside requests.
- A mail server or webhook whose certificate comes from your own certificate
  authority needs that authority given to Node: mount the PEM file and set
  `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. Certificates are always verified.
- The settings — including the SMTP password and the webhook address — are in
  `/data/config.json`, and what has been sent (last send per schedule, the
  alert counts already told) is in `/data/notifications.json`. Both are in the
  data volume, so the usual backup covers them. Restoring an **old**
  `notifications.json` can repeat an alert notice once; deleting it makes
  schedules wait for their next time, and each alert notice route sends a
  fresh "Current state" message.

---

## 5 — Using the Dashboard

Everyone signs in first (see "Accounts and sign-in").

The navigation has four sections, then Settings: **Home**, **Devices**,
**Insights** (Tracked apps, Compliance, Roles, Health and Replacement) and
**Reports**.

| Page | What it shows |
|---|---|
| **Home** | Device counts, share on the target OS (overall, and among hardware that can run it), items needing attention, a comparison by site, trends over 30 days to a year, and the OS versions in use; the **Dashboard** button opens the stats dashboard |
| **Dashboard** | Stats tiles chosen by an owner or administrator (see "The stats dashboard and share links"); the only page an executive has |
| **Devices** | Computers and mobile devices, with a switch between them: headline figures that filter the list, every device with search, filters, sortable columns and CSV export, and the charts behind **Show charts**; each device has its own page |
| **Insights** | A card for each Insights page with its headline figure |
| **Tracked apps** | How many devices have each of your chosen apps and how many are on the target version |
| **Compliance** | Devices meeting every compliance requirement, for Macs, iPhone and iPad, or both; each requirement and why devices fail it |
| **Health** | Security updates and time to patch, OS update progress, Jamf Pro tokens and certificates, device MDM profiles (see "The Health page") |
| **Replacement** | Devices due for replacement from Apple release dates and OS support, and why |
| **Roles** | Mobile devices by the role they were given (when the roles feature is on) |
| **Reports** | PDF reports on the fleet, its health and its change over time, each as an overview or in detail |
| **Settings** | A sidebar of sections in five groups: Workspace (Jamf Pro, Organization), Fleet standards (Update targets, Tracked apps, Compliance baseline, Device roles), Alerts and reports (Alert delivery, Scheduled reports), People and security (Accounts, Sign-in security, Activity log), Sharing and API (Shared dashboards, API tokens). Each person sees the sections their role allows |
| **Profile** | Your password, two-step sign-in and your own access history |

The **Site** picker limits every page to one Jamf site. **Refresh** fetches the
inventory from Jamf again; otherwise the cached copy is shown. MDMLens also
refreshes on its own once the copy is older than the interval set under Admin
settings → Organization and reports → **Refresh from Jamf Pro automatically**
(every 4 hours unless changed; 1, 2, 4, 8, 12 or 24 hours, or off). Colour scheme
and text size are in the profile menu.

MDMLens only reads from Jamf Pro. It never changes a device or a setting there.

---

## Accounts and sign-in

Everything is behind sign-in with local accounts: nothing about the fleet is
sent to anyone who hasn't signed in. Accounts have roles, can be limited to
sites, and MDMLens keeps a history of who looked at what.

> Behind a reverse proxy, set `TRUST_PROXY` (see "Behind a reverse proxy"
> below), or every visitor appears to come from the proxy.

### The first owner

On a new install the sign-in page offers first-time setup, and whoever goes
through it creates the first owner. Setup asks for the one-time setup code from
the server's log, or `ADMIN_PASSWORD` if it is set (see section 2); five wrong
tries pause setup from that address for 15 minutes. Once an owner exists, setup
is gone for good.

### Accounts

Accounts are created by owners and administrators — nobody registers
themselves. A new account gets a **temporary password**, shown once to whoever
created it and never stored or logged in readable form; the person must choose
their own at first sign-in (12+ characters; very common passwords, keyboard
runs and their own name are refused), and can do nothing else until they
have. A temporary password that isn't used within 7 days stops working; an
owner or administrator resets it to issue a new one. Usernames can't be changed, and a deleted account's username can't be
used again. Sessions end after 15 minutes without activity (an Owner can choose from 5 minutes to 8 hours under **Settings → Sign-in security**), and always 8 hours after signing in.

### Roles

| | Owner | Administrator | Viewer | Auditor | Executive |
|---|---|---|---|---|---|
| Stats dashboard (counts and percentages only) | all sites | their sites | their sites | all sites | their sites |
| Change the dashboard's layout (for everyone) | yes | yes | no | no | no |
| Devices, device pages, search, trends, reports | all sites | their sites | their sites | all sites | no |
| Can be limited to some sites | no | yes | yes | no | yes |
| Needs attention (alerts): see | yes | yes | no | yes | no |
| Acknowledge / dismiss an alert | yes | yes (their sites) | no | no | no |
| Turn an alert off for everyone | yes | no | no | no | no |
| Detailed FileVault report | yes | yes (their sites) | no | yes | no |
| Jamf connection, display and report settings, tracked apps: read | yes | yes (no secrets) | no | yes (no secrets) | no |
| …change | yes | no | no | no | no |
| Dashboard share links: make, see, revoke | yes | no | no | no | no |
| User accounts: see the list | yes | yes (see below) | no | yes | no |
| …create, change, reset password, delete | yes | yes, not owners or auditors (see below) | no | no | no |
| Everyone's access history: read | yes | yes (their accounts, if site-limited) | no | yes | no |
| …export as CSV | yes | no | no | yes | no |
| Own password, own access history, own two-step sign-in | yes | yes | yes | yes | yes |
| Reset someone's two-step sign-in | yes | yes (as for accounts, see below) | no | no | no |
| Require two-step sign-in for Owners and Administrators | yes | no | no | no | no |

- An **administrator** can never create, change, reset or delete an **owner**
  or an **auditor**, or make anyone (themself included) an owner or an auditor.
  Auditors watch what administrators do, so only an owner manages them.
- An administrator **limited to some sites** sees and manages only accounts
  whose sites are all inside their own, and can't give anyone a site they don't
  have, or "all sites".
- The last active owner can't be deleted, disabled or given another role, and
  nobody can delete or disable their own account.
- An **auditor** can read everything an owner can, and change nothing but
  their own password.
- An **executive** sees the stats dashboard and nothing else: no device, name,
  serial number or person, ever. Every other address answers "no access", and
  each refusal is kept in the access history. Use it for leadership and other
  people who need the fleet's figures but not its devices.

### The stats dashboard and share links

**Dashboard** (in the menu for everyone; the only page an executive has) shows
tiles of fleet statistics: device counts, the share on the patching target,
under management, FileVault, Bootstrap token, not seen recently, tracked apps,
devices to replace, trends over 30 days, 90 days or a year, OS versions and a
By site table. An Owner or Administrator chooses the tiles with **Edit layout**
(add, remove, move, wide or normal, options); there is one layout, and everyone
who views the dashboard sees it. It is kept in `config.json` under `dashboard`.

An Owner can also make a **share link** under Settings → Shared
dashboards: a secret address that shows the dashboard, alone, without signing in —
for a screen on a wall, or to send to someone. Each link has a name, can be
limited to some sites, and stops working after 7, 30, 90 (the default) or 365
days, or never. The full address is shown once, when it is made; MDMLens keeps
only a fingerprint (sha256) of its secret part, in `/data/share-links.json`.
The list shows when each link was last opened and how often; **Revoke** stops a
link at once. Opens are kept in the access history under the link's name (once
an hour per link and address). An address that tries many wrong links is
paused for 15 minutes. Anyone who has a link sees what an executive for its
sites would see — never a device — so treat it like a password, and revoke it
when it is no longer needed.

### The Health page

**Health** (in the menu) shows what keeps Jamf Pro able to manage the fleet:

- **Security updates** — managed Macs, iPhones and iPads that have every
  security update Apple has released for their OS version, those missing one,
  those missing a fix for an **actively exploited** flaw, and those on an OS
  version Apple no longer patches (its newest update is more than 90 days older
  than the newest of any version). Apple TVs are not counted. The list of
  releases comes from SOFA (sofa.macadmins.io), a free feed run by the Mac
  admins community from Apple's security notes and CISA's catalog of exploited
  flaws. MDMLens fetches it every 12 hours from `sofafeed.macadmins.io` over
  https — two plain downloads; nothing about your fleet is sent — and keeps a
  small copy in `/data/apple-security.json`. The device lists have a
  **Security updates**, **Exploited flaws unfixed** and **Update missing for**
  column, and each device page lists the flaws by CVE number.
- **Time to patch** — for each security release of the last six months, how
  many days it took until 90% of managed devices had it, from the daily
  snapshots (so it is measured from the day this version was installed on; a
  release already past 90% then shows "or less"). A device counts once it has
  every update of its OS version released up to that day. Follows the site
  picker; also a dashboard tile.

- **OS updates** — of the managed devices below the patching target whose
  hardware can run it, how many have an update under way, finished but not yet
  in inventory, failed (listed with Jamf Pro's reasons) or never sent, from Jamf
  Pro's managed software update plans. Updates enforced another way (for
  example a configuration profile) count as "No update sent".
- **Jamf Pro tokens and certificates** — the Automated Device Enrollment and
  Volume Purchasing tokens and the built-in certificate authority, with their
  expiry dates. From 30 days ahead they appear in Needs attention (critical from
  7 days), and so in the daily alert email and Slack or Teams notices.
- **Device MDM profiles** — devices whose MDM profile expires within 30 days
  (also in Needs attention, and as a filter and column on the device lists).

New alerts in Needs attention from the same data: devices missing a fix for an
actively exploited flaw (critical, listed first), devices on an OS Apple no
longer patches, Macs with System Integrity Protection (critical), the firewall
or Gatekeeper off, and devices low on space (under 20 GB free on a Mac, 5 GB on
an iPhone or iPad, where an OS update may not fit). The settings count only
Macs that report them; the Jamf Pro API role already reads them.

**Where the alerts are.** Home shows how many are critical and how many are
warnings, and the three most urgent; **See all** opens **Needs attention**, a
page of its own under Home in the menu, with the number of open alerts not yet
acknowledged beside it. Its tiles (Security, Compliance, Management, Apps and
storage, Jamf Pro, and Jamf webhooks when messages failed) narrow the list to
one area; Open, Critical, Warnings, Acknowledged and Dismissed or off pick
which alerts. Each alert keeps its menu: acknowledge, dismiss, turn off.

**Leaving out devices not seen for a while.** Settings › Organization ›
**Needs attention counts devices seen in the last … days** (empty: every
device). With 30, a device whose last check-in or inventory update is 30 or
more days old is left out of every Needs attention alert, the notices and the
daily email about them, and `/api/read/alerts`; devices with no date are still
counted. Home says "Counting devices seen in the last 30 days" under the
heading, and each alert opens its list limited the same way (`?seen=30`), with
**Show every device** to see the rest. The "not seen in N+ days" alerts then
count only devices that went quiet within that window, so with a limit at or
below the stale setting they stay at zero.

All of it is read again with every refresh.

### API tokens (read-only access for other tools)

An Owner can make a token under Settings → **API tokens**, for a tool such
as Power BI, Grafana or a script. A token reads, and can never change anything:

```bash
curl -H "Authorization: Bearer mdml_…" https://mdmlens.example.org/api/read/summary
```

| Address | What it answers | Scope |
|---|---|---|
| `/api/read/summary?site=<id>` | The stats dashboard's figures (counts, shares, by site) | Statistics |
| `/api/read/history?days=90` | One row of counts per day and site | Statistics |
| `/api/read/alerts` | Needs attention: id, count, level, title | Statistics |
| `/api/read/computers` | Every computer (no email addresses) | Statistics and device lists |
| `/api/read/mobile-devices` | Every mobile device | Statistics and device lists |

Each token has a name, a scope (**statistics only**, never a device; or
**statistics and device lists**), can be limited to some sites, and stops
working after 30, 90 or 365 days (the default), or never. The token is shown
once, when it is made; MDMLens keeps only its sha256 in `/data/api-tokens.json`.
The list shows when each was last used; **Revoke** stops it at once. Uses are
kept in the access history (once an hour per token), and an address that tries
many wrong tokens is paused for 15 minutes, as with share links.

### Two-step sign-in

Anyone can add a second step to their own sign-in: after the password, a
6-digit code from an authenticator app on their phone (Google Authenticator,
Microsoft Authenticator, the Passwords app on an iPhone, 1Password and others).

- **Turning it on** is done by the person, on their **Profile** page. MDMLens
  shows a QR code to scan with the app, the same setup key to type by hand (and
  a link that opens the app when the page is read on the phone itself), then asks for a
  code from the app to prove the key arrived. Only then is it on.
- **Recovery codes:** ten are shown once, straight after. Each signs in once
  when the phone is not at hand. New ones can be made on the Profile page; that
  and turning two-step sign-in off both ask for the password.
- **Requiring it:** an Owner can tick **Require two-step sign-in for Owners
  and Administrators** under Settings → Sign-in security (off by default). Nobody is signed
  out. Each Owner and Administrator who has not set it up, the Owner who ticked
  the box included, is taken through setting it up at their next sign-in and
  can do nothing else until it is done. While it is required they cannot turn
  it off.
- **Lost or new phone:** an Owner, or an Administrator who may manage the
  account, opens it under **User accounts → Edit** and chooses **Reset
  two-step sign-in**. The password alone then signs in until the person sets it
  up again. The user list shows who has it on.
- A wrong code counts toward the same pauses as a wrong password (below), and
  a code cannot be used twice.

The setup key is kept in `/data/users.json` (readable only by the server's
user, like the Jamf client secret in `config.json`); recovery codes are kept
only as hashes, like passwords. Neither is ever written to the access history
or the log. The clock on the server must be right to within about half a
minute, as codes depend on the time.

### Site limits

An administrator, viewer or executive account is for **all sites** or for a list of them
("no site" — devices not assigned to a site — counts as one). A limited
account only ever receives its own sites: device lists and pages, the site
list, trends, alerts and reports. "All sites" in a report then means all of
*their* sites, and a device elsewhere is simply "not found".

### Access history

Kept in `/data/access-log.jsonl` for 400 days: sign-ins, failed sign-ins (with
the account's username; a name that isn't an account is not kept, as it is
often a password typed into the wrong box), sign-outs, lists and device pages viewed, reports
and CSV files downloaded, every change to settings, alerts and accounts
(two-step sign-in turned on, turned off or reset, and sign-ins with a recovery
code among them), and everything that was refused. Owners, administrators and auditors can read all
of it (`GET /api/admin/access-history`); owners and auditors can also export
it (`?format=csv`). An administrator limited to some sites sees only the
entries of the accounts in their care (the ones in their user list) and their
own. In the app it is **Settings → Activity log**. Everyone can read their own
(`GET /api/me/access-history`). Entries can't be edited or deleted from the
dashboard.

Failed sign-ins pause further attempts for 15 minutes:

- 5 for one username from one address. Signing in successfully clears it.
- 20 from one address, whatever the usernames. Signing in successfully does
  not clear it.
- 10 for one username from anywhere. A browser that has signed in to that
  account before (it keeps a signed cookie for 90 days) is not held by this
  one, so someone guessing at a username can't lock its owner out of their
  usual browser.

Wrong two-step codes count as failed sign-ins, and after 5 wrong codes the
password has to be entered again. Resetting an account's password lifts the
pause on that username.

### Behind a reverse proxy

When the dashboard is reached through a reverse proxy (Traefik, nginx, …), set
`TRUST_PROXY` to the address the proxy's connections arrive from **as the
container sees it**. IP addresses or CIDR ranges only, comma-separated; a host
name stops the server at start-up.

- Proxy on another machine: that machine's address, e.g. `10.0.0.5`.
- Proxy on the same host, proxying to the published port: connections arrive
  from the Docker network's gateway, e.g. `172.18.0.1`; `172.16.0.0/12` covers
  Docker's usual networks.
- Proxy in a container on a Docker network (e.g. Traefik): that network's CIDR,
  e.g. `172.18.0.0/16`, since container addresses change.

Without it every visitor appears to come from the proxy: the access history
shows the proxy's address for everyone, and five wrong passwords from anyone
pause sign-in for everyone. If proxy headers arrive while `TRUST_PROXY` is
unset, the server log says so once. Only the addresses you name are believed,
so someone who reaches the port directly cannot fake theirs.

Docker publishes the port on every interface, and a plain `ufw deny` does not
work for published container ports. With the proxy on the same host, publish
the port on loopback only: `"127.0.0.1:${MDMLENS_PORT:-3000}:3000"` in the
compose file's `ports:`. With the proxy elsewhere, add a `DOCKER-USER` firewall
rule. A source checkout has `deploy/restrict-port.sh <proxy-address>`, which sets
that rule up (`status` and `remove` too); see the README's "Build on the host".

### Receiving Jamf webhooks through Cloudflare

Jamf Cloud delivers webhooks from the internet. When MDMLens is not reachable
from outside your network, a **Cloudflare Tunnel** lets them in without opening a
port: a small connector on the MDMLens host dials out to Cloudflare, and
Cloudflare forwards one hostname and one path to it. Everything else is refused
at Cloudflare and never reaches your network.

You need a domain on Cloudflare (the free plan is enough). The examples use
`hooks.example.org`.

**1. Make the tunnel.** In Cloudflare: Zero Trust › Networks › Tunnels › Create a
tunnel › Cloudflared. Name it `mdmlens`. On the install page, copy only the long
token after `--token`; don't run Cloudflare's install command.

**2. Start the connector** on the MDMLens host:

```bash
cd ~/mdmlens
sudo bash deploy/cloudflared.sh setup     # paste the token when asked; it is saved root-only
sudo bash deploy/cloudflared.sh status
```

The tunnel then shows as Healthy in Cloudflare. It needs outbound port 7844
(TCP and UDP) to Cloudflare. Nothing is published yet.

**Already run a tunnel on another server?** Use it instead of steps 1 and 2: add
the route below to that tunnel, with the service pointing at MDMLens over your
network (e.g. `http://10.0.0.5:3000`) instead of `127.0.0.1`. Two things to check:

- The connector's server must be allowed through the port guard. `restrict-port.sh`
  lets one address or range reach port 3000, so either route through your reverse
  proxy (already allowed; the service is then its address) or allow a range that
  covers both (`sudo bash deploy/restrict-port.sh 10.0.0.0/24`). If the tunnel has
  several connectors (replicas), each one's server must be allowed.
- Without the reverse proxy, the webhook crosses your network over plain HTTP.
  It carries the Jamf key, so prefer the proxy (HTTPS) unless the two servers
  share a trusted network segment.

For a tunnel managed in the dashboard, add the route under the tunnel's
Public hostnames. For one managed with a `config.yml`, add an ingress rule above
the catch-all, then `cloudflared tunnel route dns <tunnel> hooks.example.org`:

```yaml
ingress:
  - hostname: hooks.example.org
    path: ^/in/jamf$
    service: http://10.0.0.5:3000
  # … your existing rules …
  - service: http_status:404
```

**3. Publish only the webhook path**, once your MDMLens version receives webhooks.
In the tunnel, add a public hostname (also called a published application route):

| Field | Value |
|---|---|
| Subdomain, domain | `hooks`, `example.org` |
| Path | `^/in/jamf$` |
| Service | `HTTP`, `127.0.0.1:3000` |

Requests for any other path on that hostname get a 404 from Cloudflare.

**4. Let only Jamf Cloud call it.** Security › WAF › Custom rules › Create rule,
action **Block**, with this expression (Edit expression). The addresses are
Jamf Cloud's outbound addresses for the US (`jamf_pro_cloud`, `us-all-regions`
in Jamf's list, https://engineering.jamf.com/tc-docs-public-ip-lists/public-ips.json);
use your region's if your Jamf Pro is hosted elsewhere:

```
(http.host eq "hooks.example.org" and (
  not ip.src in {140.150.102.9 140.150.102.10 140.150.102.11 140.150.102.15 140.150.102.16 140.150.102.17 140.150.103.3 140.150.103.4 140.150.103.5 140.150.103.6 140.150.103.7 140.150.103.8}
  or http.request.uri.path ne "/in/jamf"
  or http.request.method ne "POST"))
```

Jamf can change these addresses. MDMLens checks its copy of the list every day
and warns on the Jamf webhooks page when the rule no longer matches it.

**5. Don't let Cloudflare challenge Jamf.** Jamf Pro can't solve a challenge. Under
Rules › Configuration Rules, add a rule for `hooks.example.org` that turns
Browser Integrity Check off and sets Security Level to Essentially Off. If Bot
Fight Mode is on for the domain, watch Security › Events after the first
webhook: a challenged webhook shows there, and never in MDMLens.

**6. Tell MDMLens who the proxy is, then add the webhooks in Jamf Pro.** The
**encryption key** (above) should be set up first: destinations other than email
can't be saved without it.

- MDMLens reads the caller's address from Cloudflare's `CF-Connecting-IP` header,
  but only when the request comes straight from an address in `TRUST_PROXY`.
  Through your reverse proxy that is the proxy's address, which `TRUST_PROXY`
  should already name; through your own connector on the MDMLens host, add
  `127.0.0.1`. Without it, every webhook seems to come from the proxy and the
  address check below can't tell Jamf Cloud from anyone else.
- In MDMLens, Settings › Jamf webhooks: **Turn on**, enter the **Public address**
  (`https://hooks.example.org`, only used to show the full URL), and **Make a
  key**. The key is shown once; MDMLens keeps only a hash of it. Making a new key
  keeps the old one working for a day, so each webhook in Jamf Pro can be changed
  over. (`RELAY=on` in the environment turns receiving on instead, and the page
  then can't turn it off.)
- MDMLens also checks the caller against its own copy of Jamf Cloud's addresses
  (fetched daily): **warn** (the default) notes a stranger on the event,
  **enforce** refuses it, **off** skips the check. Cloudflare's rule in step 4 is
  the real fence; this one catches a rule that was changed or removed.
- In Jamf Pro: Settings › Global › Webhooks › New, for each event you want:
  Webhook URL `https://hooks.example.org/in/jamf`, Authentication Type **Header
  Authentication** with `{"X-MDMLens-Key": "<the key>"}`, Content Type **JSON**.

**Check it** from a computer outside your network:
`curl -i https://hooks.example.org/` and `curl -i -X POST https://hooks.example.org/in/jamf`
should both answer 403 (blocked by your rule). The first real event from Jamf
Pro appears in Settings › Event log.

### Sending Jamf events on: routes and destinations

Receiving only stores events (Settings › Event log). To send them anywhere, add
**destinations** (where messages go) and **routes** (which events, what the
message says, which destinations). Both are in Settings › Webhooks and alerts.
Only the Owner can change them; Administrators and Auditors can read them, and
see only the events of their own sites in the Event log.

**Before you start**

- The **encryption key** must be set up (webhook addresses and tokens are saved
  encrypted, bound to their destination).
- **Settings › Alert delivery › Dashboard address** gives every message its
  "Open in MDMLens" link; the **time zone** there is used for times in messages.
- Email destinations use the mail server set up in Alert delivery.

**Destinations** (Settings › Destinations › Add destination). After adding one,
press **Send test**.

| Kind | What to enter | Where to get it |
|---|---|---|
| Email | Addresses, comma-separated | Uses the SMTP server in Alert delivery |
| Slack | Webhook address (`https://hooks.slack.com/services/…`) | Slack: Apps › Incoming Webhooks › Add to Slack › pick the channel. Any Slack-compatible webhook works (Mattermost, Rocket.Chat) |
| Microsoft Teams | Workflows webhook address | Teams: the channel's ⋯ › Workflows › "Send webhook alerts to a channel" (the old Office 365 connectors are retired) |
| Discord | Webhook address (`https://discord.com/api/webhooks/…`) | Channel settings › Integrations › Webhooks › New Webhook › Copy URL |
| ntfy | Server, topic, access token (if the topic is protected) | Your ntfy server; see below |
| Pushover | Application API token, user or group key, devices (optional) | pushover.net › Your Applications › Create an Application; the user key is on your dashboard |
| PagerDuty | Integration key, region (US or EU) | The service › Integrations › Add › Events API v2. High importance is severity critical, normal is warning; one incident per event |
| HTTP | Address, optional header name and value, optional JSON body | Any service that takes a JSON POST: `{ title, body, importance, links, event }`, or your own body (below) |

**A destination on your own network** (a self-hosted ntfy, an internal help
desk): MDMLens refuses to send to the server itself or the local network, so a
setting can't be used to reach services inside it. List the host under
Settings › Destinations › **Destinations on your network** (for example
`ntfy.lan` or `10.0.0.20`). Plain `http://` is accepted only for listed hosts.

**ntfy, self-hosted**

1. On your ntfy server, protect the topic and make a token for MDMLens:
   `ntfy user add mdmlens`, `ntfy access mdmlens mdm-oncall write-only`,
   `ntfy token add mdmlens` (copy the `tk_…` token).
2. In MDMLens add an ntfy destination: server `https://ntfy.example.org` (or the
   internal address), topic `mdm-oncall`, the token. List the host under
   Destinations on your network if it is internal. Send a test.
3. On each phone, in the ntfy app, add the server and subscribe to the topic
   (with a reader account if the topic is protected).
4. iPhones: the ntfy app is woken through ntfy.sh's push service (set
   `upstream-base-url: "https://ntfy.sh"` on your server) and then fetches the
   message from your server, so the phone must be able to reach your server, on
   your network or through a VPN. Away from both, the phone gets nothing.

High-importance messages ring on ntfy (priority 4) and Pushover (priority 1), add
`@here` in Slack (can be turned off per destination), show the title in red in
Teams and open a critical incident in PagerDuty.

**Your own JSON body (HTTP).** Leave it empty for the standard body. Otherwise
write it in Liquid with `title`, `body`, `importance`, `links`, `event` and `org`;
put text in with the `json` filter so it is quoted, for example
`{"text": {{ title | json }}, "priority": {{ importance | json }}, "serial": {{ event.serial | json }}}`.
It is tried on a sample message when saved, and refused if it isn't valid JSON.

**Routes** (Settings › Routes › New route):

1. **When**: one or more event types (or every event), and conditions: the
   result (success or failure), the device's site, kind or compliance as MDMLens
   knows them, the device name or serial number, policy ID, smart group name,
   patch title, command, or whether it came from a Jamf Cloud address. "All" or
   "any" of them. The count of matching events in the last 7 days updates as you
   edit.
2. **Message**: a title and a body in [Liquid](https://liquidjs.com). Leave both
   empty for the standard message. The preview uses the latest matching event
   and shows it as each of the route's destinations would (Slack, Teams and email
   as examples until you pick some), with notes on what differs there: @here,
   Teams' red outline, phones showing only the first lines, PagerDuty keeping the
   message in the incident's details, or a message too long for Discord or
   Pushover. The Slack and Teams layout card shows only when the route sends to
   one of them.

   **A destination's own version.** Every destination gets the shared message
   unless you press **Change just for …** on its preview: it then gets its own
   title, message, fields and (for Slack or Teams) its own layout or JSON code,
   starting as a copy of the shared one. **Editing** switches between the shared
   message and each own version. Changes to the shared message no longer reach
   it; **Copy the shared message into it** starts it again from the shared one,
   and **Use the shared message again** deletes it. An own version is dropped
   when the route stops sending to that destination. Send a test sends each
   destination its own version.

   **The editor's layout.** Wider than a phone, a route opens on a page of its
   own: no app menu or Settings menu, a bar at the top with **← Routes**, the
   steps (When, Message, Send to), Send a test, Pause and Save. A saved route
   opens on its message, with When and Send to folded into one-line summaries
   above it; **Edit** opens either one. Elsewhere in Settings on a desktop the
   app menu shrinks to icons; **›** at the foot of the icons brings back the
   full menu, and **Icons only in Settings** puts it back. The choice is
   remembered in the browser.
   Fields: `event.label`, `event.time`, `device.name`, `device.site`,
   `device.model`, `device.os`, `device.compliance`, `device.link`,
   `device.jamf_link`, `policy.id`, `group.name`, `patch.title` and more (Insert a
   field); everything Jamf Pro sent is under `jamf`, e.g. `{{ jamf.event.policyId }}`.
   Times: `{{ event.time | date: "%b %-d, %-I:%M %p" }}`.

   **Formatting** in the body: `**bold**` (or Slack's `*bold*`), `_italic_` and
   `[words](https://…)` (or Slack's `<https://…|words>`); the **B**, **I** and
   **Link** buttons (⌘B, ⌘I, ⌘K) write them for you. It is written once and each
   app gets its own form: Slack mrkdwn, Markdown for Teams and Discord, HTML for
   email and Pushover, and the words alone for ntfy, PagerDuty and HTTP. Values
   filled in from the event are never read as formatting (a serial such as
   `C02_X_Y` stays as it is); write `\*` or `\_` for a literal star or
   underscore. The title is plain text.

   **Slack and Teams** get a richer layout, made one of two ways:
   - **Builder** (the default): the title in bold, the message (without
     the site/model and time lines when it is the standard one), the **fields**
     you pick as label–value pairs (at most 10; empty ones are left out), the
     links as **buttons** (or a line of links) and a **footer** with the time and
     event ID. High importance adds `@here` in Slack and a red outline in Teams.
   - **Code**: the JSON itself, in Liquid: a Slack `blocks` list (or
     `{ "blocks": …, "text": … }`) and a Teams Adaptive Card. Leave one empty to
     use the builder for it; **Start from the builder** fills in the builder's
     layout as code. Besides the fields above: `title`, `text` (the message,
     without formatting), `text_slack` and `text_teams` (the message formatted
     for each),
     `facts` (the fields picked, each `label` and `value`), `footer`, `links`
     (`title`, `url`), `importance` and `mention` (Slack's @here applies). A
     collected message has `collected` (true), `count` and `events` (each with
     `title`, `text`, `facts`, `links`, `event` and `device`). Put values in with
     `{{ title | json }}`, or inside a string with `json_text`;
     `slack_escape` escapes `& < >` for Slack's mrkdwn, e.g.
     `"text": "*{{ device.name | slack_escape | json_text }}* failed"`.
     The code is checked against a sample event and a sample collected message
     when saved (valid JSON, Slack's limits: 50 blocks, 150-character headers,
     3,000-character sections, 10 fields, 75-character buttons). If it still
     fails when sending, the builder's layout goes instead, with a line saying
     why. Design in [Block Kit Builder](https://app.slack.com/block-kit-builder)
     or the [Adaptive Cards Designer](https://adaptivecards.io/designer/), then
     paste and swap in fields.

   The preview shows Slack, Teams and the plain message (email, ntfy, Pushover,
   Discord), with the JSON sent. It is close to what each app shows, not exact;
   **Send a test** is the real thing. Slack link buttons on an incoming webhook
   may show a small warning icon after a click (Slack expects an app to answer
   it); the link still opens. Untick **Links as buttons** to avoid it.
3. **Send to**: the destinations, the importance, and:
   - **At most** N messages per M minutes, per device or for the whole route (so
     a policy failing in a loop sends once).
   - **Quiet hours**, e.g. 22:00 to 07:00 in the time zone of Alert delivery:
     normal messages wait until the end; high-importance ones go at once.
   - **Collect into one message** every N minutes: the first match starts the
     clock, and everything that matches until then goes as one message, one line
     per event, with a link to the event log.

"Every Jamf event" is every webhook from Jamf Pro. **MDMLens alerts** (the
Needs attention list) are an event of their own, "MDMLens alert": a route for it
gets one event each time an alert appears or rises past its bar (Alert
delivery's rules for how big a rise is news, and its turned-off alerts, apply).
Conditions pick alerts by name, or only new ones. What is open when the first
such route is made is taken as the starting point and not sent. Alert delivery's
own email and chat notices carry on as before; use one or the other per channel.

Every route that matches an event sends its own message. An event no route
matches is kept in the Event log and sent nowhere.

**When a message can't be sent.** No answer, a 408, 429 or 5xx is tried again
after 1, 5, 15, 60 and 240 minutes (a `Retry-After` is honoured); anything else
(a 404 for a deleted webhook, a refused address) stops at once. Failed messages
show in the Event log under **Problems**, on the destination, and on Home under
Needs attention; **Send again** on the event or the message queues it again.
**Export CSV** on the Event log downloads what the filters show (up to 10,000
events); the download is noted in the access history.
**Pause** on a destination holds its messages until it is turned back on.

**What is kept.** Check-ins, inventory and push events 3 days; every other event
30 days, with the messages sent for it. Each device page shows its recent events.

### Locked out

- **Forgot a password:** an owner or administrator resets it (User accounts →
  Edit → Reset password) and passes on the temporary password.
- **Forgot the only owner's password:** start accounts over. Stop the server,
  move `/data/users.json` and `/data/sessions.json` aside, and start it again:
  the sign-in page offers first-time setup, which asks for the new setup code
  from the log (or `ADMIN_PASSWORD` if set), and the other accounts are
  then made again. Settings and the access history are kept. Starting over this
  way also clears two-step sign-in.
- **An Owner lost their phone and their recovery codes:** another Owner can
  reset it (User accounts → Edit). With no other Owner, start the server once
  with `TWO_STEP_RESET=<username>`: two-step sign-in is removed from that
  account alone, the password then signs in, and the change is noted in the
  access history. Take the setting out again afterwards.
- **"The account file could not be read":** `users.json` was damaged and has
  been set aside as `users.json.corrupt-<time>`. First-time setup stays switched
  off while that copy is there, so that a damaged file can't hand the dashboard
  to whoever arrives first. Restore `users.json` from your backup, or remove
  the `.corrupt-` copy to start again, then restart.

---

## 6 — Troubleshooting

### "Jamf Pro's certificate could not be verified" when saving
- Your Jamf Pro server's certificate is self-signed, expired or issued for a
  different name. For a self-signed on-premise server, tick **Allow a
  self-signed certificate** in the Jamf Pro connection settings and save again.

### "Jamf rejected the API client credentials" when saving
- Check the Client ID/secret, and that the API client is **enabled** in Jamf Pro
- Make sure the Jamf Pro URL is correct (include `https://`)
- Test from the host: `curl -I https://yourorg.jamfcloud.com`
- Check firewall/VPN — you must be on a network that can reach Jamf Pro

### Can't sign in, or the page says it needs a secure connection
- You are on plain `http://` from another computer. Use the reverse proxy's
  `https://` address, or an SSH tunnel to `http://localhost:3000` (section 1).

### Setup asks for a setup code
- It is in the server log: `docker compose logs mdmlens | grep -i "setup code"`.
  If `ADMIN_PASSWORD` is set, use that instead.

### OS version shows "Unknown"
- MDMLens needs Jamf Pro 10.49 or newer. Computers come from
  `/api/v1/computers-inventory`; mobile devices from
  `/api/v2/mobile-devices/detail`, checked against the Classic API (see
  "Large fleets are slow to load"). If Jamf Pro is new enough, update the
  device's inventory in Jamf, then **Refresh**.

### Model shows a raw identifier (e.g., `MacBookPro18,3`)
- This can happen if the inventory record hasn't synced. Force an inventory
  update via Jamf Remote or policy, then refresh the dashboard.

### Large fleets are slow to load
- Pagination fetches 500 records/page. 5,000 devices = 10 requests.
- Mobile devices are read in pages from the Jamf Pro API
  (`/api/v2/mobile-devices/detail`). Each refresh also reads five of them from
  the Classic API and compares; if anything differs, that refresh falls back to
  the Classic API, one request per device (much slower on a large fleet). Admin
  settings → Jamf Pro connection says which way the last refresh went, the
  server log says why, and an Owner can open `/api/debug/mobile-detail` to see
  one record both ways.
- While a refresh runs, the page header shows how far it has got.

### Token expired / data stops loading
- The server renews the access token before it expires and again on any 401.
- If it still fails, the client secret may have been rotated in Jamf — an owner
  enters the new one under **Settings → Jamf Pro**.

### Forgot a password
- See "Locked out" under "Accounts and sign-in".

---

## Project Structure

```
mdmlens/
├── server.js            ← Express server: Jamf access, caching, API, reports
├── lib/                 ← accounts, two-step sign-in, access history, notifications, share links, API tokens, mobile records
│   └── relay/           ← Jamf webhooks: intake, store (relay.db), routes, templates, destinations, sending
├── public/
│   ├── v2/              ← the page, served at / (see public/v2/README.md)
│   ├── shared/          ← fleet.js (every calculation) and the Apple product table
│   └── brand/           ← logos
├── report_download/     ← builds and prints the PDF reports
├── test/                ← `npm test`
├── dist/                ← compose file and installer published with each release
├── deploy/              ← optional build-on-host deploy workflow (advanced)
└── Dockerfile
```

---

## Security Notes

- Run directly with Node, the server listens on `127.0.0.1` only. The Docker
  image listens on all interfaces so the published port works: put it behind a
  reverse proxy with TLS, and limit the port to that proxy (see "Behind a
  reverse proxy").
- Every response carries security headers: a content-security policy that only
  allows scripts, styles and data from the dashboard itself, plus headers that
  stop other sites framing it. Changes are accepted only from the dashboard's
  own pages (browsers say where a request comes from), and errors never show
  the server's internals.
- The Docker image starts the server as the unprivileged `node` user (the
  container starts as root only to hand `/data` to that user).
- PDF reports are printed by headless Chromium with JavaScript off and no
  network access: the report's fonts are inside it, and every request but the
  report itself is refused. `Strict-Transport-Security` is left to the
  reverse proxy that holds the certificate.
- The shared Jamf API client secret is stored server-side only, in
  `/data/config.json` (0600). Viewers never receive it.
- Sign-in uses an HttpOnly, SameSite=Strict, Secure cookie (sessions end after
  15 minutes without activity, or 8 hours); passwords are stored scrypt-hashed
  (N=2^15, r=8, p=3; older hashes are upgraded at the next sign-in) in
  `/data/users.json` (0600) and session tokens only
  as hashes in `/data/sessions.json`. Wrong passwords pause sign-in (see
  "Access history").
- Every route under `/api` is closed by default. Only the sign-in screens,
  `/api/status`, the share-link routes (with a valid link) and `/api/read/*`
  (with a valid API token) answer without a signed-in account.
- Jamf Pro's TLS certificate is verified on every request. An on-premise Jamf
  Pro server with a self-signed certificate needs **Allow a self-signed
  certificate** ticked in the Jamf Pro connection settings (or
  `JAMF_ALLOW_SELF_SIGNED=true` for the whole server); MDMLens then cannot tell
  that server from an impostor, so leave it off for Jamf Cloud. A connection
  saved by an older version is checked like any other; if its certificate
  can't be verified, the server log says so and an owner has to allow it.
  Jamf Pro must be reached over `https://` (the client secret is sent to it).
- The Jamf access token is invalidated when an owner changes or removes the
  credentials.
- Notifications: the SMTP password and the webhook address are stored like the
  client secret (`/data/config.json`, 0600) and never sent back to a browser.
  The server only connects out to the mail server and the webhook that were
  saved. A webhook must be `https://` and on the internet: an address on this
  server or your local network is refused (set `WEBHOOK_ALLOW_PRIVATE=true` for
  a receiver inside your network). Emails and webhook messages leave
  your network's control: a scheduled report goes to whoever is on its list.
