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

let audioStream = null;   // microphone, kept open for the whole lesson

// Resolves when the D-ID avatar finishes speaking (video mode).
let videoSpeechWaiter = null;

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

// Once the lesson has started the learner can always talk:
// if the live video drops, speak() falls back to voice mode.
function canTalk() {
    return lessonStarted;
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

                            videoSpeechWaiter?.();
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


// Resolves when the avatar's video reports STOP, or after a timeout
// based on the text length, so the conversation never gets stuck.
function waitForAvatarToFinish(text) {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);

            if (videoSpeechWaiter === done) {
                videoSpeechWaiter = null;
            }

            resolve();
        };

        const timer = setTimeout(done, 8000 + text.length * 90);

        videoSpeechWaiter = done;
    });
}


// Speak through the live avatar when possible; otherwise use voice mode.
// Resolves only after Miss Rozy has finished talking, so the
// microphone doesn't pick up her voice.
async function speak(text) {
    if (avatarMode === "video") {
        try {
            const finished = waitForAvatarToFinish(text);

            await speakWithMissRozy(text);
            await finished;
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

/* ==========================================
   SIGN IN
   The welcome page is public; lessons need the
   password. Opening /login makes the browser ask
   for it once, then it is sent with every request.
========================================== */

// null = not checked yet (treated as signed in, the API still checks).
let needsSignIn = null;

async function checkSignIn() {
    try {
        const response = await fetch(`${API_BASE}/api/session`, {
            cache: "no-store"
        });

        if (!response.ok) {
            return;
        }

        const session = await response.json();
        needsSignIn = Boolean(
            session.password_required && !session.signed_in
        );

    } catch (error) {
        console.warn("[Miss Rozy] Could not check sign-in:", error);
    }
}

function showSignedInMessage() {
    const params = new URLSearchParams(window.location.search);

    if (!params.has("signed_in")) {
        return;
    }

    // Tidy the address bar so a shared link stays clean.
    params.delete("signed_in");
    const query = params.toString();
    window.history.replaceState(
        null,
        "",
        window.location.pathname + (query ? `?${query}` : "") + window.location.hash
    );

    setStatus("You're signed in. Click \"Start my lesson\" to begin.");
}

async function startLesson() {
    const startButton = $("startLesson");

    if (needsSignIn) {
        setStatus("Please enter the password to start your lesson...");
        window.location.assign("/login");
        return;
    }

    // Unlock audio and ask for the microphone while we are still
    // inside the click (browsers require a gesture for both).
    primeVoiceAudio();
    prepareAudioContext();
    requestMicrophone().catch(() => {
        // Reported by startConversation() after the welcome.
    });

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
    }

    // 3. Hands-free from here: listen, reply, listen again.
    await startConversation();
}


/* ==========================================
   HANDS-FREE CONVERSATION
   Listen -> notice when the learner pauses -> send -> Miss Rozy
   replies -> listen again. Turn-based: the microphone is not used
   while Miss Rozy speaks, so her voice from the speakers is never
   sent as the learner's.
========================================== */

const VAD = {
    checkEveryMs: 50,
    minThreshold: 0.012,    // quietest level (RMS) that can count as speech
    noiseMultiplier: 2.5,   // speech must be this much louder than the room
    startSpeechMs: 200,     // this much voice before a turn counts as started
    minSpeechMs: 450,       // shorter sounds (coughs, clicks) are ignored
    endSilenceMs: 1300,     // a pause this long ends the learner's turn
    maxTurnMs: 45000,       // send anyway after this long
    idleRestartMs: 20000    // restart the idle recording to keep it small
};

let conversationActive = false;
let turnState = "idle";     // idle | listening | processing | speaking
let currentTurn = null;
let vadTimer = null;

let audioContext = null;
let analyser = null;
let levelBuffer = null;
let micPromise = null;
let noiseFloor = 0.004;     // learned background level of the room


// Must run synchronously inside a click (browsers require a gesture).
function prepareAudioContext() {
    const AudioContextClass =
        window.AudioContext || window.webkitAudioContext;

    if (!AudioContextClass) return;

    if (!audioContext) {
        audioContext = new AudioContextClass();
    }

    if (audioContext.state === "suspended") {
        void audioContext.resume();
    }
}


function requestMicrophone() {
    if (micPromise) return micPromise;

    if (!navigator.mediaDevices?.getUserMedia) {
        return Promise.reject(
            new Error("Microphone access requires HTTPS or localhost.")
        );
    }

    micPromise = navigator.mediaDevices
        .getUserMedia({
            audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true
            }
        })
        .then((stream) => {
            audioStream = stream;
            return stream;
        })
        .catch((error) => {
            micPromise = null;
            throw error;
        });

    return micPromise;
}


function ensureAnalyser() {
    if (analyser || !audioContext || !audioStream) return;

    const source = audioContext.createMediaStreamSource(audioStream);

    analyser = audioContext.createAnalyser();
    analyser.fftSize = 1024;
    levelBuffer = new Float32Array(analyser.fftSize);

    source.connect(analyser);
}


function readMicLevel() {
    analyser.getFloatTimeDomainData(levelBuffer);

    let sum = 0;

    for (const sample of levelBuffer) {
        sum += sample * sample;
    }

    return Math.sqrt(sum / levelBuffer.length);
}


function showMicLevel(level) {
    const bar = $("micLevel");

    if (bar) {
        bar.style.width =
            `${Math.min(100, Math.round(Math.sqrt(level) * 250))}%`;
    }
}


function microphoneErrorMessage(error) {
    if (error?.name === "NotAllowedError") {
        return "Microphone access is blocked. Click the icon next to the " +
            "web address, allow the microphone, then click Resume conversation.";
    }

    if (error?.name === "NotFoundError") {
        return "No microphone was found. Connect one, then click " +
            "Resume conversation.";
    }

    return describeError(error);
}


function pickRecordingMimeType() {
    const supportedTypes = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4"
    ];

    return supportedTypes.find(
        type => MediaRecorder.isTypeSupported(type)
    );
}


