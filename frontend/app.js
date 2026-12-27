import * as did from "@d-id/client-sdk";
import { ChatMode } from "@d-id/client-sdk";

/* ==========================================
   MISS ROZY - D-ID CLIENT SDK FRONTEND
   FastAPI + LangGraph + D-ID live video

   The D-ID session is created only after
   the learner clicks "Start my lesson".
========================================== */

const API_BASE = "";

// Local development reads these from frontend/.env.local.
// In production they come from the server (/api/config) instead,
// so the deployed bundle contains no keys.
const DEV_DID_AGENT_ID =
    import.meta.env.VITE_DID_AGENT_ID || "v2_agt_kYJY6aOT";

const DEV_DID_CLIENT_KEY =
    import.meta.env.VITE_DID_CLIENT_KEY;

async function loadDidConfig() {
    try {
        const response = await fetch(`${API_BASE}/api/config`);

        if (response.ok) {
            const config = await response.json();

            return {
                agentId: config.did_agent_id || DEV_DID_AGENT_ID,
                clientKey: config.did_client_key || DEV_DID_CLIENT_KEY
            };
        }

        console.warn(
            "[Miss Rozy] /api/config returned",
            response.status
        );

    } catch (error) {
        console.warn(
            "[Miss Rozy] Could not load server config:",
            error
        );
    }

    return {
        agentId: DEV_DID_AGENT_ID,
        clientKey: DEV_DID_CLIENT_KEY
    };
}

let agentManager = null;
let agentManagerPromise = null;
let connectPromise = null;

let agentStream = null;
let didConnected = false;
let lessonStarted = false;
let recordingInProgress = false;

// "video": D-ID live avatar. "voice": still picture + /api/tts voice,
// used automatically when D-ID can't connect (e.g. no credits left).
let avatarMode = "video";

let voiceAudio = null;
let voiceAudioUrl = null;

// A fraction of a second of silence. Played on the Start click so
// browsers (Safari especially) allow Miss Rozy's voice to play later.
const SILENT_WAV =
    "data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==";

const WELCOME_MESSAGE =
    "Hello! Welcome to your English classroom. " +
    "I'm Miss Rozy. I'm so happy to practise English with you. " +
    "Let's improve your confidence together. " +
    "How are you feeling today?";

let mediaRecorder = null;
let audioChunks = [];
let audioStream = null;

const conversationId =
    window.crypto?.randomUUID?.() ||
    `conversation-${Date.now()}`;

const $ = (id) => document.getElementById(id);


/* ==========================================
   UI HELPERS
========================================== */

function setStatus(message) {
    const element = $("appStatus");
    if (element) element.textContent = message;
}

function setAvatarStatus(message) {
    const element = $("avatarStatus");
    if (element) element.textContent = message;
}

function setButtonState(id, disabled) {
    const element = $(id);
    if (element) element.disabled = disabled;
}

// Whisper detects the audio format from the file extension,
// so the name must match what MediaRecorder actually produced
// (Safari records audio/mp4, Chrome/Firefox record audio/webm).
function recordingFilename(mimeType) {
    const type = (mimeType || "").toLowerCase();

    if (type.includes("mp4") || type.includes("m4a") || type.includes("aac")) {
        return "learner-recording.mp4";
    }

    if (type.includes("ogg")) {
        return "learner-recording.ogg";
    }

    if (type.includes("wav")) {
        return "learner-recording.wav";
    }

    return "learner-recording.webm";
}

// The learner can talk once the lesson has started and Miss Rozy
// has a way to answer: live video, or voice mode.
function canTalk() {
    return lessonStarted && (avatarMode === "voice" || didConnected);
}

function describeError(error) {
    const parts = [
        error?.message || String(error || "Unknown error")
    ];

    if (error?.kind) parts.push(`kind=${error.kind}`);
    if (error?.httpStatus) parts.push(`HTTP=${error.httpStatus}`);
    if (error?.code) parts.push(`code=${error.code}`);
    if (error?.endpoint) parts.push(`endpoint=${error.endpoint}`);

    return parts.join(" | ");
}


