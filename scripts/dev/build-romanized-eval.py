"""Build the R4 romanized eval sets (50 tuning + 50 frozen held-out).

Run once:  python3 scripts/dev/build-romanized-eval.py
The held-out file is written ONCE and then never edited — that is what makes
its accuracy a measurement instead of a score we tuned.
"""
import json
import pathlib

TUNING = [
    # booking, Bengali
    ("amar ekta dovashi dorkar agami kal", "booking_request", "bn"),
    ("kal 3 tar somoy lagbe", "booking_request", "bn"),
    ("ami ekta interpreter lagbe", "booking_request", "bn"),
    ("agami sokale interpreter dorkar", "booking_request", "bn"),
    ("booking korte chai", "booking_request", "bn"),
    ("amake ekta dobhashi lagbe", "booking_request", "bn"),
    ("kal sokale 9 tar somoy hobe", "booking_request", "bn"),
    ("bangla interpreter dorkar", "booking_request", "bn"),
    ("booking kivabe korbo", "booking_request", "bn"),
    # booking, Hindi
    ("mujhe dobhashi chahiye", "booking_request", "hi"),
    ("kal 3 baje ka samay chahiye", "booking_request", "hi"),
    ("mujhe interpreter chahiye", "booking_request", "hi"),
    ("booking kaise kare", "booking_request", "hi"),
    ("subah 9 baje ka samay", "booking_request", "hi"),
    # price
    ("koto taka lage", "knowledge_question", "bn"),
    ("interpreter er koto taka", "knowledge_question", "bn"),
    ("ek ghontar koto poisa", "knowledge_question", "bn"),
    ("price koto", "knowledge_question", "bn"),
    ("kitna paisa lagega", "knowledge_question", "hi"),
    ("kitna paisa", "knowledge_question", "hi"),
    # thanks
    ("dhonnobad", "thanks", "bn"),
    ("onek dhonnobad", "thanks", "bn"),
    ("apnake dhonnobad", "thanks", "bn"),
    ("dhanyavad", "thanks", "hi"),
    ("bahut dhanyavad", "thanks", "hi"),
    # greeting / how are you
    ("assalamu alaikum", "greeting", "bn"),
    ("namaskar", "greeting", "bn"),
    ("namaste", "greeting", "hi"),
    ("kemon acho", "how_are_you", "bn"),
    ("apni kemon achen", "how_are_you", "bn"),
    ("kaise ho aap", "how_are_you", "hi"),
    ("aap kaise hain", "how_are_you", "hi"),
    # cancel
    ("booking cancel korte chai", "cancel_request", "bn"),
    ("amar booking ta cancel koro", "cancel_request", "bn"),
    ("kal er booking cancel korbo", "cancel_request", "bn"),
    ("booking cancel karni hai", "cancel_request", "hi"),
    ("meri booking rad karni hai", "cancel_request", "hi"),
    # human request
    ("manush er sathe kotha bolte chai", "human_request", "bn"),
    ("ekjon manush dorkar", "human_request", "bn"),
    ("manush bolte chai", "human_request", "bn"),
    ("aadmi se baat karni hai", "human_request", "hi"),
    ("insaan se baat karni hai", "human_request", "hi"),
    # Bengali / Devanagari script
    ("আমার একটি দোভাষী দরকার", "booking_request", "bn"),
    ("ধন্যবাদ", "thanks", "bn"),
    ("দোভাষী কত টাকা লাগে", "knowledge_question", "bn"),
    ("আমার বুকিং বাতিল করতে হবে", "cancel_request", "bn"),
    ("मुझे दुभाषिया चाहिए", "booking_request", "hi"),
    # English must stay English
    ("How do I book an interpreter?", "booking_request", "en"),
    ("Thanks, that helped", "thanks", "en"),
    ("kemon achen apni", "how_are_you", "bn"),
]

