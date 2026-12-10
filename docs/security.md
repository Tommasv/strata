# Users, sign-in and security

Users, passkeys, sign-in providers, running Strata next to a deployed project, and how Strata guards writes. Back to the [README](../README.md).

## Users and sign-in

Without users Strata has no login and every connection is open, which is right on your own machine. Add the first
administrator in **Settings → Users** and Strata asks everyone to sign in from then on.

In Settings an administrator adds users with a password and/or an e-mail, chooses `read` or `write` per connection
(or for all of them), makes them administrators, resets a lost second step and deletes them. Each user manages their
own sign-in methods on the **Account** page (the name in the top bar):

- **Passkeys** – Touch ID, Face ID, Windows Hello, a security key or a password manager such as iCloud Keychain or
  1Password. A passkey replaces both the password and the second step. Passkeys need a host name, so open Strata at
  `localhost` or its domain, not at an IP address.
- **Authenticator app** – a 6-digit code (TOTP, RFC 6238) asked for after the password, with ten single-use recovery
  codes. A code is accepted once.
- **Connected sign-ins** – link a sign-in provider (below) to the account.
- Password change and *Sign out other devices*.

**Require a passkey or an authenticator app** in Settings makes every user without one set it up right after the
password; until then they can only reach their account page, and turning it on signs out everyone who has neither.
Sign-ins through a provider count as their own second step. Changing sign-in methods, and managing users and sign-in
providers in Settings, needs a sign-in from the last 15 minutes.

### Sign-in providers (SSO)

Strata signs people in with any OpenID Connect provider (Google, Microsoft Entra ID, GitLab, Keycloak, Authentik,
Okta, Auth0, Zitadel, Dex…) and with GitHub or GitHub Enterprise. Add one in **Settings → Sign-in providers**: the
dialog has presets and shows the callback URL to register at the provider:

```
https://db.example.com/api/sso/<id>/callback
```

| Provider | Issuer URL | Where to create the client |
| --- | --- | --- |
| Google | `https://accounts.google.com` | Google Cloud console → Credentials → OAuth client ID (Web application) |
| Microsoft | `https://login.microsoftonline.com/<tenant-id>/v2.0` | Entra ID → App registrations (Web) |
| GitLab | `https://gitlab.com` or your GitLab URL | Preferences → Applications, scopes `openid email profile` |
| Keycloak | `https://keycloak.example.com/realms/<realm>` | Clients → Create client, client authentication on |
| GitHub | empty, or the GitHub Enterprise URL | Settings → Developer settings → OAuth Apps |

- A provider signs in a user whose **verified** e-mail matches the user's e-mail in Strata, and remembers the
  account for the next time. Administrators and users with a passkey or an authenticator app are not connected by
  e-mail; they connect a provider from their account page, as any user can.
- `allowedDomains` limits the provider to e-mails from those domains. With `createUsers` Strata creates a user on the
  first sign-in from an allowed domain, with the access in `newUserAccess`; it is refused without `allowedDomains`.
- The flow uses PKCE, `state` and `nonce`; the ID token is checked against the provider's keys. The client secret is
  stored encrypted in the data directory and never shown again.

### In the connections file

Users and providers can also live in the connections file. They show in Settings as locked; their passkeys,
authenticator app and connected accounts are still kept in the data directory.

```yaml
environment: production
allowedHosts: [db.example.com]
sessionHours: 12
requireSecondFactor: true

users:
    - name: tom
      passwordHash: 'scrypt$16384$8$1$…'
      email: tom@example.com
      admin: true
      access: {'*': write}
    - name: support
      email: support@example.com
      access: {app: read}

sso:
    - id: company
      label: Company login
      issuer: https://login.example.com/realms/main
      clientId: strata
      clientSecretEnv: STRATA_SSO_SECRET
      allowedDomains: [example.com]
      createUsers: true
      newUserAccess: {'*': read}
    - id: github
      type: github
      clientId: Iv1.0123456789
      clientSecretFile: /run/secrets/github
```

