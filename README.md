# Miss Rozy

A voice-based English speaking teacher. You speak, Groq Whisper transcribes,
a LangGraph agent replies with gentle corrections, and a D-ID video avatar
speaks the reply.

## Run locally

```bash
python -m venv .venv && .venv\Scripts\activate
pip install -r requirements.txt
npm install

uvicorn app.main:app --reload --port 8000   # terminal 1: API
npm run dev                                 # terminal 2: open http://localhost:5173
```

Local settings: `.env` (backend: `GROQ_API_KEY`, `CHAT_MODEL`, ...) and
`frontend/.env.local` (`VITE_DID_CLIENT_KEY`, `VITE_DID_AGENT_ID`).

## Deploy to Render (free subdomain, password protected)

The `Dockerfile` builds the frontend and serves it from FastAPI as one service.
`render.yaml` describes that service.

1. Push this repository to GitHub.
2. In Render: **New → Blueprint**, connect the GitHub repo, and pick it.
3. Render asks for the secret values:

   | Variable | Value |
   |---|---|
   | `GROQ_API_KEY` | your Groq key (same as in `.env`) |
   | `DID_CLIENT_KEY` | your D-ID client key (same as `VITE_DID_CLIENT_KEY`) |
   | `DID_AGENT_ID` | your D-ID agent ID (same as `VITE_DID_AGENT_ID`) |
   | `APP_PASSWORD` | a password you choose; anyone using the app needs it |

4. Deploy. The app appears at `https://<service-name>.onrender.com`.
5. **Allow the new address in D-ID.** The client key only works on domains in
   its allowed list, so add `https://<service-name>.onrender.com` to the key's
   allowed domains in D-ID Studio. Otherwise the avatar won't connect.

Open the address and click **Start my lesson**. The browser asks for a password:
enter any username plus `APP_PASSWORD`.

Notes:

- The free plan sleeps after 15 minutes without visitors; the next visit takes
  about a minute to wake up, and conversation memory resets.
- The welcome page, its pictures and scripts are public, so link previews
  (LinkedIn, WhatsApp) work. They hold no keys. The API (`/api/*`, except
  `/api/health` and `/api/session`), `/docs` and `/login` need the password.
- The link-preview tags in `frontend/index.html` use the Render address. Change
  them if the address changes.
- With `ENVIRONMENT=production`, the app refuses to start if `APP_PASSWORD` is empty.