/* ==========================================
   LEARNER SETTINGS
========================================== */

function getSettings() {
    const ids = [
        "englishLevel",
        "practiceMode",
        "topic",
        "goals",
        "background",
        "correctionStyle",
        "teacherStyle"
    ];

    for (const id of ids) {
        if (!$(id)) {
            throw new Error(
                `Missing learning settings field: ${id}`
            );
        }
    }

    return {
        english_level: $("englishLevel").value,
        practice_mode: $("practiceMode").value,
        topic: $("topic").value.trim(),
        goals: $("goals").value.trim(),
        professional_background: $("background").value.trim(),
        correction_preference: $("correctionStyle").value,
        teaching_style: $("teacherStyle").value
    };
}


function saveSettings() {
    try {
        localStorage.setItem(
            "missRozySettings",
            JSON.stringify(getSettings())
        );

        if ($("settingsStatus")) {
            $("settingsStatus").textContent =
                "Your learning preferences have been saved.";
        }

    } catch (error) {
        console.error(
            "[Miss Rozy] Settings save error:",
            error
        );

        if ($("settingsStatus")) {
            $("settingsStatus").textContent =
                error.message || "Unable to save preferences.";
        }
    }
}


function loadSettings() {
    const saved = localStorage.getItem("missRozySettings");

    if (!saved) return;

    try {
        const settings = JSON.parse(saved);

        if ($("englishLevel")) {
            $("englishLevel").value =
                settings.english_level || "B1";
        }

        if ($("practiceMode")) {
            $("practiceMode").value =
                settings.practice_mode ||
                "everyday_conversation";
        }

        if ($("topic")) {
            $("topic").value = settings.topic || "";
        }

        if ($("goals")) {
            $("goals").value = settings.goals || "";
        }

        if ($("background")) {
            $("background").value =
                settings.professional_background || "";
        }

        if ($("correctionStyle")) {
            $("correctionStyle").value =
                settings.correction_preference || "gentle";
        }

        if ($("teacherStyle")) {
            $("teacherStyle").value =
                settings.teaching_style || "friendly";
        }

    } catch (error) {
        console.error(
            "[Miss Rozy] Could not load saved settings:",
            error
        );
    }
}


/* ==========================================
   D-ID VIDEO HELPERS
========================================== */

async function playAvatarVideo() {
    const video = $("agent-video");

    if (!video) {
        throw new Error(
            "Missing #agent-video element in index.html."
        );
    }

    video.autoplay = true;
    video.playsInline = true;

    try {
        await video.play();

    } catch (error) {
        console.warn(
            "[D-ID] Browser blocked autoplay:",
            error
        );

        setAvatarStatus(
            "Avatar connected. Tap the video play button if it does not start."
        );
    }
}


function attachAgentStream(stream) {
    const video = $("agent-video");

    if (!video) {
        console.error("[D-ID] #agent-video was not found.");
        return;
    }

    agentStream = stream;

    video.pause();
    video.removeAttribute("src");
    video.srcObject = stream;

    void playAvatarVideo();
}


function showIdleVideo() {
    const video = $("agent-video");

    const idleVideoUrl =
        agentManager?.agent?.idle_video;

    if (!video) return;

    if (!idleVideoUrl) {
        restoreLiveStream();
        return;
    }

    video.pause();
    video.srcObject = null;
    video.src = idleVideoUrl;

    video.load();

    void playAvatarVideo();
}


function restoreLiveStream() {
    const video = $("agent-video");

    if (!video || !agentStream) return;

    video.pause();
    video.removeAttribute("src");
    video.srcObject = agentStream;

    void playAvatarVideo();
}


/* ==========================================
   CREATE D-ID AGENT MANAGER

   This only happens after Start Lesson.
========================================== */


