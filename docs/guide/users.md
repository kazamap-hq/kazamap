# Managing users (administrators only)

> For: kazamap administrators (admin).
> This is the core (English) guide. Language packs can ship a translation (`guides/<locale>/users.md` in the pack; the Japanese one is in the ja_jp pack of the all_jp bundle). **Keep the section numbers the same in every translation.**
> Sources: `webui/src/views/main/users/`.

---

## 1. Opening Manage users

Click :icon-person: at the top right and choose "Manage users" from the menu. Only administrators see this menu item.

The list shows everyone who can sign in to kazamap.

| Column | What it shows |
|---|---|
| Name / Email | The email address is shown under the name. Disabled users (§6) are shown with a faded name |
| Role | "User" or "Administrator" (§5.1) |
| pg_role | The database roles the person can use. The default role is in bold (§5.2) |
| Kind | Password, Server admin account (local-admin) or External IdP |
| Status | Active, Invited, Invitation expired, Must change password or Disabled. You can filter by clicking the column header |
| Created | |
| Query writes | A switch for whether the person can write from the query tab (§5.3) |

The "Tile export" and "Data export" columns appear only when exports are set to "Administrators and allowed people" in System settings (§5.3).

Click "…" at the right of a row, or right-click the row, to see what you can do for that person.

Notes may appear above the list (for example, when the role for new users includes roles that cannot be used now, or when mail is not set up).

## 2. Adding users (password sign-in)

When users sign in with a password, add people with "Add a user" in the header. For OIDC and Firebase, see §3.

| Field | What it is |
|---|---|
| Email | Required. Only one person can have the same email address (case does not matter) |
| Display name | If empty, the email address is used (up to 100 characters) |
| Role | User or Administrator (§5.1) |
| Usable roles / Default role | Database roles (§5.2). If you don't choose a default role, the first of the chosen roles is used |
| Initial password | An invitation link or a temporary password (§2.1, §2.2) |
| How to deliver the invitation link / How to deliver the temporary password | Send it by mail, or copy it from the screen and hand it over (§2.3) |

### 2.1 Invitation link (the user chooses)

The user opens the link and sets their own password. They cannot sign in until they do. The button is "Invite".

- The link is valid for 7 days and can be used once
- When it expires, the status becomes "Invitation expired". Issue a new one with "Resend the invitation by mail" or "Issue a new invitation link (copy)" in the row's menu. The previous link stops working
- To stop adding the person, click "Cancel the invitation"

### 2.2 Temporary password

You create the user with a temporary password. Choose "Generate" or "Choose it yourself". The button is "Create".

- The user must change the password the first time they sign in. Until then the status is "Must change password", and they can't do anything else
- A temporary password does not expire
- If you generate it and send it by mail, you never see the temporary password yourself

### 2.3 How to deliver

- **Send by mail**: kazamap sends an email to the user. Available only when mail is set up in System settings
- **Copy the link** (invitation link) / **Show it and copy it** (temporary password): The link or temporary password is shown once in a dialog. It can't be shown again after you close it, so copy it first. A temporary password you chose yourself is not shown (hand over the password you chose)

If the mail could not be sent, the user is still created. Resend it from the row's menu, or copy it and hand it over.

## 3. OIDC and Firebase

When users sign in with OIDC (Cognito, Auth0, Entra ID and so on) or Firebase, there is no "Add a user". A kazamap user is created the first time the person signs in.

- The role they get is set by "Role for new users" under "Authentication" in System settings. After that, change their role on this screen (§5)
- Passwords, two-step verification and creating accounts are handled by the IdP
- Disabling an account at the IdP does not end the kazamap sign-in until it expires. To stop someone right away, disable them in kazamap too (§6)

## 4. Status

| Status | Meaning |
|---|---|
| Active | Can sign in |
| Invited (until {date}) | Waiting for the user to set a password with the invitation link |
| Invitation expired | The invitation link has expired. Issue a new one (§2.1) |
| Must change password | Has not signed in with the temporary password yet, or has not changed it (§2.2) |
| Disabled | Disabled by an administrator (§6) |

