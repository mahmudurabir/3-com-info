# Free Cloudflare Pages + Cloudflare D1 Deployment Guide (with Hostinger Domain)

Your project now supports **Cloudflare Pages + Cloudflare D1 ($0/month free tier)** without changing any frontend UI code.

---

## Step 1: Connect Your Hostinger Domain to Cloudflare (Free)
1. Sign up for a free account at [dash.cloudflare.com](https://dash.cloudflare.com).
2. Click **Add a site** → enter your domain name → select the **Free** plan.
3. Cloudflare will display **2 Nameservers** (e.g., `ana.ns.cloudflare.com`, `bob.ns.cloudflare.com`).
4. Open your **Hostinger hPanel** → **Domains** → select your domain → **DNS / Nameservers** → **Change Nameservers**.
5. Paste the 2 Cloudflare nameservers and save (DNS propagation usually takes 5–30 minutes).

---

## Step 2: Create the Free Cloudflare D1 Database
Run these commands in your project folder (requires Node.js):

```bash
# 1. Login to Cloudflare
npx wrangler login

# 2. Create the free D1 database
npx wrangler d1 create 3communes-db
```

Copy the `database_id` printed by that command and paste it into `wrangler.toml`:
```toml
database_id = "YOUR_COPIED_DATABASE_ID"
```

Then initialize the tables:
```bash
# 3. Apply the SQL schema to your D1 database
npx wrangler d1 execute 3communes-db --remote --file=./cloudflare/schema.sql
```

---

## Step 3: Deploy as Cloudflare **Pages** (Important!)
> ⚠️ **Important:** In Cloudflare Dashboard, do **NOT** click "Import a repository" under **Workers** (which runs `npx wrangler deploy` and fails with `"Failed: error occurred while running deploy command"`).
> Instead, go to **Compute (Workers & Pages)** → **Create** → scroll down to **"Looking to deploy Pages? Get started"** → **Import an existing Git repository**:
> * **Framework preset**: `Vite`
> * **Build command**: `npm run build`
> * **Build output directory**: `dist`

Or deploy directly from your computer's terminal:
```bash
npm run build
npx wrangler pages deploy dist
```

Then in Cloudflare Dashboard → **3-communes-informatique** → **Settings**:
1. **Variables and Secrets** → add:
   * `JWT_SECRET`: a strong random string (used to sign session cookies)
   * `VITE_GOOGLE_MAPS_API_KEY`: your Google Cloud Maps API key (restrict HTTP referrers to `https://yourdomain.com/*` and `https://*.pages.dev/*` in Google Cloud Console)
2. **Bindings** → **+ Add** → **D1 database**:
   * Variable name: `DB`
   * D1 database: select your database (`3communes-db`)
3. Redeploy (trigger a retry deployment) so the binding and environment variables take effect.
4. **Verify**: Open `https://your-site.pages.dev/api/health` in your browser — it should show `{"ok":true,"runtime":"cloudflare-pages","hasDb":true,"dbReady":true}` (tables and admin accounts are auto-created on first request if empty).

---

## Step 4: Attach Your Hostinger Custom Domain
1. In Cloudflare Dashboard → **Workers & Pages** → **3-communes-informatique** → **Custom domains**.
2. Click **Set up a custom domain** → enter `yourdomain.com` (and optionally `www.yourdomain.com`).
3. Cloudflare automatically configures the DNS records and free SSL/HTTPS certificate.
