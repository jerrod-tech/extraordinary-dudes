# The League of Extra-Ordinary Dudes

Five & Dive Magic: The Gathering Commander pre-con league site (2027 season, hosted by Atlas Anderson).

Two parts:

- **The website** (`index.html`, `config.js`, `api.js`) lives on GitHub Pages.
- **The league server** (`worker/src/index.js`) lives on Cloudflare (free). It stores sign-ups, results, decks and messages, and handles email logins.

Everything is free at league size (about 20 players).

## Setup, about 20 minutes, no command line needed

### 1. Cloudflare: create the server

1. Sign up or log in at dash.cloudflare.com (a free account is fine).
2. **Storage & Databases → D1 → Create database.** Name it `league-sync`.
3. **Workers & Pages → Create → Create Worker.** Name it `league-sync`, click **Deploy**, then **Edit code**.
4. Delete the sample code, paste in the whole contents of `worker/src/index.js`, click **Deploy**.
5. In the Worker, open **Settings → Bindings → Add → D1 database.** Variable name must be exactly `DB`. Pick `league-sync`. Save.
6. **Settings → Variables and Secrets → Add.** Type **Text**, name `ADMIN_EMAILS`, value is the email addresses of the people who run the league, separated by commas, for example `atlas@example.com,jerrod@example.com`. Deploy.
7. Copy the Worker address shown at the top of the Worker page. It looks like `https://league-sync.YOURNAME.workers.dev`.
8. Check it: open that address in a browser. You should see `{"ok":true,"name":"league-sync"}`.

### 2. Tell the website where the server is

Open `config.js` and put the Worker address between the quotes (no trailing slash):

    window.LEAGUE_API = "https://league-sync.YOURNAME.workers.dev";

### 3. GitHub: publish the website

1. Create a new **public** repository (for example `extraordinary-dudes`).
2. Upload `index.html`, `config.js`, `api.js` and `.nojekyll` to the root of the repository. The `worker` folder can go in too. It is not used by the website.
3. **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `(root)` → Save.**
4. After a minute or two the site is live at `https://YOURNAME.github.io/REPO/`. That is the link to send to players.

### 4. First run

1. Open the site and tap **Create account** using an email listed in `ADMIN_EMAILS`. You'll see "(admin)" next to your name and an **Admin** tab.
2. Admin → Season settings: set the Week 1 Monday date and an announcement.
3. Send the link to players. They create an account, go to **Players** to sign up, and you approve them in Admin.

## Good to know

- **Logins:** email and password. Emails are never shown to other players and never sent anywhere. No email is sent by the site, so there is no "forgot password" email. Atlas resets it: Admin → Accounts and password resets → Show accounts → Reset password, then sends the player the temporary password.
- **Admins:** anyone whose email is in `ADMIN_EMAILS` is an admin. Change the list in the Worker settings any time; it applies immediately.
- **Updating the site:** replace `index.html` on GitHub and wait a minute or two. Hard-refresh (or open in a private window) to see the change.
- **Updating the server:** paste the new `worker/src/index.js` into the Worker editor and Deploy. The database tables are created automatically.
- **Free tier:** the site refreshes league data every 20 seconds only while the page is open and visible, which is far below the 100,000 free requests per day.
- **Passwords** are stored salted and hashed (PBKDF2). If Cloudflare ever reports "exceeded CPU" on sign-up or sign-in, lower `ITERS` near the top of `index.js` (for example to 10000) and deploy again.
- **Backups:** D1 → your database → Console or Export gives you a copy of all league data.

## Fonts and art

The headings use the Planewalker font (Pixel Sagas), embedded in the page. It is free for personal use; commercial use needs a licence from the author.