async function createDidAgentManager() {

    if (agentManager) {
        return agentManager;
    }

    if (agentManagerPromise) {
        return agentManagerPromise;
    }

    const video = $("agent-video");

    if (!video) {
        throw new Error(
            "The #agent-video element is missing from index.html."
        );
    }

    agentManagerPromise = (async () => {

        const { agentId, clientKey } = await loadDidConfig();

        if (!clientKey) {
            throw new Error(
                "D-ID client key is missing. Set DID_CLIENT_KEY on the server " +
                "(or VITE_DID_CLIENT_KEY in frontend/.env.local for local dev)."
            );
        }

        return did.createAgentManager(
            agentId,
            {
                auth: {
                    type: "key",
                    clientKey
                },

                // Expressive V4 requires Functional mode.
                mode: ChatMode.Functional,

                debug: true,

                callbacks: {

                    onSrcObjectReady(stream) {

                        console.log(
                            "[D-ID] Live video stream received."
                        );

                        video.srcObject = stream;

                        video.autoplay = true;
                        video.playsInline = true;

                        video.play().catch(error => {
                            console.warn(
                                "Video autoplay was blocked:",
                                error
                            );
                        });

                    },

                    onConnectionStateChange(state, reason) {

                        console.log(
                            "[D-ID] Connection:",
                            state,
                            reason || ""
                        );

                        if (avatarMode === "voice") return;

                        didConnected = state === "connected";

                        if (state === "connecting") {
                            setAvatarStatus(
                                "Connecting to Miss Rozy..."
                            );
                        }

                        if (state === "connected") {
                            setAvatarStatus(
                                "Miss Rozy is connected and ready!"
                            );
                        }

                        if (
                            state === "disconnected" ||
                            state === "closed"
                        ) {
                            didConnected = false;
                            setAvatarStatus(
                                "Miss Rozy disconnected."
                            );
                        }
                    },

                    onVideoStateChange(state) {

                        console.log(
                            "[D-ID] Video state:",
                            state
                        );

                        if (avatarMode === "voice") return;

                        if (state === "START") {
                            setAvatarStatus(
                                "Miss Rozy is speaking..."
                            );
                        }

                        if (state === "STOP") {
                            setAvatarStatus(
                                "Your turn! Speak when ready."
                            );
                        }
                    },

                    onError(error, errorData) {

                        console.error(
                            "[D-ID] Error:",
                            error,
                            errorData
                        );

                        // Errors while connecting are handled by startLesson
                        // (it switches to voice mode). Keep raw D-ID messages
                        // such as "not enough credits" off the learner's screen.
                        if (!lessonStarted || avatarMode === "voice") return;

                        setStatus(
                            "Miss Rozy's video had a problem. " +
                            "Your next reply will use her voice if it continues."
                        );
                    },

                    onModeChange(mode) {

                        console.log(
                            "[D-ID] Active chat mode:",
                            mode
                        );

                    }
                }
            }
        );

    })();

    try {

        agentManager = await agentManagerPromise;

        console.log(
            "[D-ID] Expressive V4 AgentManager created."
        );

        console.log(
            "[D-ID] Agent type:",
            agentManager.agent?.avatar?.type
        );

        return agentManager;

    } catch (error) {

        agentManagerPromise = null;
        agentManager = null;

        throw error;
    }
}



/* ==========================================
   CONNECT D-ID ON BUTTON CLICK
========================================== */

async function connectDidAgent() {
    if (agentManager && didConnected) {
        return agentManager;
    }

    if (connectPromise) {
        return connectPromise;
    }

    connectPromise = (async () => {
        const manager = await createDidAgentManager();

        setAvatarStatus(
            "Opening Miss Rozy's live video session..."
        );

        setStatus(
            "Connecting to D-ID. This can take a few seconds..."
        );

        await manager.connect();

        didConnected =
            manager.getConnectionState() === "connected";

        if (!didConnected) {
            throw new Error(
                `D-ID connection state is '${manager.getConnectionState()}'.`
            );
        }

        await playAvatarVideo();

        return manager;
    })();

    try {
        return await connectPromise;

    } catch (error) {
        didConnected = false;

        console.error(
            "[D-ID] connect() failed:",
            error
        );

        throw error;

    } finally {
        connectPromise = null;
    }
}