function updateConversationButtons() {
    const button = $("recordButton");

    if (button) {
        button.innerHTML = conversationActive
            ? '<span class="button-icon">⏸</span> Pause conversation'
            : '<span class="button-icon">🎙</span> Resume conversation';

        button.disabled = !canTalk();
    }

    setButtonState("stopButton", turnState !== "listening");
}


function showPausedState() {
    showMicLevel(0);
    setAvatarStatus("Conversation paused.");
    setStatus("Click Resume conversation when you're ready to talk again.");
    updateConversationButtons();
}


function startListening() {
    if (
        !conversationActive ||
        turnState !== "idle" ||
        !audioStream
    ) {
        return;
    }

    ensureAnalyser();

    const mimeType = pickRecordingMimeType();

    const recorder = new MediaRecorder(
        audioStream,
        mimeType ? { mimeType } : {}
    );

    const turn = {
        recorder,
        chunks: [],
        startedAt: performance.now(),
        speechMs: 0,
        silenceMs: 0,
        speaking: false,
        reason: null
    };

    recorder.ondataavailable = (event) => {
        if (event.data?.size > 0) {
            turn.chunks.push(event.data);
        }
    };

    recorder.onerror = (event) => {
        console.error("[Microphone] Recording error:", event.error);
    };

    recorder.onstop = () => {
        void finishTurn(turn);
    };

    currentTurn = turn;
    turnState = "listening";

    recorder.start(250);

    setAvatarStatus("🎙 Listening... speak whenever you're ready.");
    setStatus("Miss Rozy is listening.");
    updateConversationButtons();

    clearInterval(vadTimer);

    vadTimer = setInterval(
        () => checkVoiceActivity(turn),
        VAD.checkEveryMs
    );
}


function checkVoiceActivity(turn) {
    if (currentTurn !== turn || turn.recorder.state !== "recording") {
        return;
    }

    // Without level data, only "I'm done speaking" ends a turn.
    if (!analyser) return;

    const step = VAD.checkEveryMs;
    const elapsed = performance.now() - turn.startedAt;
    const level = readMicLevel();

    showMicLevel(level);

    const threshold = Math.max(
        VAD.minThreshold,
        noiseFloor * VAD.noiseMultiplier
    );

    if (level > threshold) {
        turn.speechMs += step;
        turn.silenceMs = 0;

        // A constant loud noise slowly raises the floor instead of
        // being treated as endless speech.
        if (!turn.speaking) {
            noiseFloor = noiseFloor * 0.995 + level * 0.005;
        }

        if (!turn.speaking && turn.speechMs >= VAD.startSpeechMs) {
            turn.speaking = true;
            setAvatarStatus("🎙 I'm listening...");
        }

    } else {
        turn.silenceMs += step;
        noiseFloor = noiseFloor * 0.9 + level * 0.1;

        if (!turn.speaking) {
            turn.speechMs = Math.max(0, turn.speechMs - step);
        }
    }

    if (turn.speaking && turn.silenceMs >= VAD.endSilenceMs) {
        endTurn(turn, "pause");
    } else if (turn.speaking && elapsed >= VAD.maxTurnMs) {
        endTurn(turn, "max-length");
    } else if (!turn.speaking && elapsed >= VAD.idleRestartMs) {
        endTurn(turn, "idle");
    }
}


function endTurn(turn, reason) {
    if (currentTurn !== turn || turn.reason) return;

    turn.reason = reason;

    clearInterval(vadTimer);
    vadTimer = null;

    showMicLevel(0);
    setButtonState("stopButton", true);

    if (turn.recorder.state === "recording") {
        turn.recorder.stop(); // continues in finishTurn via onstop
    } else {
        void finishTurn(turn);
    }
}


