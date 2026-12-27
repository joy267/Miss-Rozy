
import base64
import binascii
import json
import os
import logging
import secrets
from pathlib import Path
from typing import Any, Literal, get_args

import edge_tts
from dotenv import load_dotenv
from groq import Groq

from fastapi import (
    FastAPI,
    HTTPException,
    File,
    Form,
    Request,
    UploadFile,
    Response,
)
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from langchain_core.messages import HumanMessage


# Load environment before importing the graph.
load_dotenv()

from app.graphs.tutor_graph import tutor_graph


# ==========================================
# 1. APPLICATION CONFIGURATION
# ==========================================

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

app = FastAPI(
    title="Miss Rozy API",
    description="Personal AI English Speaking Teacher",
    version="1.2.0",
)

MAX_AUDIO_SIZE = 25 * 1024 * 1024

ENVIRONMENT = os.getenv("ENVIRONMENT", "development").lower()

# When set, every page and API call asks for this password
# (browser login prompt). Leave unset for local development.
APP_PASSWORD = os.getenv("APP_PASSWORD", "")

if ENVIRONMENT == "production" and not APP_PASSWORD:
    # Fail closed: a public deployment without a password would let
    # anyone spend the Groq and D-ID credits.
    raise RuntimeError(
        "APP_PASSWORD must be set when ENVIRONMENT=production."
    )

# The welcome page, its pictures and scripts are public, so link
# previews (LinkedIn, WhatsApp...) work. They contain no secrets: the
# D-ID key comes from /api/config. Everything that costs money (the
# API) and the API docs stay behind the password.
PROTECTED_PREFIXES = ("/api/", "/docs", "/redoc", "/openapi.json", "/login")

# Reachable without the password inside the protected prefixes.
PUBLIC_PATHS = {"/api/health", "/api/session"}


def path_needs_password(path: str) -> bool:

    if path in PUBLIC_PATHS:
        return False

    return path.startswith(PROTECTED_PREFIXES)


# ==========================================
# 1b. PASSWORD PROTECTION (HTTP Basic Auth)
# ==========================================

def password_is_valid(authorization: str) -> bool:
    """Accept any username; only the password is checked."""

    scheme, _, encoded = authorization.partition(" ")

    if scheme.lower() != "basic" or not encoded:
        return False

    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return False

    _, separator, password = decoded.partition(b":")

    if not separator:
        return False

    return secrets.compare_digest(
        password,
        APP_PASSWORD.encode("utf-8"),
    )


@app.middleware("http")
async def require_password(request: Request, call_next):

    if (
        not APP_PASSWORD
        or not path_needs_password(request.url.path)
        or password_is_valid(request.headers.get("authorization", ""))
    ):
        return await call_next(request)

    return Response(
        content="Miss Rozy is private. Please enter the password.",
        status_code=401,
        headers={
            "WWW-Authenticate": 'Basic realm="Miss Rozy", charset="UTF-8"',
        },
    )

# Must match the <select id="practiceMode"> options in frontend/index.html.
PracticeMode = Literal[
    "everyday_conversation",
    "professional_english",
    "interview_practice",
    "grammar_practice",
    "free_conversation",
]

DEFAULT_PRACTICE_MODE = "everyday_conversation"

VALID_PRACTICE_MODES = set(get_args(PracticeMode))


# Only female Indian-English voices are allowed.
# These are Microsoft English (India) voice IDs.

FEMALE_INDIAN_VOICES = {
    "en-IN-NeerjaExpressiveNeural": {
        "name": "Neerja Expressive",
        "description": "Warm, expressive and friendly"
    },

    "en-IN-NeerjaNeural": {
        "name": "Neerja",
        "description": "Soft, clear and friendly"
    }
}

DEFAULT_TTS_VOICE = "en-IN-NeerjaExpressiveNeural"


# ==========================================
# 2. REQUEST MODELS
# ==========================================

class ChatRequest(BaseModel):

    user_id: str = "local-user"

    conversation_id: str

    message: str = Field(
        min_length=1,
        max_length=4000,
    )

    practice_mode: PracticeMode = DEFAULT_PRACTICE_MODE

    learner_profile: dict[str, Any] = Field(
        default_factory=dict,
    )