/* ==========================================
   SPEAK THROUGH THE D-ID AVATAR
========================================== */

async function speakWithMissRozy(text) {
    if (
        typeof text !== "string" ||
        !text.trim()
    ) {
        throw new Error(
            "Miss Rozy received an empty response."
        );
    }

    const manager = await connectDidAgent();

    if (!didConnected) {
        throw new Error(
            "Miss Rozy's video session is not connected."
        );
    }

    console.log("[D-ID] Speaking:", text);

    await manager.speak({
        type: "text",
        input: text.trim()
    });
}


/* ==========================================
   VOICE-ONLY FALLBACK
   Still picture + server text-to-speech (/api/tts),
   used when the D-ID live video is unavailable.
========================================== */

function primeVoiceAudio() {
    // Must run synchronously inside a click handler.
    if (!voiceAudio) {
        voiceAudio = new Audio();
    }

    voiceAudio.src = SILENT_WAV;
    voiceAudio.play().catch(() => {});
}


function setVoiceSpeaking(speaking) {
    $("avatarImage")?.classList.toggle("speaking", speaking);
}


function enterVoiceMode(reason) {
    if (avatarMode === "voice") return;

    avatarMode = "voice";
    didConnected = false;

    console.warn(
        "[Miss Rozy] Live video unavailable, switching to voice mode:",
        reason
    );

    const video = $("agent-video");
    const image = $("avatarImage");

    if (video) {
        video.pause();
        video.srcObject = null;
        video.hidden = true;
    }

    if (image) {
        image.hidden = false;
    }

    // Close any half-open D-ID session quietly.
    const manager = agentManager;

    agentManager = null;
    agentManagerPromise = null;

    if (manager) {
        Promise.resolve()
            .then(() => manager.disconnect())
            .catch(() => {});
    }
}


async function speakWithVoice(text) {
    // Generating the voice takes a few seconds; show that she's on it.
    setAvatarStatus("Miss Rozy is thinking...");

    const response = await fetch(
        `${API_BASE}/api/tts`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                text: text.trim().slice(0, 4000)
            })
        }
    );

    if (!response.ok) {
        throw new Error(
            `Voice service error (${response.status}): ` +
            await response.text()
        );
    }

    const audioBlob = await response.blob();

    if (!voiceAudio) {
        voiceAudio = new Audio();
    }

    if (voiceAudioUrl) {
        URL.revokeObjectURL(voiceAudioUrl);
    }

    voiceAudioUrl = URL.createObjectURL(audioBlob);
    voiceAudio.src = voiceAudioUrl;

    setVoiceSpeaking(true);
    setAvatarStatus("Miss Rozy is speaking...");

    // Never leave the buttons stuck if playback stalls.
    const maxWaitMs = 15000 + text.length * 120;

    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, maxWaitMs);

            voiceAudio.onended = () => {
                clearTimeout(timer);
                resolve();
            };

            voiceAudio.onerror = () => {
                clearTimeout(timer);
                reject(new Error("Could not play Miss Rozy's voice."));
            };

            voiceAudio.play().catch((error) => {
                clearTimeout(timer);
                reject(error);
            });
        });

    } catch (error) {
        if (error?.name === "NotAllowedError") {
            throw new Error(
                "Your browser blocked the sound. Miss Rozy's reply is " +
                "written below. Click the page once, then keep talking."
            );
        }

        throw error;

    } finally {
        voiceAudio.onended = null;
        voiceAudio.onerror = null;
        setVoiceSpeaking(false);
    }
}


// Speak through the live avatar when possible; otherwise use voice mode.
async function speak(text) {
    if (avatarMode === "video") {
        try {
            await speakWithMissRozy(text);
            return;

        } catch (error) {
            enterVoiceMode(describeError(error));
        }
    }

    await speakWithVoice(text);
}