- `strata hash-password` reads a password (hidden when typed, or from a pipe) and prints the hash for `passwordHash`.
  Passwords themselves never go into the file. A user without `passwordHash` signs in through a provider or a
  passkey.
- `access` maps a connection id, or `*` for all of them, to `read` or `write`. A user sees only the connections in
  the map. `read` makes the connection read-only for that user; `write` still follows the connection's `mode` and
  `writable` list.
- `admin: true` lets the user open Settings and change connections, users, limits and the Claude key.
- `clientSecretEnv` names an environment variable and `clientSecretFile` a file with the client secret; the secret
  itself never goes into the file.

### Production

- `environment: production` needs the public host name in `allowedHosts`. Strata then trusts the `X-Forwarded-*`
  headers from a proxy in front of it on a loopback or private address (the usual Docker network), marks the session
  cookie `Secure`, and shows a red production marker in the top bar and on the sign-in page so it cannot be mistaken
  for a local one.
- A production Strata without users does not open: it prints a one-time setup code to its log
  (`docker compose logs strata`) and the sign-in page asks for that code to create the first administrator.
- Sessions live in `strata.sqlite` in the data directory, expire after `sessionHours` without activity and after 7
  days at the latest. Five wrong passwords or codes for one name from one address, twenty from one address, or
  thirty for one name from anywhere block signing in for 15 minutes.
- The command line client signs in with `STRATA_USER` and `STRATA_PASSWORD`. A user with an authenticator app
  also sets `STRATA_TOTP` to the current code (or a recovery code), or types it when asked in a terminal; passkeys
  work only in a browser.

Strata can run next to each project as one more service of its stack, with a single connection to the project's
database by its service name:

```yaml
services:
    strata:
        image: ghcr.io/tommasv/strata:0.10
        environment:
            STRATA_CONNECTIONS: /etc/strata/connections.yaml
        volumes:
            - ./strata.local.yaml:/etc/strata/connections.yaml:ro
            - strata-data:/app/data

volumes:
    strata-data:
```

Terminate HTTPS in the proxy in front of it and keep the connections file out of the repository.

## Security

- The compose file publishes the port on `127.0.0.1` only. Expose Strata to a network only with users and
  `environment: production` behind HTTPS; turn on the required second step for anything reachable from the internet.
- Requests with an unknown `Host` or a foreign `Origin` are rejected (protection against DNS rebinding and CSRF), and
  every non-GET request needs the `X-Strata: 1` header.
- Every write shows its target: the connection colour and the database name are always visible, row edits show the
  SQL first, and writes from the editor need a confirmation. `UPDATE`/`DELETE` without `WHERE`, `DROP`, `TRUNCATE`,
  imports and restores require typing the database name.
- The editor refuses statements that change the server (`GRANT`, `SET GLOBAL`, `CREATE USER`, `KILL`, `ALTER SYSTEM`,
  …) and `USE`; writes to databases outside the `writable` list are refused even when written as `other_db.table`.
- Read-only batches run inside a read-only transaction with a statement timeout. On MariaDB the session is switched
  to read-only as well, so a statement that commits implicitly cannot write either; on PostgreSQL each read statement
  is sent on its own, so a hidden `COMMIT` cannot end the transaction. The read check treats MariaDB executable
  comments (`/*! … */`, `/*M! … */`) as code and counts `INTO OUTFILE`, `GET_LOCK()`, `LOAD_FILE()` and sequence
  functions as writes. The advisor runs `EXPLAIN` read-only too and explains `UPDATE`/`DELETE` only where you may
  write.
- A function stored in the database runs inside that read-only transaction, but one that opens its own connection
  (for example from an extension) is out of Strata's reach. For a hard guarantee, give a read-only connection a
  database user that can only read.
- Strata makes no outgoing connections other than to the configured databases, to the sign-in providers you add,
  and to the Claude API only when the `ai` section is set and you send a question from a connection with `ai: true`.
