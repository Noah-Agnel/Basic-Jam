# Basic Jam

Listen to the same YouTube music at the same moment on several phones (AirPods, JBL, anything).
One shared room, shared looping queue, everyone controls play/pause/skip/seek.

Files:

| File | What it is |
|---|---|
| `index.html`, `style.css`, `app.js` | The website |
| `config.js` | Your keys (fill in) |
| `supabase.sql` | Database setup, run once in Supabase |

Everything below is free. Total setup: about 15 minutes.

---

## 1. Supabase (live sync), ~5 min

1. Go to https://supabase.com → **Start your project** → sign in with GitHub.
2. **New project**: name `basic-jam`, choose a database password (save it somewhere), region **West EU (Paris)** or closest, Free plan.
3. Wait ~1 minute for it to start.
4. Left menu → **SQL Editor** → **New query** → paste the whole content of `supabase.sql` → **Run**. You should see "Success".
5. Left menu → **Project Settings** → **API** (or **Data API** / **API Keys**). Copy:
   - the **Project URL** (`https://xxxx.supabase.co`)
   - the **anon public** key (or the **publishable** key, `sb_publishable_...`)
6. Put both in `config.js`.

> The free project pauses after about a week with no use. If the site says it can't load the room, open the Supabase dashboard and click **Restore project**.

## 2. YouTube search key (optional, enables typing a song name), ~5 min

Without it, pasting links still works.

1. Go to https://console.cloud.google.com → create a project `basic-jam`.
2. **APIs & Services → Library** → search **YouTube Data API v3** → **Enable**.
3. **APIs & Services → Credentials → Create credentials → API key**. Copy it into `config.js` as `YOUTUBE_API_KEY`.
4. Click the key → **Application restrictions: Websites** → add
   `https://noah-agnel.github.io/*` and `http://localhost:8000/*`.
   **API restrictions** → restrict to YouTube Data API v3. Save.

Free quota: 10,000 units/day; one search costs 100, so about **100 searches per day** for everyone combined. Pasting links costs almost nothing.

## 3. Try it on your Mac

YouTube embeds don't work from a double-clicked file, so run a tiny local server:

```bash
cd ~/Desktop/"Basic Jam"
python3 -m http.server 8000
```

Open http://localhost:8000 in two browser tabs. Pause in one, it should pause in the other.

## 4. Put it online with GitHub Pages, ~5 min

1. On https://github.com → **New repository** → name `basic-jam`, **Public** → Create.
2. **Add file → Upload files** → drag in `index.html`, `style.css`, `app.js`, `config.js` → **Commit**.
3. Repository **Settings → Pages** → Source: **Deploy from a branch**, Branch: `main` / `(root)` → Save.
4. After ~1 minute the site is live at **https://noah-agnel.github.io/basic-jam/** (adjust if your GitHub username differs).

Send that link to your friends. Tip: on iPhone, Safari → Share → **Add to Home Screen** makes it look like an app.

> The keys in `config.js` are designed to be public (the database only allows reading/updating the one room row, and the YouTube key is restricted to your site). Anyone with the link can control the room.

---

## Using it at the gym

- Everyone opens the link, enters a name, taps **Rejoindre la session**.
- Paste a YouTube link or search, tap **Ajouter**. Anyone can play/pause, ±10 s, drag the bar, skip, reorder or remove.
- **Keep the site open with the screen on.** The site asks the phone to stay awake, but if the screen locks or you switch apps, YouTube pauses on that phone. Come back and it re-syncs on its own.
- If an iPhone shows **"Touche ici pour lancer le son"**, tap it once: iOS needs a tap before it lets a site play sound.
- **Mode audio** shrinks the video to the smallest size YouTube allows and darkens the page. YouTube's rules don't allow hiding the player completely, and the video still streams, so it doesn't save much data.
- Some videos (often official music videos) refuse to play on other sites. The app skips them; add another upload of the same song.
- Green dot top-right = connected. Red = reconnecting.

## Your own audio files (no ads, works with the screen locked)

One-time setup: in Supabase → SQL Editor, paste the content of `supabase-storage.sql` and **Run**.

- Tap **📁 Importer des fichiers audio** and pick one or more files (MP3, M4A, AAC, WAV…; max 25 MB each). On iPhone they come from the Files app.
- Each file is added to the queue and saved in **Mes fichiers**, a library everyone shares. Tap **+** to queue it again later, or 🗑 to delete it for everyone.
- YouTube links and files can be mixed in the same queue.
- **Files keep playing with the screen locked**, and the lock screen shows the song with next/previous/±10 s controls (these act for everyone).
- Play/pause from the lock screen or from your AirPods (or taking them out) only pauses **your** phone, so you don't blast music through the speaker or stop everyone. Tap the green banner to rejoin the group.
- Phones cache each file after the first play, so replays use almost no data.
- Free Supabase plan: 1 GB of storage (~200 songs) and a monthly bandwidth allowance; check **Usage** in the Supabase dashboard if you use it a lot.

## How the sync works

The room is one row in Supabase: queue, current song, playing/paused, and "position X at server time T".
Each phone computes where the song should be right now, plays from there, and re-seeks if it drifts more
than 0.6 s. Changes use a version number so two people tapping at once don't overwrite each other.

Reset the room (empty the queue): see the last lines of `supabase.sql`.