async function finishTurn(turn) {
    if (currentTurn !== turn) return;

    currentTurn = null;

    const manual = turn.reason === "manual";
    const tooShort = turn.speechMs < VAD.minSpeechMs;

    // Nothing worth sending: silence, a cough, or the learner paused.
    if (
        turn.reason === "idle" ||
        turn.reason === "cancel" ||
        (!manual && tooShort)
    ) {
        turnState = "idle";
        resumeListeningSoon(0);
        return;
    }

    const mimeType =
        turn.recorder.mimeType ||
        turn.chunks[0]?.type ||
        "audio/webm";

    const audioBlob = new Blob(turn.chunks, { type: mimeType });

    if (!audioBlob.size) {
        turnState = "idle";
        resumeListeningSoon(0);
        return;
    }

    await handleLearnerTurn(audioBlob, mimeType);
}


function resumeListeningSoon(delayMs) {
    setTimeout(() => {
        if (conversationActive && turnState === "idle") {
            startListening();
        } else if (!conversationActive && turnState === "idle") {
            showPausedState();
        }
    }, delayMs);
}


/* ==========================================
   SEND THE LEARNER'S TURN TO FASTAPI / LANGGRAPH
========================================== */

async function handleLearnerTurn(audioBlob, mimeType) {
    turnState = "processing";
    updateConversationButtons();

    setAvatarStatus("Miss Rozy is thinking...");
    setStatus("Sending your speech to Miss Rozy...");

    let resumeDelayMs = 400;

    try {
        const settings = getSettings();

        const formData = new FormData();

        formData.append("user_id", "miss-rozy-user");
        formData.append("conversation_id", conversationId);
        formData.append("practice_mode", settings.practice_mode);
        formData.append("learner_profile", JSON.stringify(settings));
        formData.append("audio", audioBlob, recordingFilename(mimeType));

        const response = await fetch(
            `${API_BASE}/api/voice`,
            {
                method: "POST",
                body: formData
            }
        );

        if (!response.ok) {
            let detail = "";

            try {
                detail = (await response.json()).detail || "";
            } catch {
                detail = response.statusText;
            }

            if (response.status === 400 && /no speech/i.test(detail)) {
                setStatus("I didn't catch that. Please say it again.");
                return;
            }

            throw new Error(
                `Backend error (${response.status}): ${detail}`
            );
        }

        const data = await response.json();

        const transcript =
            data.transcript ||
            "Speech transcription unavailable.";

        const teacherReply = data.reply || "";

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

        turnState = "speaking";

        setStatus(
            avatarMode === "voice"
                ? "Voice mode: Miss Rozy is replying."
                : "Miss Rozy is replying."
        );

        await speak(teacherReply);

        setStatus(
            conversationActive
                ? "Your turn! Just start talking."
                : "Conversation paused. Click Resume conversation to continue."
        );

    } catch (error) {
        console.error("[Conversation] Error:", error);

        setStatus(describeError(error));
        resumeDelayMs = 2000;

    } finally {
        turnState = "idle";
        updateConversationButtons();
        resumeListeningSoon(resumeDelayMs);
    }
}


/* ==========================================
   CONVERSATION CONTROLS
========================================== */

async function startConversation() {
    conversationActive = true;
    updateConversationButtons();

    try {
        await requestMicrophone();

    } catch (error) {
        console.error("[Microphone] Access error:", error);

        conversationActive = false;
        updateConversationButtons();

        setAvatarStatus("Miss Rozy can't hear you yet.");
        setStatus(microphoneErrorMessage(error));
        return;
    }

    ensureAnalyser();
    startListening();
}


function pauseConversation() {
    conversationActive = false;
    updateConversationButtons();

    if (currentTurn) {
        endTurn(currentTurn, "cancel"); // discards; then shows paused
    } else if (turnState === "idle") {
        showPausedState();
    } else {
        setStatus("The conversation will pause after Miss Rozy's reply.");
    }
}


function resumeConversation() {
    prepareAudioContext(); // inside the click

    if (turnState !== "idle") {
        conversationActive = true;
        updateConversationButtons();
        setStatus("Miss Rozy will listen again after she finishes.");
        return;
    }

    void startConversation();
}


function toggleConversation() {
    if (conversationActive) {
        pauseConversation();
    } else {
        resumeConversation();
    }
}


// "I'm done speaking": send now without waiting for the pause.
function finishSpeakingNow() {
    if (currentTurn) {
        endTurn(currentTurn, "manual");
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

    if (audioContext) {
        void audioContext.close();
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
        toggleConversation
    );

    $("stopButton")?.addEventListener(
        "click",
        finishSpeakingNow
    );

    setButtonState("recordButton", true);
    setButtonState("stopButton", true);

    setAvatarStatus(
        "Miss Rozy is waiting. Start your lesson when ready."
    );

    setStatus(
        "Your classroom is ready."
    );

    showSignedInMessage();
    checkSignIn();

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
