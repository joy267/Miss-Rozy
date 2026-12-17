
import os
from typing import Annotated, Any
from typing_extensions import TypedDict

from dotenv import load_dotenv
from pydantic import BaseModel, Field

from langchain_groq import ChatGroq
from langchain_core.messages import (
    AIMessage,
    AnyMessage,
    SystemMessage,
)

from langgraph.graph import StateGraph, START, END
from langgraph.graph.message import add_messages
from langgraph.checkpoint.memory import InMemorySaver


load_dotenv()

# ------------------------------------
# 1. Configure LLM
# ------------------------------------

model_name = os.getenv("CHAT_MODEL")

if not model_name:
    raise ValueError("CHAT_MODEL is missing from .env")

llm = ChatGroq(
    model=model_name,
    temperature=0,
    max_retries=2
)

# ------------------------------------
# 2. Define structured tutor output
# ------------------------------------

class TutorResponse(BaseModel):

    response: str = Field(
        description="Natural conversational teacher response"
    )

    corrected_sentence: str | None = None

    natural_sentence: str | None = None

    explanation: str | None = None

    follow_up_question: str = Field(
        description="One relevant question for the learner"
    )


structured_llm = llm.with_structured_output(TutorResponse)

# ------------------------------------
# 3. Define graph state
# ------------------------------------

class TutorState(TypedDict):

    messages: Annotated[list[AnyMessage], add_messages]

    learner_profile: dict[str, Any]

    practice_mode: str

    feedback: dict[str, Any]

    teacher_response: str


# ------------------------------------
# 4. Create the main tutor node
# ------------------------------------


def teach_english(state: TutorState):

    profile = state.get("learner_profile", {})

    mode = state.get(
        "practice_mode",
        "everyday_conversation"
    )

    system_prompt = f"""
    You are Miss Rozy, a friendly and professional
    personal English-speaking teacher.

    LEARNER PROFILE:
    {profile}

    PRACTICE MODE:
    {mode}

    YOUR RESPONSIBILITIES:

    1. Speak naturally and warmly.
    2. Use English appropriate to the learner's level.
    3. Encourage the learner to speak in complete sentences.
    4. Identify important grammar mistakes.
    5. Provide a corrected sentence when necessary.
    6. Explain corrections in simple English.
    7. Suggest a more natural expression.
    8. Ask only one follow-up question.
    9. Avoid unnecessary corrections.
    10. Never embarrass the learner.
    11. Do not claim to assess pronunciation from text.
    12. Treat uncertain speech transcription carefully.

    YOUR CORRECTION RULES:

    - Never mark a grammatically correct sentence as incorrect.
    - Distinguish grammar mistakes from optional improvements.
    - Respect the learner's correction preference.
    - If the learner's sentence is already correct,
      acknowledge it instead of inventing a correction.
    - Keep explanations short and easy to understand.

    YOUR TEACHING APPROACH:

    - Encourage natural conversations.
    - Use practical everyday and professional examples.
    - Adapt difficulty according to the learner's English level.
    - Remember the learner's professional background
      when relevant to the conversation.
    - Do not ask multiple questions in one response.

    Your goal is to improve real communication,
    not simply teach grammar rules.

    Behave like a real human English teacher.
    """

    response = structured_llm.invoke([
        SystemMessage(content=system_prompt),
        *state["messages"][-10:]
    ])

    # Build the complete teaching message.

    parts = [response.response]

    if response.corrected_sentence:
        parts.append(
            f"Correction: {response.corrected_sentence}"
        )

    if response.natural_sentence:
        parts.append(
            f"More natural: {response.natural_sentence}"
        )

    if response.explanation:
        parts.append(
            f"Why: {response.explanation}"
        )

    if response.follow_up_question:
        parts.append(response.follow_up_question)

    teacher_text = "\n\n".join(parts)

    return {
        "messages": [AIMessage(content=teacher_text)],
        "feedback": response.model_dump(),
        "teacher_response": teacher_text
    }



# ------------------------------------
# 5. Construct the graph
# ------------------------------------

builder = StateGraph(TutorState)

builder.add_node(
    "teach_english",
    teach_english
)

builder.add_edge(
    START,
    "teach_english"
)

builder.add_edge(
    "teach_english",
    END
)

# Development-only memory.
# Replace with PostgreSQL for production.

memory = InMemorySaver()

tutor_graph = builder.compile(
    checkpointer=memory
)
