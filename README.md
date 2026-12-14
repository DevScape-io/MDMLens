<p align="center">
  <img src="public/brand/mdmlens-logo-readme.svg" alt="MDMLens" width="360">
</p>

<p align="center">
  A read-only fleet dashboard and PDF reporting tool for Jamf Pro.
</p>

---

## Contents

1. [Overview](#overview)
2. [Features](#features)
3. [Requirements](#requirements)
4. [Installation](#installation)
5. [First run](#first-run)
6. [Connecting Jamf Pro](#connecting-jamf-pro)
7. [Configuration](#configuration)
   - [Environment variables](#environment-variables)
   - [Settings](#settings)
   - [Data files](#data-files)
8. [Using MDMLens](#using-mdmlens)
9. [Accounts, roles and access](#accounts-roles-and-access)
10. [Reports](#reports)
11. [Notifications](#notifications)
12. [Security](#security)
13. [Running behind a reverse proxy](#running-behind-a-reverse-proxy)
14. [Updating, backup and restore](#updating-backup-and-restore)
15. [Troubleshooting](#troubleshooting)
16. [Development](#development)
17. [Licence](#licence)

[SETUP.md](SETUP.md) has every option in full. This README is the guided tour.

---

## Overview

MDMLens shows how well patched, managed and encrypted your Macs, iPads,
iPhones and Apple TVs are, by site and over time. It turns the same numbers
into PDF reports you can download, schedule or email.

**MDMLens only reads from Jamf Pro.** It never changes a device, a record or a
setting there.

### How it works

```
 Browser ──HTTPS──▶ Reverse proxy ──▶ MDMLens (Docker, port 3000) ──HTTPS──▶ Jamf Pro API
   (signed-in                           │  server.js     Express API       (one read-only
    account)                            │  public/v2/    the page           OAuth client)
                                        │  report_download/  PDF printing
                                        ▼
                                   /data volume
                     settings, accounts, device cache, daily history
```

- One **read-only Jamf Pro API client** is set up once by an owner and shared
  by the server. People never see its credentials. They sign in with their own
  MDMLens account.
- The server **caches** the inventory and serves every page from that copy.
  It refreshes on a schedule (every 4 hours by default) or when someone
  presses **Refresh**.
- One snapshot of the fleet is kept **each day** for trends and the "over time"
  reports.
- The page and the PDF reports use the same calculation code
  (`public/shared/fleet.js`), so their figures always agree.

[↑ Back to contents](#contents)

---

## Features

| Area | What you get |
|---|---|
| **Overview** | Device counts, share on your target OS (overall and among hardware that can run it), the most urgent *Needs attention* alerts, a comparison by site, trends over 30 days to a year, OS versions in use |
| **Needs attention** | Every alert on a page of its own, with a count beside it in the menu: a tile per area (Security, Compliance, Management, Apps and storage, Jamf Pro), open, critical, warnings, acknowledged or dismissed, and each alert's actions |
| **Security updates** | Which devices are missing an Apple security update, and the actively exploited flaws those updates fix, from the community feed [SOFA](https://sofa.macadmins.io). Devices on an OS Apple no longer patches. How many days each security release took to reach 90% of devices, by site |
| **Mac security settings** | Firewall, System Integrity Protection, Gatekeeper, XProtect version and Recovery Lock across the fleet, with alerts and list filters |
| **Stats dashboard** | A tile layout of fleet figures with no device names. Fit for leadership, a wall screen or a share link |
| **Device lists** | Computers and mobile devices with search, filters, sortable columns, a column chooser and CSV export. Each device has its own page |
| **Device search** | Search the whole fleet from anywhere (the **Search** button, or press `/`) |
| **Patching policy** | Choose what counts as up to date: newest major version, newest or the one before (N-1), or a minimum version, set separately for macOS and for iOS/iPadOS/tvOS |
| **Tracked apps** | Follow iPhone, iPad and Mac apps and their target versions, per site |
| **Compliance** | Required apps (installed, or installed and running), configuration profiles and extension attribute values, per site, for Macs and for iPhone and iPad, apart or together |
| **Health** | Security updates and time to patch, OS update progress from Jamf's managed software updates, and warnings before enrollment and Volume Purchasing tokens, the built-in CA and device MDM profiles expire |
| **Replacement planning** | Devices due for replacement from Apple release dates and OS support |
| **Jamf Setup roles** | Optional: mobile devices by the role picked on them, read from an extension attribute |
| **PDF reports** | Seventeen reports, each as a one-page overview or in detail |
| **Notifications** | Scheduled report emails, plus alert notices by daily email and/or instantly to Teams or Slack, with a choice per alert of where it goes and how big a rise is news |
| **Accounts** | Local accounts, five roles, per-site limits, two-step sign-in, a full access history |
| **API tokens** | Read-only access for Power BI, Grafana or scripts: statistics, trends and alerts, optionally the device lists |
| **Accessibility** | Six colour schemes (including colour-blind-safe and high contrast), two text sizes, desktop/tablet/phone layouts |

[↑ Back to contents](#contents)

---

## Requirements

| Requirement | Notes |
|---|---|
| A host with **Docker** and the Compose plugin | Linux or macOS. On Windows, Docker Desktop with WSL, or the [by-hand](#by-hand-with-docker-compose) steps. The image (amd64 and arm64) includes everything else, including the headless browser that prints PDFs |
| **Jamf Pro** 10.49 or newer | Jamf Cloud or on-premise. 10.49 added the API roles and clients MDMLens signs in with |
| A **Jamf Pro API client** | Read-only. See [Connecting Jamf Pro](#connecting-jamf-pro) |
| **Network access** | The host must reach your Jamf Pro server, plus your mail server and webhook host if you use notifications, and `sofafeed.macadmins.io` (https) for the Apple security feed |
| A **reverse proxy with TLS** (recommended) | Traefik, nginx, Caddy and others. See [Running behind a reverse proxy](#running-behind-a-reverse-proxy) |

[↑ Back to contents](#contents)

---

## Installation

> **Sign-in needs https or localhost.** The sign-in cookie is always marked
> `Secure`, so browsers keep it only over `https://` or on `http://localhost`.
> On plain `http://<server-address>:3000` from another computer you can't sign
> in. Until your reverse proxy is in place, reach the server through an SSH
> tunnel from your own computer:
>
> ```bash
> ssh -L 3000:localhost:3000 you@your-server
> ```
>
> then open `http://localhost:3000` in your browser.

### Quick install

```bash
curl -fsSL https://github.com/DevScape-io/MDMLens/releases/latest/download/install.sh | bash
```

This downloads the compose file and starts the published image
(`ghcr.io/devscape-io/mdmlens`). At the end it prints the command that shows the
one-time **setup code** (see [First run](#first-run)). Options go in front of
`bash`, for example `MDMLENS_PORT=8080 bash`:

| Variable | Default | Meaning |
|---|---|---|
| `MDMLENS_DIR` | `~/mdmlens` | Where the compose file is kept |
| `MDMLENS_PORT` | `3000` | Port the dashboard is published on |
| `MDMLENS_VERSION` | `latest` | Image tag to run, e.g. `1.0.0`. It pins only the image: the compose file always comes from the latest release |

Running the installer again keeps an existing `docker-compose.yml` (it prints a
note instead of overwriting it), so your `environment:` changes are safe.

### By hand with Docker Compose

1. Download `docker-compose.yml` from the
   [latest release](https://github.com/DevScape-io/MDMLens/releases/latest).
2. Optional: set `ADMIN_PASSWORD` under `environment:` to choose your own
   setup password instead of the generated setup code (see
   [First run](#first-run)).
3. Start it:

   ```bash
   docker compose up -d
   docker compose logs -f      # watch it start; the setup code is printed here
   ```

The container restarts by itself after a reboot (`restart: unless-stopped`) and
has a health check against `/api/status`. Everything it keeps is in the
`mdmlens-data` volume, mounted at `/data`, so it survives updates.

The port is published on every interface. If your reverse proxy runs on the
same host, publish it on loopback only by changing the `ports:` line to:

```yaml
    ports:
      - "127.0.0.1:${MDMLENS_PORT:-3000}:3000"
```

### Without Docker

Running without Docker is for development. You need Node.js 24 or newer:

```bash
npm install
DATA_DIR=./data node server.js      # http://localhost:3000
```

Run this way, the server listens on `127.0.0.1` only and first-owner setup asks
for no setup code. PDF reports also need Python with Playwright and Chromium
(`pip install playwright && playwright install chromium`), set via
`PYTHON_BIN` (default `python3`). The Docker image already has both.

[↑ Back to contents](#contents)

---

## First run

1. Open your proxy's `https://` address, or `http://localhost:3000` on the
   server itself or through an SSH tunnel (see
   [Installation](#installation)). Signing in needs one of the two.
2. **Find the setup code.** On a new install the server prints a one-time setup
   code in its log at start-up:

   ```bash
   docker compose logs mdmlens | grep -i "setup code"     # or: docker logs mdmlens
   ```

   If you set `ADMIN_PASSWORD`, use that instead: it replaces the generated code.
3. **Create the first owner account**: the setup code, a name, a username and a
   password of 12 or more characters.
4. **Connect Jamf Pro** (next section). You can skip this and do it later
   under **Settings → Jamf Pro**.
5. Create the other accounts under **Settings → Accounts**.

> **Why a setup code?** Until the first owner exists, whoever completes setup
> owns the install. The code (or `ADMIN_PASSWORD`) means only someone who can
> read the server's log can do it. It is only a setup password: it never signs
> anyone in. Five wrong tries pause setup from that address for 15 minutes.
> Once an owner exists, setup is gone for good. Started from source with
> `node server.js` (listening on `127.0.0.1` only), no code is asked for.

[↑ Back to contents](#contents)

---

## Connecting Jamf Pro

### In Jamf Pro → Settings → System → API Roles and Clients

1. Create an **API role**, for example `MDMLens Read`, with these privileges:

   | Privilege | Needed for |
   |---|---|
   | `Read Computers` | Computer inventory |
   | `Read Mobile Devices` | Mobile device inventory |
   | `Read Sites` | The site picker and per-site limits |
   | `Read Mobile Device Extension Attributes` | *Optional:* lists attribute names for Jamf Setup roles and compliance requirements |
   | `Read Computer Extension Attributes`, `Read macOS Configuration Profiles`, `Read iOS Configuration Profiles` | *Optional:* lists names to pick from when writing compliance requirements |
   | `Read Managed Software Updates` | *Optional:* OS update progress on the Health page |
   | `Read Automated Device Enrollment` (older Jamf Pro: `Read Device Enrollment Program Instances`), `Read Volume Purchasing Locations`, `Read PKI` | *Optional:* token and certificate expiry on the Health page and in alerts |

   Without an optional privilege, what it covers shows as "not checked".
   Jamf Pro's privilege names vary a little between versions.

2. Create an **API client** with that role, **enable** it and generate a
   **client secret**. Copy the client ID and the secret.

### In MDMLens

Enter the **Jamf Pro URL** (it must be `https://`), the **client ID** and the
**client secret**. MDMLens requests a token before saving, so wrong
credentials are refused straight away. To change them later, an owner opens
**Settings → Jamf Pro**. Leave the secret blank to keep the stored one.

For an on-premise server with a self-signed certificate, tick **Allow a
self-signed certificate** (see [Security](#security) before you do).

### What MDMLens reads

| Jamf Pro API | Used for |
|---|---|
| `POST /api/oauth/token` | Client-credentials access token, renewed automatically |
| `GET /api/v1/computers-inventory` (+ `-detail`) | Computers and computer pages |
| `GET /api/v2/mobile-devices/detail` | Mobile device inventory |
| `GET /JSSResource/mobiledevices/id/{id}/subset/…` | Each refresh compares five mobile devices with the Classic API. If anything differs, that refresh reads every mobile device from the Classic API instead (`GET /JSSResource/mobiledevices`, then one request per device) |
| `GET /JSSResource/mobiledevices/id/{id}`, `GET /api/v2/mobile-devices/{id}/detail` | Mobile device pages |
| `GET /api/v1/sites` | Sites |
| `GET /JSSResource/mobiledeviceextensionattributes` | Lists attribute names for Jamf Setup roles (only when turned on) |
| `GET /api/v1/managed-software-updates/plans` | OS update progress (Health page) |
| `GET /api/v1/device-enrollments`, `/api/v1/volume-purchasing-locations`, `/api/v1/pki/certificate-authority/active` | Token and certificate expiry (Health page) |
| `POST /api/v1/auth/invalidate-token` | Drops the token when an owner changes or removes the credentials |

The Classic API calls use the same `Read Mobile Devices` privilege.
Large fleets are read 500 records at a time.

[↑ Back to contents](#contents)

---

## Configuration

Most settings live in the page under **Settings** and save as you
change them. Environment variables cover only what has to be known before the
server starts.

### Environment variables

Set these in the compose file's `environment:` block.

| Variable | Default | Meaning |
|---|---|---|
| `ADMIN_PASSWORD` | *(none: a one-time setup code is printed in the log)* | Your own setup password, asked for when the first owner is created, instead of the generated setup code. Signs nobody in |
| `TRUST_PROXY` | *(none)* | IP address(es) or CIDR ranges of your reverse proxy, comma-separated (no host names). See [reverse proxy](#running-behind-a-reverse-proxy) |
| `JAMF_ALLOW_SELF_SIGNED` | `false` | `true` turns off Jamf Pro certificate checking for every connection. Prefer the per-connection tick box |
| `NODE_EXTRA_CA_CERTS` | *(none)* | Path inside the container to a PEM file with your own certificate authority, for a mail server or webhook that uses one. Mount the file into the container too |
| `WEBHOOK_ALLOW_PRIVATE` | `false` | `true` lets the webhook be an address on your own network. Normally only internet addresses are allowed |
| `APPLE_SECURITY_FEED` | *(on)* | `off` stops MDMLens fetching the Apple security feed. A copy already stored is still used |
| `APPLE_SECURITY_FEED_URL` | `https://sofafeed.macadmins.io/v2/` | Another copy of the SOFA v2 feeds (a mirror), the folder holding `macos_data_feed.json` and `ios_data_feed.json`. `https://` only |
| `TWO_STEP_RESET` | *(none)* | A username. Removes two-step sign-in from that account at start-up. Remove it again afterwards |
| `PORT` / `HOST` | `3000` / `0.0.0.0` in Docker, `127.0.0.1` otherwise | Where the server listens |
| `DATA_DIR` | `/data` | Where everything is kept |
| `PYTHON_BIN` | `/opt/venv/bin/python3` in Docker, `python3` otherwise | The Python that prints PDF reports |

### Settings

Settings has a sidebar of sections in five groups, with a **Find a setting**
box. Each section has its own address (`#/settings/apps`, for example), so
other pages link straight to the one they mean. On a phone the list comes
first.

| Group | Section | What it controls | Who can change it |
|---|---|---|---|
| Workspace | **Jamf Pro** | URL, client ID, secret, self-signed certificate | Owner |
| Workspace | **Organization** | Organization name, "Reported by", fiscal year start, stale-device threshold (30 days by default), automatic refresh interval (1/2/4/8/12/24 hours or off, 4 by default) | Owner |
| Fleet standards | **Update targets** | Up-to-date target for macOS and for iOS/iPadOS/tvOS | Owner |
| Fleet standards | **Tracked apps** | Apps by name and bundle ID, iPhone and iPad or Mac, their sites and optional target versions | Owner |
| Fleet standards | **Compliance baseline** | What every Mac or every iPhone and iPad must have: apps, apps that are running, configuration profiles, extension attribute values; their sites | Owner |
| Fleet standards | **Device roles** | Turn on, what you call the tool (Jamf Setup, for one), the extension attribute that holds the role | Owner |
| Alerts and reports | **Alert delivery** | Email, chat channel, links and time zone, alert notices and which alerts go where | Owner |
| Alerts and reports | **Scheduled reports** | PDF reports emailed weekly or monthly | Owner |
| People and security | **Accounts** | Create, edit, reset, disable, delete | Owner, Administrator (limited) |
| People and security | **Sign-in security** | Require two-step sign-in; sign-out after inactivity | Owner |
| People and security | **Activity log** | The access history: read and export | Owner, Administrator, Auditor |
| Sharing and API | **Shared dashboards** | Make, list and revoke dashboard share links | Owner |
| Sharing and API | **API tokens** | Make, list and revoke read-only tokens for other tools | Owner |

Administrators and auditors can **read** the configuration sections but not
change them. Secrets are never shown to anyone.

### Data files

Everything is in `/data` (the `mdmlens-data` volume). Back up the whole
directory.

| File | Contents | Sensitive |
|---|---|---|
| `config.json` | Jamf connection and client secret, display, report, dashboard and notification settings (including SMTP password and webhook address) | **Yes**, mode 0600 |
| `users.json` | Accounts, scrypt password hashes, two-step setup keys, hashed recovery codes | **Yes**, mode 0600 |
| `sessions.json` | Signed-in sessions (tokens stored only as hashes) | Yes |
| `device-key` | Random key that signs the "this browser has signed in before" cookie | **Yes**, mode 0600 |
| `share-links.json` | Dashboard share links (sha256 fingerprints only) | Yes |
| `api-tokens.json` | API tokens (sha256 fingerprints only), their scopes and sites | Yes |
| `access-log.jsonl` | Access history, kept 400 days | Yes |
| `cache/` | Cached Jamf inventory, including names, usernames and email addresses | Yes |
| `history.json` | One fleet snapshot per day, kept 400 days | No device detail |
| `alerts.json` | Acknowledged, dismissed and turned-off alerts | No |
| `notifications.json` | Send state: last send per schedule, alert counts already reported | No |
| `apple-products.json` | *Optional:* a newer Apple product table that overrides the bundled one without an update | No |
| `apple-security.json` | The Apple security releases MDMLens counts with (from SOFA), fetched every 12 hours | No |

[↑ Back to contents](#contents)

---

## Using MDMLens

The navigation has four sections, then Settings: **Home**, **Devices**,
**Insights** and **Reports**.

| Page | What it shows |
|---|---|
| **Home** | Counts, patching against your target, *Needs attention*, by-site comparison, trends, OS versions. Its **Dashboard** button opens the stats dashboard |
| **Dashboard** | Stats tiles chosen by an owner or administrator (one shared layout). The only page an executive sees, and their home page |
| **Devices** | Computers and mobile devices, with a switch between the two. A line of headline figures (select one to filter the list), then the list with filters, sorting, column choice and CSV export of what is shown. **Show charts** opens OS versions, models and the rest |
| **Device pages** | One device read live from Jamf Pro: hardware, OS, management, security and user, plus installed apps on mobile devices |
| **Insights** | One card for each of the pages below, with its headline figure. The sidebar lists them under Insights |
| **Tracked apps** | Devices that have each app, and how many run the target version or newer |
| **Compliance** | The share of devices meeting every requirement (Macs, iPhone and iPad, or all), each requirement and why devices fail it, and the devices not compliant |
| **Health** | OS updates sent, under way or failed; Jamf Pro tokens and certificates; MDM profiles about to expire |
| **Replacement** | Devices due for replacement and why |
| **Roles** | Mobile devices by Jamf Setup role (when turned on) |
| **Reports** | PDF reports with a page-count estimate |
| **Settings** | See [Settings](#settings) |
| **Profile** | Your password, two-step sign-in, your own access history |

- **Site picker:** limits every page to one Jamf site.
- **Refresh:** fetches the inventory from Jamf Pro now (in the sidebar's
  footer, beside the time of the data; under the page heading on a tablet or
  phone). Otherwise the cached copy is shown, refreshed automatically on the
  interval you set.
- **Needs attention:** alerts such as devices behind on patches, without
  FileVault or not seen recently. An owner or administrator can acknowledge,
  dismiss or turn one off for everyone. A mark lapses when the count rises.
- **Colour scheme and text size:** in the profile menu.

[↑ Back to contents](#contents)

---

## Accounts, roles and access

Everyone signs in with a local account. Nobody registers themselves: owners
and administrators create accounts. A new account gets a **temporary
password**, shown once. The person must replace it at first sign-in, and it
stops working after 7 days if unused. Sessions end after 15 minutes without activity (an Owner can choose from 5 minutes to 8 hours under **Settings → Sign-in security**), and always 8 hours after signing in.

**Password rules:** 12 or more characters. Very common passwords, keyboard
runs and the person's own name are refused.

### Roles

| | Owner | Administrator | Viewer | Auditor | Executive |
|---|:-:|:-:|:-:|:-:|:-:|
| Stats dashboard | ✓ | ✓ | ✓ | ✓ | ✓ |
| Change dashboard layout | ✓ | ✓ | | | |
| Devices, search, trends, reports | ✓ | ✓ | ✓ | ✓ | |
| See *Needs attention* | ✓ | ✓ | | ✓ | |
| Acknowledge / dismiss alerts | ✓ | ✓ | | | |
| Detailed FileVault report (emails) | ✓ | ✓ | | ✓ | |
| Read settings (no secrets) | ✓ | ✓ | | ✓ | |
| Change settings, share links | ✓ | | | | |
| Manage accounts | ✓ | ✓ ¹ | | | |
| Read everyone's access history | ✓ | ✓ ¹ | | ✓ | |
| Export access history (CSV) | ✓ | | | ✓ | |
| Can be limited to some sites | | ✓ | ✓ | | ✓ |

¹ Never an owner's or an auditor's account (auditors watch what administrators
do), and never outside their own sites. The last active
owner can't be removed, disabled or demoted. Nobody can delete or disable
their own account. SETUP.md has
[the full table](SETUP.md#roles).

- **Auditor:** reads everything an owner can and changes nothing but their own
  password. Always sees all sites.
- **Executive:** sees the stats dashboard only. Never a device, name, serial
  number or person. Every other address answers "no access", and the refusal
  is logged.

### Site limits

An administrator, viewer or executive can be limited to a list of sites ("no
site" counts as one). The server filters everything it sends to that account:
lists, device pages, trends, alerts and reports. A device on another site is
simply "not found".

### Two-step sign-in

Anyone can turn on authenticator-app codes on their **Profile** page by
scanning a QR code or typing the key. Ten one-time **recovery codes** are shown
once. An owner can **require** two-step sign-in for owners and administrators.
They then set it up at their next sign-in. A lost phone is reset by an owner,
or by an administrator who manages the account (**User accounts → Edit → Reset
two-step sign-in**). The server clock must be right to within about 30 seconds.

### Share links

An owner can make a **secret link** that shows the stats dashboard, and nothing
else, without signing in. Use it for a wall screen or for someone outside
MDMLens. Each link has a name, optional site limits and an expiry (7, 30, 90 or
365 days, or never). The full address is shown once. Only its fingerprint is
stored. **Revoke** stops it immediately. Opens appear in the access history.
Treat a link like a password.

### Access history

MDMLens records sign-ins, failed sign-ins (with the username tried), pages and
devices viewed, reports and CSVs downloaded, every change to settings, alerts
and accounts, and every refusal. Entries are kept 400 days and can't be edited
or deleted from the page. Everyone can read their own history.

### Locked out?

| Situation | Fix |
|---|---|
| Forgot a password | An owner or administrator resets it and passes on the new temporary password |
| The only owner forgot theirs | Stop the server, move `users.json` and `sessions.json` aside, start it, and create a new owner with the setup code from the log (or `ADMIN_PASSWORD`). Settings and history are kept |
| Lost phone and recovery codes | Another owner resets it, or start once with `TWO_STEP_RESET=<username>` |
| "The account file could not be read" | Restore `users.json` from a backup, or remove the `users.json.corrupt-…` copy to start over, then restart |

[↑ Back to contents](#contents)

---

## Reports

The **Reports** page builds PDFs from the cached inventory. Each report comes
as a one-page **Overview** or a **Detailed** version. A report can be limited
to a site, and the page estimates its length before you download it.

| Group | Reports |
|---|---|
| **Fleet** | Executive summary, Computers, Mobile devices, Tracked apps, Sites, Hardware inventory |
| **Security & life cycle** | Security posture, Device life cycle, FileVault, OS upgrade eligibility |
| **People** | Device assignments (people with more than one device) |
| **Over time** | Trends, Site comparison, Monthly summary, Fleet growth, OS adoption |
| *Optional* | Jamf Setup roles (when turned on) |

- The over-time reports need at least two daily snapshots.
- The **detailed FileVault** report contains email addresses and is limited to
  owners, administrators and auditors.
- The **device assignments** report prints names and usernames.
- **Hardware inventory** shows disk sizes only if your API role can read the
  `STORAGE` inventory section.

[↑ Back to contents](#contents)

---

## Notifications

**Settings → Alert delivery** has a guided setup. Nothing is sent until a
mail server or webhook is saved, and each step can send a test.

| Step | Notes |
|---|---|
| **Email (SMTP)** | Microsoft 365: `smtp.office365.com:587`, STARTTLS, a mailbox with Authenticated SMTP allowed, or a connector. Google Workspace: `smtp-relay.gmail.com:587`, STARTTLS. Or your own relay |
| **Chat channel** | A Microsoft Teams Workflows webhook or a Slack incoming webhook. `https://` only |
| **Links and time zone** | The dashboard address used in messages, and the time zone schedules run in. Set this, since the container runs in UTC |
| **Alert notices** | Chat: instant, after each refresh. Email: one summary a day at a time you choose (08:00 by default), only when something is new or has risen. A count that falls and comes back is not reported again |
| **Which alerts, and when** | Per alert, or for all of them: email and chat, email only, chat only, or not sent; and how big a rise is news (a number of devices **and** a percent, e.g. 5 and 10%). Smaller rises add up until together they reach it |
| **Scheduled reports** | Any report, weekly or monthly, emailed as a PDF attachment. A failed send is retried twice, 15 minutes apart. A send missed while the server was down is made up if the server is back within 24 hours |

All traffic goes out from the server. Browsers never contact your mail server
or webhook. Certificates are always verified. Use `NODE_EXTRA_CA_CERTS` for a
private certificate authority.

[↑ Back to contents](#contents)

---

## Security

### Model

- **Read-only towards Jamf Pro.** Give the API role read privileges only.
  MDMLens has no code that writes to Jamf.
- **Default deny.** Every route under `/api` needs a signed-in account, except
  the sign-in screens, `/api/status`, the two share-link routes (which need a
  valid link) and `/api/read/*` (which needs a valid API token). Each route then
  checks a capability for the account's role. The roles are defined in one
  table.
- **Least data.** Site-limited accounts receive only their sites, from the
  server. Executives and share links never receive device-level data. Email
  addresses never reach a page. They appear only in the detailed FileVault
  report.
- **Owner-only diagnostics.** The one diagnostic route,
  `/api/debug/mobile-detail` (one raw mobile record, read both ways), needs the
  owner role and is recorded in the access history.

### Credentials and secrets

| Secret | How it is stored |
|---|---|
| Account passwords | scrypt hashes in `users.json` (0600) |
| Recovery codes | Hashes only |
| Two-step setup keys | `users.json` (0600). Never logged or shown again |
| Session tokens | Hashes only, in `sessions.json` |
| Share-link tokens | sha256 fingerprints only, in `share-links.json` |
| API tokens | sha256 fingerprints only, in `api-tokens.json` |
| Browser sign-in key | `device-key` (0600). Never leaves the server |
| Jamf client secret, SMTP password, webhook address | `config.json` (0600). Never sent back to a browser |
| Jamf access token | Memory only. Short-lived, renewed automatically, invalidated when credentials change |

### Sign-in protection

- Session cookie: `HttpOnly`, `SameSite=Strict`, `Secure`. Sessions end after
  15 minutes without activity (the Owner can change it) and always after 8 hours.
- Passwords: scrypt with N=2^15, r=8, p=3, worked out off the main thread.
  Hashes from older versions are upgraded at the next sign-in.
- A failed sign-in keeps the username only when it is an account. Anything else
  that was typed (often a password in the wrong box) is not kept.
- Failed sign-ins pause further tries for 15 minutes: 5 for one username from
  one address, 20 from one address in all, or 10 for one username from
  anywhere. Signing in to your own account doesn't clear an address's count.
  A browser that has signed in to an account before is spared the per-username
  pause, so guessing at a username can't lock its owner out.
- Wrong two-step codes count. After 5 wrong codes the password must be entered
  again. A two-step code can't be used twice.
- Changes are accepted only from the dashboard's own pages.
- An address that tries many wrong share links or API tokens is paused for 15
  minutes. A valid link or token is never slowed down.
- Temporary passwords must be changed at first sign-in and expire after 7 days.

### HTTP headers

Every response carries:

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
                         img-src 'self' data:; connect-src 'self'; object-src 'none';
                         base-uri 'self'; form-action 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: same-origin            (no-referrer on share links)
Cross-Origin-Opener-Policy: same-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
```

The page loads nothing from outside the server: no CDNs, fonts or analytics.
`Strict-Transport-Security` is left to the reverse proxy that holds the
certificate.

### TLS to Jamf Pro

Jamf Pro's certificate is verified on every request. **Allow a self-signed
certificate** (or `JAMF_ALLOW_SELF_SIGNED=true`) turns that off, and MDMLens
can then no longer tell your server from an impostor. Use it only for an
on-premise server with a self-signed certificate. Never use it for Jamf Cloud.
Jamf Pro must be reached over `https://`.

### The container and reports

- The image runs the server as the unprivileged `node` user. It starts as root
  only to hand `/data` to that user, so a volume from an older version keeps
  working.
- PDF reports are printed by headless Chromium with JavaScript off and no
  network access. The fonts are inside each report, and every request but the
  report itself is refused.
- Errors answer with a short message. Details go to the server log only.

### Hardening checklist

- [ ] First owner created straight after install (the setup code is in the log), or `ADMIN_PASSWORD` set before the first start
- [ ] Served over HTTPS through a reverse proxy, with HSTS on the proxy
- [ ] `TRUST_PROXY` set to the proxy's address
- [ ] Port 3000 reachable only from the proxy (a `127.0.0.1:` ports line when the proxy is on the same host, otherwise a `DOCKER-USER` firewall rule)
- [ ] Jamf API role has read privileges only
- [ ] Two-step sign-in required for owners and administrators
- [ ] Share links given an expiry, and revoked when no longer needed
- [ ] `/data` backed up, and the backups treated as sensitive

[↑ Back to contents](#contents)

---

## Running behind a reverse proxy

Put MDMLens behind a proxy that terminates TLS, then tell MDMLens which proxy
to trust with `TRUST_PROXY`: the address the proxy's connections arrive from,
**as the container sees it**. IP addresses or CIDR ranges only, comma-separated;
a host name stops the server at start-up with an error.

| Where the proxy runs | What to put in `TRUST_PROXY` |
|---|---|
| Another machine | That machine's IP address, e.g. `10.0.0.5` |
| The same host (nginx, Caddy…) proxying to the published port | The Docker network's gateway, e.g. `172.18.0.1`, or the whole private range `172.16.0.0/12` |
| A container on a Docker network (e.g. Traefik) | That network's CIDR, e.g. `172.18.0.0/16`, since container addresses change |

```yaml
    environment:
      TRUST_PROXY: 172.16.0.0/12   # proxy on the same host, through Docker
```

Without `TRUST_PROXY`, every visitor seems to come from the proxy. The access
history then shows one address for everyone, and five wrong passwords from
anyone pause sign-in for everyone. If proxy headers arrive while `TRUST_PROXY`
is unset, the server log says so once. Only the addresses you list are
believed, so someone reaching the port directly can't fake their address.

Example for nginx:

```nginx
server {
    listen 443 ssl;
    server_name mdmlens.example.org;
    # ssl_certificate / ssl_certificate_key …
    add_header Strict-Transport-Security "max-age=31536000" always;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;   # large PDF reports can take a while
    }
}
```

Docker publishes container ports past `ufw`, so `ufw deny 3000` does nothing.
With the proxy on the same host, publish the port on loopback only
(`"127.0.0.1:${MDMLENS_PORT:-3000}:3000"` in the compose file's `ports:`). With
the proxy elsewhere, limit the port with a `DOCKER-USER` firewall rule. A source
checkout also has `deploy/restrict-port.sh`, which sets that rule up (see
[Build on the host](#build-on-the-host-advanced)).

[↑ Back to contents](#contents)

---

## Updating, backup and restore

### Update

```bash
cd ~/mdmlens
docker compose pull && docker compose up -d
```

Pin a version by setting `MDMLENS_VERSION` (e.g. `1.0.0`) in the `.env` file
next to the compose file (the installer writes one). Release notes are in
[CHANGELOG.md](CHANGELOG.md).

### Back up

```bash
docker run --rm -v mdmlens-data:/data -v "$PWD":/backup debian:stable-slim \
  tar czf /backup/mdmlens-data-$(date +%F).tgz -C /data .
```

The archive contains secrets and personal data. Store it accordingly.

### Restore

```bash
docker compose down
docker run --rm -v mdmlens-data:/data -v "$PWD":/backup debian:stable-slim \
  sh -c 'rm -rf /data/* && tar xzf /backup/mdmlens-data-YYYY-MM-DD.tgz -C /data'
docker compose up -d
```

Restoring an old `notifications.json` can repeat one alert notice. That is
harmless.

### Build on the host (advanced)

Most installs should use the published image. `deploy/`, in a source checkout,
is an optional workflow for hosts that build their own image from this
repository: `deploy/deploy.sh` checks, builds and smoke-tests the image, backs
up `/data` to `/var/backups/mdmlens/` (the last 10), swaps the container,
health-checks it and rolls back automatically on failure.
`deploy/deploy.sh status`, `logs` and `rollback` are also available. Set it up
once with `sudo bash deploy/install.sh`. `sudo bash deploy/restrict-port.sh
<proxy-address>` limits the published port to your proxy (`status` and
`remove` too).

[↑ Back to contents](#contents)

---

## Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| "Jamf Pro's certificate could not be verified" | Self-signed, expired or wrong-name certificate. For on-premise with a self-signed certificate, tick **Allow a self-signed certificate** |
| "Jamf rejected the API client credentials" | Check the client ID and secret, that the client is **enabled**, and the URL (with `https://`). From the host: `curl -I https://yourorg.jamfcloud.com` |
| Sign-in page says it needs a secure connection, or a right password leads back to sign-in | You are on plain `http://` from another computer. Use the proxy's `https://` address, or an SSH tunnel to `http://localhost:3000` (see [Installation](#installation)) |
| Setup asks for a setup code | Find it in the log: `docker compose logs mdmlens \| grep -i "setup code"`. If `ADMIN_PASSWORD` is set, use that |
| Data stops loading | The client secret was rotated in Jamf Pro. An owner enters the new one under **Settings → Jamf Pro** |
| OS version shows "Unknown" | Jamf Pro is older than 10.49, or the inventory record is incomplete. Update inventory in Jamf, then **Refresh** |
| Mobile devices load slowly | The five-device check against the Classic API found a difference, so that refresh read every device from the Classic API. **Settings → Jamf Pro** says which way the last refresh went, the log says why, and an owner can open `/api/debug/mobile-detail` |
| Model shows a raw identifier (`MacBookPro18,3`) | The inventory record hasn't synced. Update inventory in Jamf, then **Refresh** |
| Every visitor has the same address in the access history | `TRUST_PROXY` isn't set |
| Schedules run at the wrong hour | Set the time zone under **Notifications → Links and time zone** |
| Two-step codes are refused | The server clock is off. Check NTP on the host |
| A report "can't be made yet" | The reason is on the tag. Over-time reports need two daily snapshots |
| Slow first load on a large fleet | Normal: 500 records per request. Progress is in `docker compose logs -f` |

[↑ Back to contents](#contents)

---

## Development

```bash
npm install
DATA_DIR=./data node server.js          # http://localhost:3000
npm run dev                             # restart on change
npm test                                # server, account and calculation tests
```

The tests start their own servers and set `APPLE_SECURITY_FEED=off`
themselves, so they never reach the internet.

### Project structure

```
mdmlens/
├── server.js              Express server: Jamf access, caching, API, access control
├── lib/
│   ├── accounts.js        accounts, sessions, roles (CAPABILITIES table)
│   ├── two-step.js        authenticator codes (Node crypto only)
│   ├── brake.js           sign-in and wrong-link pauses
│   ├── access-log.js      access history
│   ├── share-links.js     dashboard share links
│   ├── api-tokens.js      read-only API tokens
│   ├── apple-security.js  Apple security feed (SOFA)
│   ├── jamf-mobile.js     mobile device records from either Jamf API
│   └── notifications.js   email, webhooks, schedules, alert notices
├── public/
│   ├── v2/                the page (ES modules), served at /   → public/v2/README.md
│   ├── shared/            fleet.js (every calculation) + Apple product table
│   └── brand/             logos
├── report_download/       PDF report builder and printer
├── test/                  node --test suites
├── dist/                  compose file and installer published with releases
├── deploy/                optional build-on-host deploy workflow (advanced)
└── Dockerfile
```

### Conventions

- **Numbers live in `public/shared/fleet.js`.** The page and the PDF builder
  both use it. Change a calculation there and nowhere else.
- **Access is by capability.** Routes use `requireCan('<capability>')` and never
  compare role names. Add capabilities to `CAPABILITIES` in `lib/accounts.js`.
- **Per-site data is scoped on the server.** Pass anything per-site through the
  `scope…` helpers before sending it.
- **Log what people do** with `logAccess`, and refuse with `refuse`, so it
  appears in the access history.
- **Bump `CACHE_VERSION`** in `server.js` when a cached record's shape changes.

### Releases

Pushing a tag such as `v1.0.0` runs the release workflow. It checks the code,
builds the Docker image, smoke-tests it, publishes it to
`ghcr.io/devscape-io/mdmlens` and attaches `dist/install.sh` and
`dist/docker-compose.yml` to the release.

[↑ Back to contents](#contents)

---

## Licence

MDMLens is released under the MIT Licence. See [LICENSE](LICENSE).
Copyright © 2026 DevScape.

[↑ Back to contents](#contents)