class TTSRequest(BaseModel):

    text: str = Field(
        min_length=1,
        max_length=4000,
    )

    voice: str = DEFAULT_TTS_VOICE

    rate: float = Field(
        default=0.92,
        ge=0.75,
        le=1.15,
    )


# ==========================================
# 3. SHARED LANGGRAPH FUNCTION
# ==========================================

def run_tutor(
    user_id: str,
    conversation_id: str,
    message: str,
    practice_mode: str,
    learner_profile: dict[str, Any],
):

    thread_id = f"{user_id}:{conversation_id}"

    result = tutor_graph.invoke(
        {
            "messages": [
                HumanMessage(content=message)
            ],
            "learner_profile": learner_profile,
            "practice_mode": practice_mode,
            "feedback": {},
            "teacher_response": "",
        },
        config={
            "configurable": {
                "thread_id": thread_id
            }
        },
    )

    return result


# ==========================================
# 4. HEALTH CHECK
# ==========================================

@app.get("/api/health")
def health():

    return {
        "status": "healthy",
        "agent": "Miss Rozy",
        "version": "1.2.0",
    }


# ==========================================
# 4b. FRONTEND CONFIG
#     D-ID settings are read from the server's environment at runtime,
#     so the production build contains no keys and is only reachable
#     after the password prompt.
# ==========================================

@app.get("/api/session")
def session(request: Request):
    """Public: tells the page whether the browser is already signed in.

    Answers 200 either way (never a 401), so asking does not pop up
    the browser's password box."""

    return {
        "password_required": bool(APP_PASSWORD),
        "signed_in": (
            not APP_PASSWORD
            or password_is_valid(request.headers.get("authorization", ""))
        ),
    }


@app.get("/login")
def login():
    """Protected: opening it makes the browser ask for the password.

    The browser then sends the password with every later request,
    and this sends the visitor back to the welcome page."""

    return RedirectResponse(url="/?signed_in=1", status_code=303)


@app.get("/api/config")
def frontend_config():

    return {
        "did_client_key": os.getenv("DID_CLIENT_KEY") or None,
        "did_agent_id": os.getenv("DID_AGENT_ID") or None,
    }


# ==========================================
# 5. TEXT CHAT
# ==========================================

@app.post("/api/chat")
def chat(request: ChatRequest):

    try:

        result = run_tutor(
            user_id=request.user_id,
            conversation_id=request.conversation_id,
            message=request.message,
            practice_mode=request.practice_mode,
            learner_profile=request.learner_profile,
        )

        return {
            "agent": "Miss Rozy",
            "conversation_id": request.conversation_id,
            "reply": result["teacher_response"],
            "feedback": result["feedback"],
        }

    except Exception as error:

        logger.exception("Text chat failed")

        raise HTTPException(
            status_code=500,
            detail="Miss Rozy could not process your message.",
        ) from error


# ==========================================
# 6. VOICE INPUT: SPEECH TO TEXT
# ==========================================

