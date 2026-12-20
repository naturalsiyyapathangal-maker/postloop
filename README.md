# Postloop: our own online posting system

Our replacement for Metricool for Naturals, Oil Mill Road, Iyyappanthangal. Everything runs on GitHub's free servers, so no PC needs to stay on.

| Part | Where it runs | Cost |
|---|---|---|
| Website (compose, schedule, see what posted) | GitHub Pages: `https://<github-user>.github.io/postloop/` | free |
| Posting engine (checks every 10 min, posts what is due) | GitHub Actions: `.github/workflows/publish.yml` + `scripts/publish.mjs` | free |
| Schedule | `queue/posts.json` (written by the website and the AI agents) | — |
| Results (links and errors) | `queue/results.json` (written only by the engine) | — |
| Videos and images | `media/` (removed automatically 3 days after posting) | — |

Posts go out through the official APIs: **Instagram** (reel, feed post, story), **Facebook Page** (reel, photo post, story) and **YouTube Shorts**. Nothing is limited per month apart from Meta's own API limits (about 50 Instagram posts a day).

## One-time setup

### 1. Create the repository
Create a **public** repository named `postloop` and upload these files to it. (Public is needed for free GitHub Pages. Anyone with the link can see scheduled posts and media, which become public on Instagram anyway. Keys are never stored in the repository.)

### 2. Turn on the website
Repository → **Settings → Pages** → Source: *Deploy from a branch* → `main`, folder `/ (root)` → Save.
The site will be at `https://<github-user>.github.io/postloop/`.

### 3. Get the Meta key (Instagram and Facebook)
1. Instagram must be a **Business** account linked to the Facebook Page.
2. developers.facebook.com → **Create app** (type *Business*). Add the **Instagram Graph API** and **Facebook Login for Business** products.
3. **Graph API Explorer** → choose your app → *Get User Access Token* with these permissions:
   `pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish, business_management`.
4. Make it long-lived: **Access Token Debugger** → *Extend access token*. Then in the Explorer call `GET /me/accounts` with that token. The `access_token` shown next to the salon's Page is the **Page token** (it doesn't expire). Also note the Page `id`.
5. In the Explorer call `GET /<page-id>?fields=instagram_business_account`. The id it returns is the **Instagram user id**.

Your app can stay in *Development* mode, because only your own Page and Instagram are used.

### 4. Save the keys as secrets
Repository → **Settings → Secrets and variables → Actions → New repository secret**:
- `META_PAGE_TOKEN`: the Page token
- `FB_PAGE_ID`: the Page id
- `IG_USER_ID`: the Instagram user id
- Optional, for YouTube: `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN` (Google Cloud OAuth client with YouTube Data API v3. Get the refresh token once from the OAuth 2.0 Playground with the scope `https://www.googleapis.com/auth/youtube.upload`, using your own client.)

### 5. Turn on the engine
Repository → **Actions** → enable workflows → *Publish due posts* → **Run workflow** once to check it is green.

### 6. Sign in on the website
GitHub → Settings → Developer settings → **Fine-grained tokens** → Generate: repository access *only postloop*, permission **Contents: Read and write**. On the website, open **Settings: GitHub key**, paste it and press Save. Do this once on each phone or computer you use.

## Daily use
- **Website:** choose the video or image → type → networks → caption → date and time → **Schedule post**. It goes out within about 10 minutes of that time (GitHub can start runs a few minutes late).
- **AI agents:** add an entry to `queue/posts.json` and the file to `media/`, then commit:
  `{"id":"2026-12-07-reel","type":"reel","networks":["instagram","facebook"],"caption":"…","media":"media/2026-12-07-reel.mp4","when":"2026-12-07T10:00:00+05:30","by":"agent"}`
- **Problems tab:** shows the error for each network. **Retry failed** re-sends only the networks that failed.

## Good to know
- GitHub pauses scheduled workflows in a repository with no activity for 60 days. Every post creates activity, so this only matters if you stop posting for two months. If it happens, re-enable it on the Actions tab.
- Test the engine without posting anything: `DRY_RUN=1 node scripts/publish.mjs`.
