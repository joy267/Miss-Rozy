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

                        setStatus(
                            error?.message ||
                            "D-ID encountered an error."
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
   START LESSON
========================================== */

async function startLesson() {
    const startButton = $("startLesson");

    setButtonState("startLesson", true);
    setButtonState("recordButton", true);

    try {
        saveSettings();
        getSettings();

        setStatus("Connecting to Miss Rozy...");

        setAvatarStatus(
            "Preparing your English teacher..."
        );

        const manager = await connectDidAgent();

        if (!didConnected) {
            throw new Error(
                "D-ID did not establish a live video connection."
            );
        }

        lessonStarted = true;

        setButtonState("recordButton", false);

        if (startButton) {
            startButton.textContent = "Lesson started";
        }

        setAvatarStatus(
            "Miss Rozy is ready for your lesson!"
        );

        setStatus(
            "Your English lesson has started."
        );

        // Welcome message is played only after the user clicks Start.
        await manager.speak({
            type: "text",
            input:
                "Hello! Welcome to your English classroom. " +
                "I'm Miss Rozy. I'm so happy to practise English with you. " +
                "Let's improve your confidence together. " +
                "How are you feeling today?"
        });

    } catch (error) {
        lessonStarted = false;

        const details = describeError(error);

        console.error(
            "[Miss Rozy] Could not start lesson:",
            error
        );

        setStatus(details);

        setAvatarStatus(
            "Unable to connect. Please check the error and try again."
        );

        setButtonState("startLesson", false);
        setButtonState("recordButton", true);

        if (startButton) {
            startButton.textContent = "Start my lesson";
        }
    }
}


/* ==========================================
   MICROPHONE RECORDING
========================================== */

async function startRecording() {
    if (!lessonStarted || !didConnected) {
        setStatus(
            "Please start your lesson and connect Miss Rozy first."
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

        await speakWithMissRozy(teacherReply);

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
            !(lessonStarted && didConnected)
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