/* ==========================================
   START LESSON
========================================== */

async function startLesson() {
    const startButton = $("startLesson");

    // Unlock audio while we are still inside the click.
    primeVoiceAudio();

    setButtonState("startLesson", true);
    setButtonState("recordButton", true);

    try {
        saveSettings();
        getSettings();

    } catch (error) {
        setStatus(describeError(error));
        setButtonState("startLesson", false);
        return;
    }

    setStatus("Connecting to Miss Rozy...");

    setAvatarStatus(
        "Preparing your English teacher..."
    );

    // 1. Try the live video avatar; fall back to voice mode.
    try {
        await connectDidAgent();

        if (!didConnected) {
            throw new Error(
                "D-ID did not establish a live video connection."
            );
        }

    } catch (error) {
        enterVoiceMode(describeError(error));
    }

    lessonStarted = true;

    if (startButton) {
        startButton.textContent = "Lesson started";
    }

    if (avatarMode === "voice") {
        setAvatarStatus("Miss Rozy is ready to talk with you!");
        setStatus("Voice mode: Miss Rozy will speak her replies.");
    } else {
        setAvatarStatus("Miss Rozy is ready for your lesson!");
        setStatus("Your English lesson has started.");
    }

    // 2. Welcome message (played only after the learner clicks Start).
    try {
        await speak(WELCOME_MESSAGE);

        setAvatarStatus("Your turn! Speak when you're ready.");

    } catch (error) {
        console.error(
            "[Miss Rozy] Welcome message failed:",
            error
        );

        setStatus(describeError(error));

    } finally {
        setButtonState("recordButton", !canTalk());
    }
}


/* ==========================================
   MICROPHONE RECORDING
========================================== */

async function startRecording() {
    if (!canTalk()) {
        setStatus(
            "Please start your lesson first."
        );

        return;
    }

    if (recordingInProgress) return;

    try {
        if (!navigator.mediaDevices?.getUserMedia) {
            throw new Error(
                "Microphone access requires HTTPS or localhost."
            );
        }

        audioStream =
            await navigator.mediaDevices.getUserMedia({
                audio: true
            });

        audioChunks = [];

        const supportedTypes = [
            "audio/webm;codecs=opus",
            "audio/webm",
            "audio/mp4"
        ];

        const mimeType = supportedTypes.find(
            type => MediaRecorder.isTypeSupported(type)
        );

        const options = mimeType ? { mimeType } : {};

        mediaRecorder = new MediaRecorder(
            audioStream,
            options
        );

        mediaRecorder.ondataavailable = (event) => {
            if (event.data?.size > 0) {
                audioChunks.push(event.data);
            }
        };

        mediaRecorder.onerror = (event) => {
            console.error(
                "[Microphone] Recording error:",
                event.error
            );

            setStatus(
                "Microphone recording failed. Please try again."
            );
        };

        mediaRecorder.onstop = sendAudioToBackend;

        mediaRecorder.start();

        recordingInProgress = true;

        setButtonState("recordButton", true);
        setButtonState("stopButton", false);

        setAvatarStatus(
            "I'm listening. Please speak..."
        );

        setStatus(
            "Listening... Speak naturally."
        );

    } catch (error) {
        if (audioStream) {
            audioStream.getTracks().forEach(
                track => track.stop()
            );

            audioStream = null;
        }

        recordingInProgress = false;

        console.error(
            "[Microphone] Access error:",
            error
        );

        setStatus(
            error.message ||
            "Microphone access failed. Allow microphone permission."
        );

        setButtonState("recordButton", false);
        setButtonState("stopButton", true);
    }
}


function stopRecording() {
    if (
        !mediaRecorder ||
        mediaRecorder.state !== "recording"
    ) {
        return;
    }

    setButtonState("recordButton", true);
    setButtonState("stopButton", true);

    setStatus(
        "Processing your speech..."
    );

    mediaRecorder.stop();

    if (audioStream) {
        audioStream.getTracks().forEach(
            track => track.stop()
        );

        audioStream = null;
    }
}