@app.post("/api/voice")
def voice_chat(
    user_id: str = Form(...),
    conversation_id: str = Form(...),
    practice_mode: str = Form(DEFAULT_PRACTICE_MODE),
    learner_profile: str = Form("{}"),
    audio: UploadFile = File(...),
):

    try:

        if practice_mode not in VALID_PRACTICE_MODES:

            raise HTTPException(
                status_code=400,
                detail="Invalid practice mode.",
            )

        # Read audio.

        audio_bytes = audio.file.read(
            MAX_AUDIO_SIZE + 1
        )

        if not audio_bytes:

            raise HTTPException(
                status_code=400,
                detail="Audio recording is empty.",
            )

        if len(audio_bytes) > MAX_AUDIO_SIZE:

            raise HTTPException(
                status_code=413,
                detail="Audio file exceeds 25 MB.",
            )

        # Parse learner profile.

        try:

            profile = json.loads(learner_profile)

            if not isinstance(profile, dict):
                raise ValueError("Profile must be an object.")

        except (json.JSONDecodeError, ValueError) as error:

            raise HTTPException(
                status_code=400,
                detail="Invalid learner profile JSON.",
            ) from error

        # Check Groq key.

        groq_api_key = os.getenv("GROQ_API_KEY")

        if not groq_api_key:

            raise HTTPException(
                status_code=503,
                detail="Groq API key is not configured.",
            )

        groq_client = Groq(
            api_key=groq_api_key
        )

        # Speech-to-text.

        transcription = (
            groq_client.audio.transcriptions.create(

                model=os.getenv(
                    "GROQ_STT_MODEL",
                    "whisper-large-v3-turbo",
                ),

                file=(
                    audio.filename or "recording.webm",
                    audio_bytes,
                    audio.content_type or "audio/webm",
                ),

                language="en",
                response_format="json",
                temperature=0,

                prompt=(
                    "English speaking practice conversation. "
                    "The teacher's name is Miss Rozy, spelled R-o-z-y. "
                    "Preserve the speaker's actual words."
                ),
            )
        )

        transcript = transcription.text.strip()

        if not transcript:

            raise HTTPException(
                status_code=400,
                detail="No speech was recognized.",
            )

        # Send transcript to LangGraph.

        result = run_tutor(
            user_id=user_id,
            conversation_id=conversation_id,
            message=transcript,
            practice_mode=practice_mode,
            learner_profile=profile,
        )

        return {
            "agent": "Miss Rozy",
            "transcript": transcript,
            "reply": result["teacher_response"],
            "feedback": result["feedback"],
            "conversation_id": conversation_id,
        }

    except HTTPException:
        raise

    except Exception as error:

        logger.exception("Voice processing failed")

        raise HTTPException(
            status_code=500,
            detail="Voice processing failed. Check server logs.",
        ) from error

    finally:

        try:
            audio.file.close()
        except Exception:
            pass


# ==========================================
# 7. FEMALE VOICE LIST
# ==========================================

@app.get("/api/tts/voices")
def list_tts_voices():

    return {
        "default_voice": DEFAULT_TTS_VOICE,

        "voices": [
            {
                "id": voice_id,
                "name": details["name"],
                "description": details["description"],
                "gender": "female",
                "locale": "en-IN",
            }

            for voice_id, details
            in FEMALE_INDIAN_VOICES.items()
        ],
    }


# ==========================================
# 8. TEXT TO SPEECH
# ==========================================

@app.post("/api/tts")
async def text_to_speech(request: TTSRequest):

    # Only allow female Indian voices.

    if request.voice not in FEMALE_INDIAN_VOICES:

        raise HTTPException(
            status_code=400,
            detail="Only approved female Indian-English voices are available.",
        )

    try:

        # Convert speed into Edge TTS percentage.

        rate_percent = round(
            (request.rate - 1.0) * 100
        )

        rate = f"{rate_percent:+d}%"

        # Generate speech.

        communicator = edge_tts.Communicate(

            text=request.text,

            voice=request.voice,

            rate=rate,

            pitch="+2Hz",

            volume="+0%",
        )

        audio_chunks = []

        async for chunk in communicator.stream():

            if chunk.get("type") == "audio":

                audio_chunks.append(
                    chunk["data"]
                )

        audio_content = b"".join(audio_chunks)

        if not audio_content:

            raise HTTPException(
                status_code=502,
                detail="The voice service returned no audio.",
            )

        return Response(

            content=audio_content,

            media_type="audio/mpeg",

            headers={
                "Cache-Control": "no-store",
            },
        )

    except HTTPException:
        raise

    except Exception as error:

        logger.exception("Text-to-speech failed")

        raise HTTPException(
            status_code=502,
            detail="Could not generate Miss Rozy's voice.",
        ) from error


# ==========================================
# 9. FRONTEND
#    Serves the Vite production build (npm run build -> frontend/dist).
#    Must stay last: the "/" mount catches every path not matched above.
#    In local development, use the Vite dev server on port 5173 instead.
# ==========================================

FRONTEND_DIST = (
    Path(__file__).resolve().parent.parent / "frontend" / "dist"
)

if (FRONTEND_DIST / "index.html").is_file():

    app.mount(
        "/",
        StaticFiles(
            directory=str(FRONTEND_DIST),
            html=True,
        ),
        name="frontend",
    )

else:

    @app.get("/")
    def root():

        return {
            "message": "Welcome to Miss Rozy AI English Teacher!",
            "frontend": "Not built. Run `npm run build`, or use `npm run dev` on port 5173.",
            "documentation": "/docs",
            "health": "/api/health",
        }
