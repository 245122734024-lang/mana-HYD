# Mana Hyd — setup guide

## What's in this folder
- `index.html`, `logo.webp` — the public website
- `admin.html` — private page for you (mark solved, delete spam)
- `api/` — backend code (saves reports, upvotes, photos)
- `staticwebapp.config.json` — Azure settings

## A. Upload to GitHub
1. Open your `mana-hyd` repository on github.com.
2. **Do not delete the `.github` folder** (Azure created it; it makes deployment work).
3. Upload everything from this folder (including the `api` folder), replacing old files, and commit to `main`.
   Tip: easiest is GitHub Desktop or VS Code's Source Control, because the web upload page can be awkward with folders.

## B. Create the storage account (one service holds the database tables AND the photos)
Azure portal → Create a resource → **Storage account**
- Resource group: `mana-hyd-rg`
- Name: lowercase letters/numbers only, e.g. `manahydstore01`
- Region: Central India if available, otherwise any
- Performance: Standard · Redundancy: **LRS** (cheapest)
- Leave everything else default → Create.

Then open it → **Security + networking → Access keys** → under key1, click **Show** and copy the **Connection string**.

## C. Give the website its secrets
Azure portal → your Static Web App → **Settings → Environment variables** → Add:

| Name | Value |
|---|---|
| `STORAGE_CONNECTION_STRING` | the connection string you copied |
| `ADMIN_KEY` | a long password you invent (20+ characters). This is your admin login. |
| `IP_SALT` | any random text, e.g. 20 random letters |

Save. Never put these values in GitHub or in chat.

## D. Test
1. Open your `...azurestaticapps.net` site. The map should load with no reports (that's correct).
2. Click **Report Here**, attach a photo, submit. Reload — the report should still be there.
3. Open the site on your phone — you should see the same report.
4. Go to `/admin.html`, log in with your ADMIN_KEY, try Mark solved / Delete.

## If something fails
- GitHub → **Actions** tab shows the deployment log. A red X means the deploy failed; open it and read the error.
- Azure portal → Static Web App → **Functions** shows whether your API deployed.
- Site loads but "Could not load reports": check the three environment variables are saved with exact names.

## How "Mark as Solved" works
1. A visitor opens an issue, taps **Mark as Solved**, and uploads a photo of the fixed problem (plus an optional note).
2. The issue stays **Open** on the public site and shows "waiting for admin approval". The photo is private until you decide.
3. In `/admin.html`, the **Pending approval** tab shows the problem photo and the claimed-fix photo side by side.
   - **Approve solved** → the issue becomes Solved and the "after" photo is shown publicly.
   - **Reject photo** → the photo is deleted and the issue stays Open (someone can try again).
4. **Reopen** on a solved issue removes its "after" photo and makes it Open again.
5. "Mark solved (no photo)" in the admin page is your own override; the public cannot do this.

Limits: 5 solved-photo submissions per network per hour; one pending photo per issue at a time.