HELDOUT = [
    ("kal bikal 4 tar somoy interpreter lagbe", "booking_request", "bn"),
    ("agami kal dupur 2 tay dovashi dorkar", "booking_request", "bn"),
    ("ami ekta dobhashi chai shukrobar", "booking_request", "bn"),
    ("sokal 10 tar somoy ekta interpreter lagbe", "booking_request", "bn"),
    ("amar jonno ekta interpreter book koren", "booking_request", "bn"),
    ("interpreter lagbe druto", "booking_request", "bn"),
    ("booking korbo kivabe bolo", "booking_request", "bn"),
    ("ek ghontar jonno dovashi dorkar", "booking_request", "bn"),
    ("kal sokale video interpreter lagbe", "booking_request", "bn"),
    ("mujhe kal subah 11 baje dobhashi chahiye", "booking_request", "hi"),
    ("interpreter book karna hai", "booking_request", "hi"),
    ("agle kal phone interpreter chahiye", "booking_request", "hi"),
    ("do ghante ke liye dobhashi chahiye", "booking_request", "hi"),
    ("mujhe ek interpreter ki zarurat hai", "booking_request", "hi"),
    ("interpreter er dam koto", "knowledge_question", "bn"),
    ("ek ghontar interpreter er koto taka", "knowledge_question", "bn"),
    ("taka koto lagbe", "knowledge_question", "bn"),
    ("service er charge koto", "knowledge_question", "bn"),
    ("price kivabe hisab hoy", "knowledge_question", "bn"),
    ("paisa kitna lagega interpreter ka", "knowledge_question", "hi"),
    ("ek ghante ka kitna paisa", "knowledge_question", "hi"),
    ("charge kitna hai", "knowledge_question", "hi"),
    ("dhonnobad apnar shahajjo er jonno", "thanks", "bn"),
    ("onek onek dhonnobad", "thanks", "bn"),
    ("thank you apnake", "thanks", "bn"),
    ("dhanyavad aapki madad ke liye", "thanks", "hi"),
    ("bahut bahut dhanyavad", "thanks", "hi"),
    ("shukriya", "thanks", "hi"),
    ("assalamu alaikum bhai", "greeting", "bn"),
    ("hello kemon achen", "greeting", "bn"),
    ("nomoshkar", "greeting", "bn"),
    ("namaste aap kaise hain", "how_are_you", "hi"),
    ("kaise hai aap sab", "how_are_you", "hi"),
    ("ami bhalo achi apni kemon achen", "how_are_you", "bn"),
    ("amar booking cancel korte hobe", "cancel_request", "bn"),
    ("booking ta bad dite chai", "cancel_request", "bn"),
    ("kal er appointment cancel korun", "cancel_request", "bn"),
    ("booking cancel karo", "cancel_request", "hi"),
    ("meri appointment rad karo", "cancel_request", "hi"),
    ("booking hata do", "cancel_request", "hi"),
    ("ekjon manush er sathe kotha bolbo", "human_request", "bn"),
    ("ami manush er sathe kotha bolte chai ekhon", "human_request", "bn"),
    ("agent er sathe kotha bolte chai", "human_request", "bn"),
    ("kisi aadmi se baat karni hai", "human_request", "hi"),
    ("human se baat karao", "human_request", "hi"),
    ("বুকিং বাতিল করুন", "cancel_request", "bn"),
    ("কেমন আছেন", "how_are_you", "bn"),
    ("দোভাষীর মূল্য কত", "knowledge_question", "bn"),
    ("সকাল ৯টায় দোভাষী দরকার", "booking_request", "bn"),
    ("धन्यवाद सर", "thanks", "hi"),
]

assert len(TUNING) == 50, len(TUNING)
assert len(HELDOUT) == 50, len(HELDOUT)

out = pathlib.Path("evals/romanized")
out.mkdir(parents=True, exist_ok=True)
for name, rows in (("tuning-50", TUNING), ("heldout-50", HELDOUT)):
    path = out / f"{name}.jsonl"
    with path.open("w", encoding="utf-8") as fh:
        for text, intent, locale in rows:
            fh.write(
                json.dumps(
                    {"input": text, "expect_intent": intent, "expect_locale": locale},
                    ensure_ascii=False,
                )
                + "\n"
            )
    print(f"{name}: {len(rows)} cases")