/* ==========================================
   SEND AUDIO TO FASTAPI / LANGGRAPH
========================================== */

async function sendAudioToBackend() {
    try {
        const audioType =
            mediaRecorder?.mimeType ||
            audioChunks[0]?.type ||
            "audio/webm";

        const audioBlob = new Blob(
            audioChunks,
            { type: audioType }
        );

        if (!audioBlob.size) {
            throw new Error(
                "No audio was recorded. Please try again."
            );
        }

        const settings = getSettings();

        const formData = new FormData();

        formData.append(
            "user_id",
            "miss-rozy-user"
        );

        formData.append(
            "conversation_id",
            conversationId
        );

        formData.append(
            "practice_mode",
            settings.practice_mode
        );

        formData.append(
            "learner_profile",
            JSON.stringify(settings)
        );

        formData.append(
            "audio",
            audioBlob,
            recordingFilename(audioType)
        );

        setStatus(
            "Sending your speech to Miss Rozy..."
        );

        const response = await fetch(
            `${API_BASE}/api/voice`,
            {
                method: "POST",
                body: formData
            }
        );

        if (!response.ok) {
            const errorText = await response.text();

            throw new Error(
                `Backend error (${response.status}): ${errorText}`
            );
        }

        const data = await response.json();

        const transcript =
            data.transcript ||
            "Speech transcription unavailable.";

        const teacherReply =
            data.reply ||
            data.agent ||
            "";

        if ($("userMessage")) {
            $("userMessage").textContent = transcript;
        }

        if ($("teacherMessage")) {
            $("teacherMessage").textContent =
                teacherReply || "No response received.";
        }

        if (!teacherReply.trim()) {
            throw new Error(
                "LangGraph returned an empty teaching response."
            );
        }

        setStatus(
            "Miss Rozy is preparing her response..."
        );

        await speak(teacherReply);

        setAvatarStatus(
            "Your turn! Speak when you're ready."
        );

        setStatus(
            "Your turn! Start speaking when ready."
        );

    } catch (error) {
        console.error(
            "[Voice conversation] Error:",
            error
        );

        setStatus(
            describeError(error)
        );

    } finally {
        recordingInProgress = false;

        if (audioStream) {
            audioStream.getTracks().forEach(
                track => track.stop()
            );

            audioStream = null;
        }

        audioChunks = [];

        setButtonState(
            "recordButton",
            !canTalk()
        );

        setButtonState("stopButton", true);
    }
}


/* ==========================================
   CLEANUP
========================================== */

window.addEventListener("beforeunload", () => {
    if (audioStream) {
        audioStream.getTracks().forEach(
            track => track.stop()
        );
    }

    if (agentManager) {
        void agentManager.disconnect();
    }
});


/* ==========================================
   INITIALISE UI
   NO D-ID SESSION UNTIL START CLICK
========================================== */

function initialiseMissRozy() {
    loadSettings();

    $("saveSettings")?.addEventListener(
        "click",
        saveSettings
    );

    $("startLesson")?.addEventListener(
        "click",
        startLesson
    );

    $("recordButton")?.addEventListener(
        "click",
        startRecording
    );

    $("stopButton")?.addEventListener(
        "click",
        stopRecording
    );

    setButtonState("recordButton", true);
    setButtonState("stopButton", true);

    setAvatarStatus(
        "Miss Rozy is waiting. Start your lesson when ready."
    );

    setStatus(
        "Your classroom is ready."
    );

    console.log(
        "[Miss Rozy] Frontend ready. " +
        "D-ID session has not been created."
    );
}


if (document.readyState === "loading") {
    document.addEventListener(
        "DOMContentLoaded",
        initialiseMissRozy,
        { once: true }
    );
} else {
    initialiseMissRozy();
}