## 5. Roles and permissions

### 5.1 Administrators

Administrators can do everything, including user management and System settings.

Switch with "Make administrator" and "Remove administrator role" in the row's menu. When you remove the administrator role, permission for query writes and exports goes back to what it was before the person became an administrator. The server admin account is always an administrator.

### 5.2 Usable roles (database roles)

What a person does in kazamap runs as their database role. Use "Change usable roles" in the row's menu to check the roles they may use, and choose the default role they get when they sign in.

- You can choose roles that kazamap's connection role is a member of
- If the default role no longer exists in the database, "role missing" is shown
- With two or more usable roles, the user can switch between them with "Role" in the header
- Layers, scheduled runs and API keys run as the role they were created with. If you remove that role from the usable roles, they stop working

In simple mode, the role is decided like this:

- People with no usable roles (and administrators with no default role) run without restriction, with the rights of kazamap's connection role
- With only one usable role, the person runs as that role even if it is not the default
- A regular user with two or more usable roles and no default role cannot use tables, maps, SQL or imports until they choose a role with "Role" at the top of the screen ("Choose a role." is shown at the top of the screen)

In simple mode, roles are for narrowing the data shown on screen. People who can run SQL in the query tab can switch back to kazamap's connection role inside SQL, so they can read all data that role can read. To separate users reliably with database privileges, use strict mode (§8).

### 5.3 Query writes and exports

- **Query writes**: A switch for whether the person can run SQL other than SELECT in the query tab. It takes effect in simple mode, when [System settings](system-settings.md) §9.3 "Who can write" is set to choose the allowed people. People who can write have all the rights of kazamap's connection role (they can even make themselves administrators). Allow only people you trust
- **Tile export / Data export**: When System settings §9.4 is set to "Administrators and allowed people", choose the allowed people here

Administrators are always allowed all of these. If a switch can't be clicked, hover over it to see why.

## 6. Disabling and re-enabling

Use "Disable" in the row's menu to stop a person from signing in.

- They are signed out of open screens right away
- They can't get in with a password, OIDC, Firebase or an API key. The sign-in screen shows "This account has been disabled by an administrator."
- Layers and maps they made keep working
- If an API key has leaked, also revoke the key from "API keys" in the row's menu, besides disabling the user

Click "Re-enable" to let them sign in again right away, with the roles and API keys they had before.

While a user is disabled, you can't issue invitation or reset links. Re-enable them first.

You can't disable yourself or the server admin account.

Users can't be deleted (except invited users, §2.1). Disable people who no longer use kazamap.

### 6.1 Disabling AI keys

AI keys a user registered on screen are stored encrypted on their own devices. If a device is lost, for example, use "Disable AI keys" in the row's menu to make them unusable on every device. This cannot be undone. The user registers them again.

## 7. When someone forgets their password

For password users, use "Send a reset link by mail" or "Issue a reset link (copy)" in the row's menu to give them a link to set a new password. The link is valid for 30 minutes.

If mail is set up, users can also get a link themselves with "Forgot password?" on the sign-in screen.

OIDC and Firebase users reset their password at the IdP. If you can't sign in with the server admin account, see [When you cannot sign in](auth-recovery.md).

## 8. Differences in strict mode

In strict mode, database roles are the boundary of permissions. On this screen, the following changes:

- Usable roles can only be roles that have a login connection in the database settings (roles in `db.yaml` of both the api and the tile-server). Roles without a connection are marked "no connection" and can't be chosen
- The query writes switch can't be clicked (in strict mode the query tab is read-only)
- People with no usable roles cannot use tables, layers, maps, SQL or imports, even administrators. The same applies when no connection is set up for the current role. If you chose strict mode during setup, the first administrator got roles during setup (unless you removed them there; see [First setup](first-setup.md) §6). Give roles here to people who come later. To give yourself roles, use "Change usable roles" on your own row (if your current role changes, the whole screen reloads). Manage users and System settings work without a role
