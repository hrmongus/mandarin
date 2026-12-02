# Mandarin Class Drills

Static single-page app (no build step). Data lives in Supabase (project `mandarin`), reached through the `api` edge function.

- Inside Telegram (Mini App of @cinstina_bot) it signs in with Telegram automatically.
- In a normal browser it asks once for the access key.
- Card uploads/extraction need `ANTHROPIC_API_KEY` set as a Supabase edge function secret.

Deploy: import this repo in Vercel, framework preset "Other", no build command, output directory = root.
